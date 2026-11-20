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
`/v1/me*` allows 60 requests a minute **per network address** and writes 60 a minute per person; sign-in starts 10 a minute per address. A page view uses about three requests. People behind one address (school, office, shared Wi-Fi) share the 60. The page backs off by itself and retries. If this becomes common, raise the `RATE_LIMITER` limit in `wrangler.toml` (the setting is per address, so raising it is safe for the database, which is the real constraint: see "Capacity").

## Capacity

Measured locally with `scripts/load-test.mjs` (`LOAD-TEST-RESULTS.md`): a progress write reads about 8 rows and writes 1; a signed-in page's progress and company reads are cheap for light accounts (28 rows) and proportional to what was marked for heavy ones (about 4,100 rows for all 4,075 questions). **The dashboard is the expensive request**: about 6,600 rows read for a person with 25 marked questions and about 113,000 for someone who marked everything, because each done question is joined to every company that asks it.

What that means depends on the D1 plan, which has to be checked in the Cloudflare dashboard before launch (not known from the repository): the free plan has a daily read allowance (5 million rows at the time of writing) that the public API shares; the paid plan includes far more and bills reads beyond it at a very low rate. Rough guide on the free plan: about 750 dashboard views a day by light accounts, or about 44 by the heaviest, would use the whole allowance.

If the cost matters, in order of effort (none is done; each needs a decision): confirm the plan and set a usage alert; let the browser remember the dashboard for a short time (`Cache-Control: private, max-age=30`; the proxy currently forces `no-store` on private routes); load the per-company breakdown only when it is opened; or keep per-company counts up to date at write time instead of computing them on read.

## Recovery points

- Users database: D1 Time Travel (7 days free plan, 30 paid) plus the export taken before each migration. Procedure in `DELETION-RECOVERY.md`; it includes the check that accounts deleted since the restore point are removed again.
- Content database: rebuilt from the knowledge base at any time (`kb` build, then the export in `scripts/export-d1.mjs`); losing it never loses anyone's progress.
- What is **not** recoverable: progress written after the restore point of the users database. The restore procedure signs everyone out; on their next sign-in a device adopts the server's state (a device never overwrites the server, so it cannot re-send what the restore removed). Tell affected people if the gap is long.
