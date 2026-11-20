# Production-only verification

Everything below **cannot be proven by local tests** and must be checked on Cloudflare, Netlify or Google before the feature is enabled for anyone. Do each with `AUTH_ENABLED` off or on a scratch/preview resource, and record the result in the release notes. None has been done.

## Production D1
| Check | Why local tests can't show it | How |
|---|---|---|
| Migrations apply cleanly to the real users and content databases | Local engine is not the hosted service | Apply to a scratch database first, then production after an export. Compare `sqlite_master`. |
| `batch()` is atomic over the network, including a failure part-way | The Worker test uses local bindings | Deploy a preview Worker bound to scratch databases; run the same checks as `npm run test:worker-d1` against it. |
| Foreign keys are enforced and cascades work | Same | Same preview run. |
| Rows read and written per operation match the budgets | Local row counts are estimates; D1 billing of `json_each` is unmeasured | After the first real traffic, `npm run usage`; compare with the query budget table (Phase 4). |
| Write latency, limits and errors (including "daily limit exceeded") surface as 503 and are recovered from | Cannot simulate real quotas | Watch Worker errors during the first week. |
| Time Travel restore works for the users database and the ledger copies reconcile | Local tests simulate a restore by hand | Rehearse the restore procedure in DELETION-RECOVERY.md on the scratch database. |
| Two-database ledger: restoring one database alone still catches resurrected accounts | Same | Rehearse once on scratch databases. |

| `INSERT ... ON CONFLICT DO NOTHING RETURNING`, `UPDATE ... RETURNING` and row-value `IN` behave as locally | Proven on the local D1 engine only | Repeat the `/cas` and `/dashboard` checks of `test:worker-d1` against the preview Worker. |
| Dashboard cost for a heavy user, and the 5-minute totals memory across isolates | Measured locally (6,600 / 113,000 rows read, `LOAD-TEST-RESULTS.md`); D1 billing of `json_each` rows and the plan are unconfirmed | Mark ~4,000 questions on a scratch account and read the hosted rows-read metric for one dashboard view; compare with `OPERATIONS.md` "Capacity". |
| The dashboard budget table missing/unavailable on real D1 answers 503 for the dashboard only | Verified on local D1 under workerd (`npm run test:budget-failure`); hosted D1 error shape is assumed the same | Optional, on a preview or scratch database only (never production): drop the budget table and confirm the same behaviour. |
| Per-person limits (writes `u:<id>`, list `l:<id>`, dashboard `d:<id>`), the per-address guards (`ME_LIMITER` 240, `AUTH_LIMITER` 30) and the dashboard daily budget behave as intended | Bindings are simulated locally; the budget is real SQL but D1's `meta.rows_read` is only observed locally | Hit the endpoints on the preview; confirm 429, `Retry-After`, and that `dashboard_budget.rows_read` for one view is close to the hosted rows-read metric. |

## Scheduled execution (cron)
- The `*/15 * * * *` trigger fires and `scheduled()` runs with real bindings and secrets. Verify in Cloudflare: Workers > the Worker > Triggers > Cron, and the `reconcile` log lines every 15 minutes.
- A deliberately stuck test deletion on the scratch deployment is picked up, retried with backoff, and resumed by `ops/deletion-recover.sql`.
- The trigger is a no-op until `AUTH_ENABLED=true`; confirm no `reconcile` lines appear before then.

## Alert delivery
Local tests prove the alert is **emitted** (log line and Analytics Engine point), not that anyone **receives** it.
- Confirm the `alert` data points arrive in dataset `interviewsyntax_traffic` (query `blob1 = 'alert'`).
- Cloudflare notifications for Worker errors: check which events can trigger a notification and whether a log line can. This is unverified. Until it is shown to work, the delivery path is the `/admin` Accounts block (Phase 7) plus a daily manual look, and the owner must be told so.
- Create a test alert on the scratch deployment and confirm a human sees it within the intended time.

## Secrets and configuration
Ledger keys (`LEDGER_KEY_V1`, `LEDGER_KEY_CURRENT`), Google client credentials and `PUBLIC_ORIGIN` are present, non-empty and correct (an empty secret has happened here before: `/admin` returned 404). Auth must refuse to enable with a missing or weak key; confirm on the preview.

## Google
`SELF_SERVICE_DELETE` stays unset until `auth_time` is confirmed. Consent screen status, authorised domain and brand verification, `auth_time` availability, redirect URIs, behaviour of the `netlify.app` domain. See `REAL-GOOGLE-CHECKLIST.md` (the manual steps) and `LAUNCH-CHECKLIST.md` (everything else, in order). Self-service account deletion stays off until `auth_time` is confirmed.

## Netlify
`private.mjs` forwards cookies and every `Set-Cookie`, is never cached by the CDN, and `/api/*` caching is unchanged. Check response headers on the deployed preview, not only locally.
