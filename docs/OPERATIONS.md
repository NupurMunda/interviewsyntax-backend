# Operating sign-in and progress

For whoever is on call. Everything here is about the signed-in features; the public site and API are unchanged and keep working when any of this is off. Commands run from `roundwise-backend`. Nothing here has been run against production: it describes what the code emits and what the files in `ops/` do.

## The switch

Two flags turn the feature on and off, independently of any deploy of code:

| Flag | Where | Off means |
|---|---|---|
| `AUTH_ENABLED` | Worker variable | `/v1/auth/*`, `/v1/me*` answer as if they do not exist; the cron does nothing |
| `AUTH_ENABLED` | Netlify environment variable | the private proxy (`/auth/*`, `/me*`) answers 404; pages show no sign-in button |

**Rollback of the whole feature = set both to anything other than `true`.** Accounts, progress and sessions stay stored and come back untouched when it is turned on again. `SELF_SERVICE_DELETE` is a separate Worker flag and stays unset until real Google `auth_time` is verified (see `PRODUCTION-VERIFICATION.md`).

## What the system tells you

Log lines (Workers logs, `wrangler tail`; JSON, never containing names, emails, tokens or ids):

| Event | Meaning | Act when |
|---|---|---|
| `auth_ok` `{intent, newUser}` | a sign-in completed | (volume is the usage signal) |
| `auth_failed` `{reason}` | a sign-in did not complete (cancelled, expired attempt, invalid token, Google unreachable, rate limited, `start_unavailable`) | a sudden rise, or a single reason dominating |
| `auth_config_invalid` | a secret or setting is missing or malformed; sign-in answers 503 | immediately: see "Sign-in answers 503" |
| `reconcile` / `reconcile_failed` | deletion bookkeeping, every 15 min | `reconcile_failed` |
| `expired_purged` `{sessions, attempts}` | the scheduled storage cleanup ran | `purge_failed` |
| `tombstones_pruned` `{count}` | old "unmarked" rows removed | (informational) |
| `deletion_step_failed`, `deletion_requested_incomplete`, `deletion_alert`, `restored_account_removed` | deletion progress and recovery | see `DELETION-RECOVERY.md` |

Alert data points go to the Analytics Engine dataset `interviewsyntax_traffic` with `blob1 = 'alert'` and `blob2` one of `deletion_incomplete`, `reconcile_failed`, `purge_failed`. They repeat on every cron run while the condition lasts, so an alert cannot be missed by looking a little later:

```sql
SELECT blob2 AS alert, MAX(timestamp) AS last_seen, SUM(_sample_interval) AS runs
FROM interviewsyntax_traffic WHERE blob1 = 'alert' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY alert
```

**Not verified:** that anyone is *notified*. The signals exist; routing them to a person (Cloudflare notification, a scheduled look at the query above) must be set up and tested before launch. Until then, look at the query above and `ops/sessions-status.sql` once a day.

Health at a glance (all read-only, against the users database: `wrangler d1 execute interviewsyntax-users --remote --file <file>`):

- `ops/sessions-status.sql`: sessions, how many are waiting for the purge (should stay in the low hundreds at most), people signed in.
- `ops/deletion-status.sql`: unfinished deletions (should be empty or a few minutes old).

## Runbooks

### Sign-in answers 503 or every attempt fails
1. `wrangler tail`: `auth_config_invalid` means a setting is missing: check `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PUBLIC_ORIGIN` (must equal the site origin exactly), `LEDGER_KEY_V*` and `LEDGER_KEY_CURRENT`. Fix the variable; no redeploy of code is needed.
2. `auth_failed` with `start_unavailable` or token errors: Google or the network. Check Google Workspace status; nothing to do on our side. Visitors who are signed in keep working until the session needs the database.
3. Only for one browser: its `oauth` cookie expired (10 minutes) or third-party cookies are blocked; the person starts again from the page.
4. If it cannot be fixed quickly, turn the feature off (see "The switch"). The public site is unaffected either way.

### Users database is down or slow (503 from `/v1/me*`)
Pages stay usable: marks are kept on the device and retried with backoff (2, 5, 15, 30, 60 s), never discarded, and a stale device is told about conflicts rather than overwriting. Check the Cloudflare status page and D1 metrics; if the "daily rows read/written limit exceeded" error appears, see "Capacity". Do nothing to the data. After recovery, devices catch up on their own.

### Someone reports being stuck or wants to be signed out
`ops/revoke-sessions.sql` with their reference (account menu, "Support reference"). Progress is untouched.

### Suspected leak of a session, or after restoring a backup
`ops/revoke-all-sessions.sql`: everyone signs in again with Google; accounts and progress are kept. If a **secret** may have leaked, also rotate it (below), because revoking sessions does not invalidate the secret.

### The purge is failing (`purge_failed`, or `waiting_for_purge` keeps growing)
Expired sessions never authenticate, so this is storage hygiene, not a security problem. Look at the log line for the database error and at D1 status. The next cron run (15 minutes) retries; it removes up to 5,000 expired rows per table per run. If a large backlog built up, running the cron manually or waiting a few runs clears it.

### Deletion stuck, restore from backup, ledger key rotation
`DELETION-RECOVERY.md` (restore procedure, resume with `ops/deletion-recover.sql`). Operator-assisted deletion while self-service is off: `ops/request-deletion.sql`.

### Rotating secrets
| Secret | How | Effect |
|---|---|---|
| `GOOGLE_CLIENT_SECRET` | create a new secret in Google Cloud Console, `wrangler secret put GOOGLE_CLIENT_SECRET`, then delete the old one in Google | sign-ins in flight at that moment fail once; sessions unaffected |
| `API_KEY` (Worker) and the Netlify `API_KEY` | change both; they must match | public API and private proxy return 401 between the two changes (a short window): do the Worker first, then Netlify immediately |
| `LEDGER_KEY_V*` | add a new version, set `LEDGER_KEY_CURRENT`, keep the old one while old entries live | see `DELETION-RECOVERY.md` |

### "Too many requests" complaints
Limits, and what each is keyed on (Cloudflare rate-limit bindings in `wrangler.toml`; each is counted per Cloudflare location and is approximate):

| Request | Limit | Keyed on | Binding |
|---|---|---|---|
| Public API `/v1/*` (unchanged) | 60/min | address | `RATE_LIMITER` |
| Signed-in reads `/v1/me*`, all of them | 240/min | **address** (a flood guard) | `ME_LIMITER` |
| Sign-in start, callback, re-auth, logout | 30/min (about 15 sign-ins) | **address** | `AUTH_LIMITER` |
| Progress list `GET /v1/me/progress` | 30/min | **person** | `LIST_LIMITER` |
| Dashboard `GET /v1/me/dashboard` | 10/min, **and** a daily read budget | **person** | `DASHBOARD_LIMITER` + `dashboard_budget` table |
| Writes (progress, companies) | 60/min | **person** (and the address guard above) | `RATE_LIMITER` |

Several people behind one address (school, office, shared Wi-Fi): the per-address numbers are shared, the per-person numbers are not. A page view is about three requests, so 240/min is eight people doing six page views each in a minute. Someone who hits their own list, dashboard or write limit does not slow a classmate (separate buckets), but their refused requests still count toward the shared 240, so a person hammering the site from a shared address can use up that address's guard for the rest of the minute; it clears within the minute and the page backs off and retries. Missing bindings fall back to `RATE_LIMITER` (dashboard: `AUTH_LIMITER`), so nothing breaks if one is not created yet. If complaints come from shared addresses, raise `ME_LIMITER`/`AUTH_LIMITER` in `wrangler.toml`: both are per address and cheap for the database.

**The dashboard also has a hard daily budget** (the shared-D1 protection): at most `DASHBOARD_USER_DAILY_ROWS` (default 500,000, about four heavy views) rows read per person and `DASHBOARD_GLOBAL_DAILY_ROWS` (default 1,500,000) for everyone, per UTC day, kept in `dashboard_budget` in the users database. A view reserves an estimate with one conditional write, then is charged the rows D1 reported. When used up the dashboard answers 429 `dashboard_budget` with `Retry-After` until midnight UTC; progress, sync and every other page keep working. A rise in `dashboard_budget` log events means someone hit it. Raise the two variables in the Cloudflare dashboard if real usage needs it; old days are pruned by the nightly cleanup.

How exact it is: **a soft cap, never a guarantee.** The reservation uses an estimate of `6000 + 27 x (marked questions)` rows (fitted to the measured 6,661 for 25 marked and 113,478 for all 4,075), then the charge is corrected to what D1 reported, without re-checking the cap. So a day can overshoot by what was in flight: at most the real cost of the views running at that moment, and the next request is refused. If a Worker dies before it corrects, only the estimate stays (a little low or high) until that UTC day ends; it cannot carry over. It fails closed: if the budget table cannot be read or written the dashboard answers 503 and is never served unmetered, and if `DASHBOARD_USER_DAILY_ROWS` or `DASHBOARD_GLOBAL_DAILY_ROWS` is malformed (not a whole number from 1,000 to 1,000,000,000) the dashboard alone answers 503 (`dashboard_budget_misconfigured` in the logs) while sign-in, sync, logout and deletion keep working. Progress, sync, logout and account deletion never depend on the budget. Account deletion removes the person's budget rows as a best-effort step after the account is gone (a failure there never blocks it); the nightly cleanup also removes rows of accounts that no longer exist.

## Capacity

Product analytics adds one row written per mark, tracked company or dashboard open (a counter next to the write that already happens) and about two rows per active person per day; page loads read nothing extra. The report at `/admin/users` reads only when opened. Arithmetic and limits: `ANALYTICS.md`.

The dashboard's question totals come from the `content_totals` table that the KB export fills (four rows) instead of a scan of every question; `ops/refresh-content-totals.sql` recounts them after any hand edit of the content tables. A database loaded before this existed falls back to the live count.

Measured locally with `scripts/load-test.mjs` (`LOAD-TEST-RESULTS.md`): a progress write reads about 8 rows and writes 1; a signed-in page's progress and company reads are cheap for light accounts (28 rows) and proportional to what was marked for heavy ones (about 4,100 rows for all 4,075 questions). **The dashboard is the expensive request**: about 6,600 rows read for a person with 25 marked questions and about 113,000 for someone who marked everything, because each done question is joined to every company that asks it.

What that means depends on the D1 plan, which has to be checked in the Cloudflare dashboard before launch (not known from the repository): the free plan has a daily read allowance (5 million rows at the time of writing) that the public API shares; the paid plan includes far more and bills reads beyond it at a very low rate. Rough guide on the free plan: about 55,000 dashboard views a day by light accounts (about 90 rows each), or about 400 by the heaviest (about 12,300 rows each), would use the whole allowance (local measurements after the Free-tier changes; see docs/FREE-TIER-PLAN.md).

If the cost matters, in order of effort (none is done; each needs a decision): confirm the plan and set a usage alert; let the browser remember the dashboard for a short time (`Cache-Control: private, max-age=30`; the proxy currently forces `no-store` on private routes); load the per-company breakdown only when it is opened; or keep per-company counts up to date at write time instead of computing them on read.

## Recovery points

- Users database: D1 Time Travel (7 days free plan, 30 paid) plus the export taken before each migration. Procedure in `DELETION-RECOVERY.md`; it includes the check that accounts deleted since the restore point are removed again.
- Content database: rebuilt from the knowledge base at any time (`kb` build, then the export in `scripts/export-d1.mjs`); losing it never loses anyone's progress.
- What is **not** recoverable: progress written after the restore point of the users database. The restore procedure signs everyone out; on their next sign-in a device adopts the server's state (a device never overwrites the server, so it cannot re-send what the restore removed). Tell affected people if the gap is long.
