# Local load test results

Produced by `node scripts/load-test.mjs --out <file>` (real Worker on local D1 under workerd, content from the newest local KB build, nothing remote). Local latency is not Cloudflare latency: use the **D1 cost per request** column and the correctness checks; treat the milliseconds as relative.

## What this tells us

- **Correctness under concurrency holds.** 1000 concurrent writes by 40 people: all stored, none lost. 40 devices writing the same question at revision 0: exactly one wins, 39 get 409 with the current revision, one row at revision 1. The same write retried 20 times with one `opId`: one applied, 19 reported as duplicates. No 5xx anywhere.
- **Writes are cheap:** about 8 rows read and 1 written per progress write (3 D1 queries including the question-exists check).
- **The dashboard is the expensive endpoint.** Each done question is joined to every company that asks it (average about 11 links per coding question, popular ones far more), so cost grows with how much a person has marked, not with how often they mark: about 6,600 rows read for 25 marked questions, about 113,000 for someone who marked all 4,075 (60 tracked companies). The indexes are in place (`idx_cr_resource`); the cost is the fan-out itself. See "Capacity" in `docs/OPERATIONS.md` for what this means against D1 plan limits and the options if it matters.
- **Rate limits work as designed, with one consequence to know about:** `/v1/me*` is limited per address (60/min), writes also per person (60/min), sign-in starts 10/min per address. People behind one shared address (school, office) share the 60/min.

## Measurements (2026-11-20)
Real Worker on local D1 (workerd), content from kb-new19.db (read-only), nothing remote.

## Run 1 — relaxed rate limits (throughput and correctness)
Content: 4075 questions (company_dsa 3396, ai 598, system_design 81), 460 companies, 37162 company links.

| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |
|---|---|---|---|---|---|
| progress writes (distinct people) | 1000 @40 | 200×1000 | 65/s | 491.4 / 1384.2 / 1534.3 ms | 3.00 q, 8.0 read, 1.0 written |
- PASS: all 1000 concurrent writes by different people succeed
- PASS: all 1000 writes are stored (found 1000)
| same question, 40 devices at rev 0 | 40 @40 | 200×1 409×39 | 80/s | 496.7 / 497.8 / 497.8 ms | 3.98 q, 8.0 read, 0.0 written |
- PASS: exactly one device wins, 39 get 409 (won 1, 409 39)
- PASS: every 409 reports the current revision (1)
- PASS: one row at revision 1 (no lost or doubled write): [1]
| same write retried 20×, one opId | 20 @20 | 200×20 | 79/s | 250.0 / 250.8 / 250.8 ms | 3.95 q, 8.0 read, 0.1 written |
- PASS: a retried write with the same opId never conflicts with itself
- PASS: exactly one is applied, the rest are reported as duplicates
| same question, 30 devices at rev 1 | 30 @30 | 200×1 409×29 | 55/s | 538.5 / 538.9 / 538.9 ms | 3.97 q, 7.0 read, 0.1 written |
- PASS: second round: one winner, 29 conflicts

| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |
|---|---|---|---|---|---|
| dashboard, light account (25 rows) | 100 @20 | 200×100 | 66/s | 288.2 / 349.6 / 352.2 ms | 6.00 q, 6649.0 read, 0.0 written |
| dashboard, heavy account (all questions, 60 tracked companies) | 100 @20 | 200×100 | 12/s | 1633.8 / 1689.2 / 1697.8 ms | 6.00 q, 113466.0 read, 0.0 written |
- PASS: heavy dashboard counts match the seeded data (done 3260/3260, revisit 815/815)
| progress list, light account | 100 @20 | 200×100 | 88/s | 186.3 / 368.1 / 374.1 ms | 2.00 q, 28.0 read, 0.0 written |
| progress list, heavy account | 100 @20 | 200×100 | 62/s | 319.2 / 365.9 / 383.6 ms | 2.00 q, 4077.0 read, 0.0 written |

Response sizes (bytes): dashboard, light account (25 rows) 40276; dashboard, heavy account (all questions, 60 tracked companies) 78624; progress list, light account 1447; progress list, heavy account 228413

| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |
|---|---|---|---|---|---|
| mixed: 20% writes, 40% dashboard, 40% progress | 600 @30 | 200×592 409×8 | 111/s | 262.4 / 305.4 / 313.4 ms | 3.81 q, 935.2 read, 0.2 written |
- PASS: mixed load: only 200 or expected 409 (no 5xx)
- PASS: no 5xx in the whole mixed run

## Shared-D1 protection (added after the first review)

The reservation estimate was later changed from `300 + 30n` to `6000 + 27n` because the numbers below show a fixed cost near 6,000 rows plus about 26 per marked question (25 marked: 6,661 read; 4,075 marked: 113,478). The 6,000 + 27n estimate is 6,675 and 116,025 for those two accounts. The numbers in this section were measured with the earlier estimate; the charge itself is always the rows D1 reports, so they stay valid.

Run 2 now also proves the dashboard cannot exhaust the shared allowance: one heavy account (about 113,000 rows per view) asking 60 times in a minute got 4 views and 56 refusals; the budget charged 452,904 rows while the Worker's own D1 counters read 477,534 (the difference is the progress list and writes in the same run), so the accounting follows real reads. At 499,000 of the 500,000 daily rows the next view is refused with `dashboard_budget` and a `Retry-After`, other accounts are unaffected, and the progress list and sync still work. Eight people behind one address making 144 requests in a minute were never throttled. Content totals now come from the `content_totals` table (four rows) instead of a scan on a cold isolate.

## Run 2 — production rate limits (240/min per address for /v1/me*, 30/min sign-in per address, 30/min list and 10/min dashboard per person, 60/min writes per person) and the daily dashboard budget
- one person, 40 rapid progress-list reads: 30×200, 10×429
- PASS: the progress list is limited to 30 per minute per person
- PASS: every 429 carries Retry-After
- PASS: a visitor on a different address is not affected
- a different person behind the SAME address while the first person is rate limited: 200
- PASS: a per-person limit does not throttle someone else on the same address
- 8 people behind ONE address, 6 page views each (144 requests in one minute): 200×144
- PASS: eight people sharing one address can use the site without being throttled
- one address flooding /v1/me with 260 requests: 200×240 429×20
- PASS: the per-address guard allows 240 signed-in requests per minute
- PASS: writes use their own per-person limit and are not blocked by the list limit
- PASS: write responses are private and uncacheable
- one person writing from 70 different addresses: 200×60 429×10
- PASS: writes are limited to 60 per minute per person, whatever the address
- one heavy account asking for the dashboard 60 times: 200×4 429×56; charged 452904 rows today; D1 cost counters {"queries":111,"rowsRead":477534,"rowsWritten":16}
- PASS: a heavy account gets at most 10 dashboard views in a minute (got 4)
- PASS: refused dashboard views are 429, never 5xx
- PASS: every dashboard answer, refusals included, is private and uncacheable
- PASS: the dashboard budget recorded what the views read
- the same account with 499,000 of its 500,000 daily rows used: 429 dashboard_budget
- PASS: once the daily budget is used up the dashboard answers 429 dashboard_budget
- PASS: the budget refusal says when to come back
- PASS: another account can still open its dashboard
- PASS: the progress list and syncing still work for an account whose dashboard budget is used up
- 14 sign-in starts from one address: 14×302, 0×429
- PASS: a shared address can start 14 sign-ins in a minute (the limit is 30 including callbacks)
- PASS: sign-in endpoints stop at 30 per minute per address
- PASS: another address can still start sign-in

**All checks passed.**
