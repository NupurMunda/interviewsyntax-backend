# Free-tier scalability plan (PROPOSAL: nothing here is implemented)

Hard constraints: Cloudflare Workers Free, D1 Free, no paid plan, no paid services, public site unchanged, authentication / privacy / data integrity not weakened.
Every number is labelled **measured** (taken from production metrics, D1 insights or local runs against the real data) or **estimate** (modelled from assumptions stated here).

## Free limits that matter (Cloudflare published; confirm on your dashboard)
- Workers: 100,000 requests/day, 10 ms CPU per request. D1: 5,000,000 rows read/day and 100,000 rows written/day for the whole ACCOUNT (both databases and the public API share them), reset 00:00 UTC; at the limit queries fail until the reset. Storage 500 MB per database, 5 GB per account.
- Analytics Engine: published Free allowance 100,000 points written and 10,000 queries per day, "not billed for now" (page about 7 months old). Your separate "Analytics Engine API" subscription is unexplained: screenshot pending. Not changed or cancelled.
- Workers Builds (Free): 3,000 build minutes/month, one build at a time. GitHub Actions: free for public repositories; a private repository has a monthly free minutes quota (confirm). Netlify: the proxy runs as a Netlify function, so every uncached API call and every usage ping is a function invocation under Netlify's free allowance (not measured; check the Netlify usage page).

## Measured facts
| Fact | Value | Source |
|---|---|---|
| Worker invocations, errors, median CPU (production, so far) | 106, 0, 0.35 ms | owner's Cloudflare screenshot |
| Content database size | 7.47 MB export, 14 tables, 460 companies, 4,075 resources, 37,162 company links | backup |
| Public companies page (list) | about 1,380 rows read per uncached call | D1 insights (51 runs) |
| Public companies count (for pagination) | about 920 rows per uncached call | D1 insights (39 runs) |
| Company question list count (Google) | about 7,200 rows per uncached call | D1 insights |
| Graph edges | about 3,800 rows per uncached call | D1 insights (8 runs) |
| Rows read today by the 10 costliest queries | about 262,000, of which about 100,000 were my own launch checks | D1 insights |
| Dashboard, light account (25 marks) | about 6,650 rows read | local load test, real data |
| Dashboard, heaviest account (all 4,075 marked) | about 113,500 rows read | local load test |
| One progress write | about 8 rows read, 1 written (plus 1 analytics counter write) | local load test |
| Progress list | 28 rows light, about 4,080 heavy | local load test |

Not measured: CPU of the heaviest endpoints on Cloudflare (production has no signed-in traffic), actual daily D1 totals, Netlify usage, Analytics Engine charge.

## Query-plan findings (local copy of the production data)
1. Companies page and its count: `SCAN companies` plus 460 stats lookups, then a temp sort, on EVERY uncached call, whatever the page size. Fix: the list is only 460 rows and changes only when content is rebuilt. Serve it as one cached response (or a pre-sorted `company_list` table with a `shown` flag and an index) and make search/pagination cost about 24 rows.
2. Question counts per company: the count walks every `company_resources` row of the company (5,655 for Google) and probes `resources` and `sources` for each. Fix: store the per-company, per-category counts in `company_stats`-style rows at content-load time (like `content_totals`), keeping the live count only for the filtered cases (level/topic).
3. Dashboard: each marked question is joined to about 9.3 companies (`idx_cr_resource`), plus a fixed cost of about 6,000 rows per view that I have not yet traced to a single query. This is the capacity bottleneck.
4. Graph: three-way join per call; the edge list is small and static, so cache it for a long time.
5. Indexes: existing ones are used correctly. No new index fixes 1 to 3; they need precomputed counts, not indexes.

## Write audit (current)
| Write | Rows | Needed? |
|---|---|---|
| Progress mark (compare-and-swap) | 1 (+ index row only for status `none`) | yes, the data |
| Activity counter per mark / tracked company / dashboard open | 1 each | founder metric; can be batched per day in memory only if it never delays the progress write; first thing to drop under pressure |
| Session activity (first request of a UTC day) | about 2 per active person per day | needed for retention metrics; cheap |
| Dashboard budget reserve + correction | 2 per dashboard view | needed protection; becomes unnecessary for cached views |
| Cron every 15 min | a few rows (cleanup, rollup) | fine; 96 runs/day |
| Analytics Engine points | not D1 | one per Worker request plus funnel points |
No duplicate writes found in the progress path: retries are idempotent (`opId`), stale devices cannot recreate pruned rows. Do not batch or delay progress writes.

## Capacity model (ESTIMATES)
Assumptions: 30% of daily users are signed in (adoption unknown); each visit makes 6 page views (6 usage pings) and about 3 uncached public API calls at about 2,000 rows each; each signed-in user loads progress twice, makes 10 marks and opens the dashboard once with about 200 marks (about 11,000 rows); accounts total 3x daily users; the CDN keeps its 5-minute TTL. Cache sharing between visitors lowers the public figure, so treat it as an upper bound.

| Daily users | Worker requests | D1 rows read (public / dashboards / progress reads) | D1 rows written | New storage |
|---|---|---|---|---|
| 100 | about 1,000 | about 0.6M / 0.3M / 0.01M = **0.9M** | about 0.7k | about 1 MB/month |
| 500 | about 5,000 | about 3.0M / 1.7M / 0.05M = **4.7M** (near the 5M cap) | about 3.5k | about 5 MB |
| 1,000 | about 10,000 | about 6.0M / 3.3M / 0.1M = **9.4M** (over; dashboard service budget 1.5M already refuses views) | about 7k | about 10 MB |
| 5,000 | about 50,000 | about 30M / 16M / 0.5M = **47M** (far over) | about 36k | about 50 MB |
Reading: **rows read is the binding limit; requests, writes and storage are not** (writes reach about 36% of the cap, requests 50% and storage under 50 MB per month even at 5,000). Without changes the Free tier stops at roughly 300 to 500 daily users.

Expected after the fixes below (ESTIMATE): public reads fall by 80 to 95% (cached list, precomputed counts, longer TTL for static content) and dashboard reads by 70 to 90% (cached summary, tracked companies only), giving about 1.5M rows at 1,000 daily users and about 6M at 5,000, so 1,000 users fit comfortably and about 3,000 to 4,000 fit before the read cap binds again.

## Prioritized plan
P0 (bottlenecks, do first)
1. Public company list and counts: one cached list (24 h TTL, rebuilt on content load) and precomputed per-company counts. About 1,380 + 920 + 7,200 rows per uncached call become tens.
2. Dashboard: cache the computed summary per person in the users database, keyed by a progress version (one write on recompute, none on repeat opens); compute company breakdown only for tracked companies; trace the fixed 6,000 rows. Add a short browser cache for repeat opens. Isolation is unchanged: the cache row is per user and keyed by the signed-in user id, never shared.
3. Longer CDN TTL for static content (companies, graph, prep lists, sources: 1 h to 24 h, revalidate in the background), keeping `no-store` for everything private. Content changes only on rebuild, which can purge.
P1
4. Capacity guard (see below).
5. Measure CPU: record `cpuTime` from `wrangler tail` during a staged sign-in test with a light and a heavy account, before enabling sign-in for others. Expect dashboard CPU to be a few ms (JSON building for up to 4,000 items); unverified.
6. Analytics diet: drop per-request Analytics Engine points for cached or static paths; keep funnel, daily-visitor ping, registration and retention data (the founder metrics).
P2
7. Per-company counts maintained incrementally only if the cached dashboard is still too costly (it would add writes per mark, so avoid unless measured as needed).

## Graceful degradation (design)
A cron step (every 15 minutes, free API) reads today's account-level D1 usage with the existing read-only analytics token and stores one state row; the Worker reads it from memory (refreshed every minute). Levels:
- 60% of the day's reads: stop non-essential analytics (Analytics Engine request points, activity counters); service dashboard budget halved.
- 80%: dashboards served only from cache or refused with a clear 429 and Retry-After; bot and ping traffic dropped; public API unchanged.
- 95%: public API serves only cached or stale content (`stale-if-error` on the CDN header, to verify on Netlify); progress writes still accepted: they cost about 8 rows and the device queue retries with backoff.
- Limit reached: D1 errors become clear 503 responses with a Retry-After to 00:00 UTC; the site shows its cached pages and marks stay on the device.
Priorities: public browsing, then progress writes, then dashboards, then analytics.

## CI/CD without paid infrastructure
Workers Builds Free (3,000 min/month, one concurrent build) and GitHub Actions free minutes are enough: a full backend test run is about 1 to 3 minutes, so even 100 runs a month is a small fraction. Frontend: Netlify's free build runs `node --test` (124 tests, no dependencies; measured locally). Proposed `netlify.toml` change (not made): `command = "node --test"` under `[build]`, plus `NODE_VERSION = "22"`; `publish` and `functions` stay as they are, and a failing test leaves the current deploy live. See `CI-CD.md` for the Cloudflare side (production branch `production`).

## Results of the local implementation (stages 1 to 6)

Everything below was measured on this computer against the real knowledge base (`kb-new21.db`) with the real Worker code on a local D1 (`npm run bench`, `npm run bench:cpu`). Nothing is deployed, no production database was touched and `AUTH_ENABLED` is unchanged. **Measured** means a benchmark number; **projection** means arithmetic on those numbers.

### Correction to the earlier plan
The "fixed 6,000 rows per dashboard" was an artefact of fitting a line through two load-test points. A light account (25 AI marks) read about 465 rows; 25 popular coding marks read about 6,660, because each coding question is linked to about 9 companies and the code also scanned the 1,181-row company table. `resource_companies` (one row per marked question) and an in-memory company directory remove both. A per-user stored summary was designed and rejected: after this change a view costs about 3 rows per mark, so the invalidation risk outweighs the saving.

### Rows read per request (measured, warm; before = original code)
| Request | Before | After | Change |
|---|---|---|---|
| Company list (page of 24) | 2,300 | 0 (1 row when a Worker starts or every 10 min) | -100% |
| Company list, search | 950 | 0 | -100% |
| Company coding questions + count (Google) | 15,279 | 90 | -99% |
| Same, filtered | 14,112 | 150 | -99% |
| Graph (40 companies) | 3,145 | 0 | -100% |
| Company system design list (Google) | 23,032 | 411 | -98% |
| Company AI list (Google) | 22,625 | 2 | -100% |
| AI prep list | 10,846 | 3,330 | -69% |
| System design prep list | 1,222 | 418 | -66% |
| Dashboard, light account (25 marks) | 6,661 | 90 | -99% |
| Dashboard, heaviest account (all 4,075 marked, 60 tracked; over the 2,500-mark cap) | 113,478 | 23,875 | -79% |

Unchanged (already small): company profile 38, behavioral 35, one question 7 to 8, sources 18. The catalog and the prep filters are now one stored row each (`content_blobs`, migration 0005): a Worker start reads 1 row instead of about 1,100 (catalog) or 7,500 (AI prep filters), refreshed every 10 minutes. The largest remaining public query is the AI prep list (3,330); a precomputed AI page list would remove it if it ever matters.

### CPU per request (local proxy, Node on this PC, answers replayed from memory so only JavaScript is timed)
Company list 0.15 ms, graph 0.26 ms, company system design list 0.2 ms, AI prep 0.14 ms, light progress list 0.14 ms, progress write 0.7 ms (includes local SQLite), heaviest progress list (4,075 marks, 228 KB) 2.9 ms. Dashboard, by account size (median of 350 calls):

| Marks | Before the CPU work | After |
|---|---|---|
| 25 | 0.8 ms | 0.8 ms |
| 500 | 1.8 ms | 1.7 ms |
| 1,500 | 3.4 ms | 3.0 ms |
| 3,000 (above the cap) | 5.5 ms | 4.3 ms |
| 4,075, every question marked | 7.5 ms (9 to 10 before the typed-array counting) | 4.3 ms |

The Free plan allows 10 ms. Where the time went for the all-marked account: building the JSON of the marks 2.7 ms, counting and parsing 38,000 company ids 2.7 ms, the sort 0.4 ms. Fixes kept: the marks are written as JSON directly, the sort uses one collator (identical order to `localeCompare`), and **above 2,500 marks the per-company breakdown uses the 2,500 most recent marks while the totals still count every mark (`"partial": true` in the answer)**, so the cost stops growing with the account whatever the question count. Rejected: grouping in SQL with `json_each` (the Worker CPU fell to about 5 ms, but D1 counts every `json_each` row as a row read: a light dashboard went from 90 to 2,379 rows and the heaviest from 12,300 to 60,000, which gives back the Free-tier saving). The cap costs 1 extra grouped query and one ordered query only for accounts above it (about 3 more rows read per mark: the 4,075-mark account reads 23,900 rows instead of 12,300; accounts at or under the cap read exactly what they did before).

This is **not** Cloudflare's measurement. It must be confirmed with `wrangler tail` (`cpuTime`) on a seeded account before sign-in is enabled (docs/ROLLOUT.md). Real D1 result handling is not in the local figure.

### Capacity, recalculated (projection from the measurements above)
Same assumptions as the earlier table: 30% of daily users signed in, 6 page views and 3 uncached public API calls per visit, one dashboard of about 200 marks per signed-in user. New per-call figures: public about 150 rows on average (measured range 0 to 3,330), dashboard of 200 marks about 700 rows (about 3 per mark plus 100), progress reads about 30.

| Daily users | Rows read (public + dashboards + progress) | Share of 5M/day | Rows written | Analytics points (published allowance 100k, unverified) |
|---|---|---|---|---|
| 100 | about 0.07M | 1% | about 0.7k | about 1k |
| 500 | about 0.34M | 7% | about 3.5k | about 5k |
| 1,000 | about 0.67M | 13% | about 7k | about 10k |
| 5,000 | about 3.35M | 67% | about 36k (36%) | about 52k (before: about 83k) |

Before the changes the same assumptions gave 0.9M, 4.7M, 9.4M and 47M. The old model put the Free plan's ceiling near 500 daily users; the new one puts it near 7,000 on rows read, with the CDN making it higher still because the figures assume nothing is cached. At 5,000 the margin is thin and the other D1 database (users) shares the same account allowance. Worker requests (about 50k at 5,000) and storage are not binding. These are projections: real behaviour depends on how many people sign in, how many questions they mark, and how often the CDN answers instead of the Worker.

### Daily D1 usage (point A)
The Worker cannot read the account's usage from its own bindings. Cloudflare's GraphQL Analytics API (`d1AnalyticsAdaptiveGroups`, summed `rowsRead` / `rowsWritten`) does return it; verified read-only with the wrangler login token, matching the dashboard, in 5-minute buckets that lag by roughly 10 to 70 minutes. A cron every 15 minutes could store one usage row for the Worker to read and shed load at 60/80/95% (analytics first, then dashboards, never progress writes). Not implemented (not in the approved list), and whether the Worker's own `CF_ANALYTICS_TOKEN` has this scope is unverified. Until then the independent `dashboard_budget` cap (1.5M rows/day for dashboards) is the fail-safe.

### Not changed
Authentication, account isolation, progress sync and deletion are untouched; their tests (including the real-Worker Playwright journeys) pass.

### Cold-start cost of the catalog (found after the Worker deploy, 2026-11-21)
`wrangler tail` on the deployed Worker showed one 9 ms CPU request: the first `/v1/companies` on a new version (a cold isolate builds the catalog: parse the stored row, map, sort). Local fresh-process measurement of that build on the production row: about 2.1 ms, of which the code-point sort that allocated two arrays per comparison was about 0.5 ms. Fixed locally (not deployed): one check per load picks a plain string comparison when no name or slug has a character at U+D800 or above (exact comparison otherwise, tested against UTF-8 byte order with emoji, CJK and fullwidth names), and the lowercase search keys are made on first search instead of at load. Local cold build 2.1 to about 1.45 ms, cold graph 0.7 to 0.47 ms. The first search on a fresh isolate now pays the lowercasing (about 0.3 ms). The saving is small next to the 9 ms seen on Cloudflare, so most of that request's cold cost is elsewhere (isolate start-up, first-call code paths, the D1 round trip); confirm with `wrangler tail` after the next deploy. Storing the catalog already sorted by name would remove the sort entirely but changes the stored row, which production's freshness check would then report as stale until 0005 is re-run, so it was not done.
