# Sign-in and progress: architecture and status

The public site and public API are unchanged and need no sign-in. Everything below is additive and off until `AUTH_ENABLED=true`. Nothing in this document has been deployed or pushed; the work is committed locally only.

## Phase status

| Phase | Scope | Status |
|---|---|---|
| 1 | Permanent question ids (`kb`, registry) | Done locally, tested |
| 2 | Users and ledger schema, DB interface, deletion machinery, cron, recovery tooling | Done locally, tested (see below) |
| 3 | OAuth, sessions, CSRF, reauth | Done locally, tested with a stubbed Google (not real Google) |
| 4 | Progress, companies, dashboard, `DELETE /me` (API only) | Done locally, tested on SQLite and the real local D1 engine |
| 5 | Netlify `private.mjs` pass-through (`roundwise-frontend`) | Done locally, tested with a fake Worker (not a real Netlify runtime) |
| 6 | Frontend, sync module and browser tests (`roundwise-frontend`) | Done locally, tested in a real browser against the real `private.mjs` and a fake Worker (not the real Worker, not real Google) |
| 7 | Real-Worker browser tests, scheduled session purge, load test, runbook, real-Google and launch checklists, release gate | Done locally (see below); the real-Google items are owner-run and open |

## What Phase 7 implements
- **Real-stack browser tests** (`roundwise-frontend`, `npm run test:e2e:real`): the real Worker (`src/worker.ts`) on local D1 under workerd, the real Netlify `api.mjs` and `private.mjs`, the real pages, and a local stand-in for Google that signs real RS256 tokens and checks state, nonce, PKCE and the client secret. The test Worker entry (`tests/e2e-real/worker.ts`) only rewrites Google's two URLs to the stand-in and offers SQL/cost test controls; production code is untouched. Covers the complete product journey (signed-out browsing, sign-in, tracking companies, Done/Revisit, dashboard checked against the database, browser restart with only the saved cookie, sign-out, continued browsing, signing back in), a second account on the same browser, cancelled and forged sign-ins, a two-device conflict, and an expired session with the real cron, on desktop and mobile. The launcher is `scripts/e2e-real-backend.mjs` and leaves no process behind.
- **Scheduled purge** (`purgeExpired` in `src/auth/session.ts`, called first by `scheduled()`): expired sessions and finished sign-in attempts are deleted in indexed batches of 500, at most 10 batches per table per run, independently of the deletion work (a failure in either never skips the other; failure raises the `purge_failed` alert). Expired sessions never authenticated anyway (`lookupSession` checks `expires_at` itself); this closes the Phase 6 storage gap. No migration was needed: `idx_sessions_expires` and `idx_attempts_expires` already existed (a test asserts the query plan uses them). Tests: `tests/session-cleanup.test.ts`.
- **Load test** (`scripts/load-test.mjs`, results in [LOAD-TEST-RESULTS.md](LOAD-TEST-RESULTS.md)): concurrent writes, same-question races, retries, dashboard and progress reads for light and heavy accounts, mixed load, production rate limits, with D1 rows read/written per request.
- **Operations**: [OPERATIONS.md](OPERATIONS.md), `ops/sessions-status.sql`, `ops/revoke-sessions.sql`, `ops/revoke-all-sessions.sql` (executed by tests).
- **Owner-run checks**: [REAL-GOOGLE-CHECKLIST.md](REAL-GOOGLE-CHECKLIST.md), [LAUNCH-CHECKLIST.md](LAUNCH-CHECKLIST.md), and `roundwise-frontend/scripts/verify-preview.mjs` for a deploy preview.
- **Release gate**: `node scripts/release-check.mjs` runs every suite in both projects and the owner items; it prints READY only if all pass.

## What Phase 6 implements (frontend, `roundwise-frontend`; invisible until `AUTH_ENABLED` is on)
- `js/account.js`: reads `/me` in the background (3 s limit; any failure leaves the page exactly as it is today), the sign-in dialog, the account menu (name, email, support reference, dashboard, privacy, sign out) and the progress selectors. Pages hand it a row and a callback; it adds nothing to a page unless sign-in is on.
- `js/sync.js`: server-authoritative sync with no DOM. Every write carries the revision it was based on; a 409 adopts the server state, tells the person once and never resends. Offline writes queue with a stable `opId`. The browser copy is keyed by the account's public reference and erased at sign-out and deletion (other tabs follow). A refresh never overwrites a change that finished while it was in flight, and a failed first load retries the load.
- Selectors on every list that has question ids: company coding problems, company AI and system-design questions, the AI and system-design prep lists and the question page. A company "Track" toggle. Not shown as "not started" while loading (disabled and `aria-busy`).
- `/dashboard` (totals, followed companies, account deletion) and `/privacy`. The deletion section only offers deletion when `canDelete` is true; otherwise it explains operator-assisted deletion and shows the support reference.
- Google's official sign-in button artwork (`img/google-signin-light.svg`, `-dark.svg`, unmodified from Google's published Sign in with Google assets), used at its fixed size.
- Tests: `tests/sync.test.mjs` (27), `tests/privacy.test.mjs` (4), and Playwright (`npm run test:e2e`): behaviour, axe accessibility audits (light and dark, signed out and in, menu, dialog, dashboard, deletion step) and layout at 320 to 768 px. The browser tests run the real `private.mjs`; the Worker behind it is a fake that follows the revision rule, so Worker behaviour itself is covered only by this repo's tests.
- **Closed in Phase 7:** expired session records (which hold name and email) used to be deleted only by bounded cleanup at sign-in. The cron now purges them (see Phase 7). They always stopped working at once.
- **Before sign-in is switched on:** the privacy page has a marked placeholder for the contact address (`tests/privacy.test.mjs` fails to be updated without it being noticed); sign-in stays off until the owner supplies a real address.

## What Phase 4 implements (API only; no frontend yet)
- `src/user/queries.ts` (all SQL for signed-in data) and `src/user/routes.ts`. Routes, all under `/v1/me`, all private and `no-store`: `GET/PUT /progress`, `GET /companies`, `PUT /companies/:slug`, `GET /dashboard`, `DELETE /` (account deletion).
- Writes are compare-and-swap on a server revision with an idempotency key; conflicts return 409 with the current state; no client clock is used. The exact rule: [PROGRESS-SYNC.md](PROGRESS-SYNC.md).
- Writes check the question or company exists (visible, right kind) and are limited per person (`u:<id>`, 60/min on `RATE_LIMITER`) on top of the per-address `/v1/me*` guard (`ME_LIMITER`, 240/min). The progress list (30/min) and dashboard (10/min) have their own per-person limits, and the dashboard also has a daily read budget (`src/user/budget.ts`, `dashboard_budget`; see `OPERATIONS.md`): a soft cap that reserves an estimate (`6000 + 27n`) atomically, is corrected to the rows D1 reports, and fails closed (503 for the dashboard only) when its table or settings are unusable. Account deletion removes the budget rows as a best-effort step; the nightly cleanup also removes orphans. Bodies are strict, 2 KB at most, JSON only, same-origin only.
- Dashboard: two reads of the users database in one batch, then the content database queried with the person's ids as one JSON parameter (`json_each`), then one lookup for company names. Orphans stay stored and are never counted. Public totals come from the `content_totals` table filled by the KB export (counted by D1 from the rows just loaded; falls back to a live count when the table is absent) and are kept in Worker memory for 5 minutes.
- Account deletion: `DELETE /v1/me` needs our origin, a session, the typed phrase `delete my account` and a verified recent sign-in (`reauth_at`). **Off by default** (`SELF_SERVICE_DELETE` unset): it answers 403 `deletion_unavailable`. While off, deletion is operator-assisted with `ops/request-deletion.sql`, which only marks the account; the cron then runs the normal steps. `GET /v1/me` returns `canDelete` and `ref` (the reference the person quotes to support).
- Maintenance: old `none` rows are pruned (35 days, 500 per cron run, indexed).
- Tests: `tests/progress.test.ts` (34), the extended `npm run test:worker-d1` (15 checks on real local D1, including a CAS race, pruning, and the `json_each` dashboard).
- **Not in Phase 4:** the selectors, sign-in modal, dashboard page, privacy page, accessibility and mobile layout, and the client sync queue. They are Phase 6, so nothing is visible to people yet.

## What Phase 3 implements (behind `AUTH_ENABLED="true"`, off by default)
- `src/auth/config.ts` (settings, fail closed), `crypto.ts`, `google.ts` (authorization URL, code exchange, ID-token verification), `session.ts`, `routes.ts` (the endpoints), `index.ts` (Worker wiring). `src/worker.ts` sends `/v1/auth/*` and `/v1/me` to this app only when the flag is exactly `"true"`; every other path is the unchanged public app.
- Endpoints: `GET /v1/auth/google?next=`, `GET /v1/auth/callback`, `POST /v1/auth/reauth`, `POST /v1/auth/logout`, `GET /v1/me`. Netlify forwarding (`/auth/*`, `/me*`) is `roundwise-frontend/netlify/functions/private.mjs` (Phase 5), off unless the Netlify variable `AUTH_ENABLED` is `"true"`.
- Settings (Worker secrets and vars): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PUBLIC_ORIGIN` (exact origin, https except localhost), `LEDGER_KEY_V<n>` and `LEDGER_KEY_CURRENT`, optional `SESSION_IDLE_DAYS` (14), `SESSION_ABSOLUTE_DAYS` (90), `REAUTH_MAX_AGE_MINUTES` (10). Missing or malformed values answer 503 on the auth routes only.
- Tests: `tests/auth.test.ts` (46), `tests/worker-auth.test.ts` (3): stubbed Google with a generated RSA key. Real Google is not involved anywhere.

## Security assumptions (Phase 3)
1. **TLS and the proxy:** Netlify terminates TLS and forwards to the Worker with `x-api-key`; only it can call the auth routes, and `x-client-ip` is trusted only with a valid key. The Worker's own address is therefore not a public sign-in endpoint.
2. **Google is the identity authority.** We trust a Google-signed ID token only after: RS256 pinned (never the token's own choice), signature against Google's published keys, issuer, audience (and `azp` for multi-audience tokens), expiry and issued-at with 60 s skew, our per-attempt nonce, a non-empty subject. The keys come from Google over HTTPS and are cached for an hour, refetched at most once a minute.
3. **Binding an attempt to one browser:** random `state` (256 bit) stored only as a hash, mirrored in an HttpOnly `__Host-oauth` cookie; PKCE S256; nonce; single use (atomic delete); 10 minute lifetime. A callback without the matching cookie is refused, which stops login CSRF.
4. **Sessions** are random 256-bit tokens in an HttpOnly, Secure, SameSite=Lax `__Host-sid` cookie; only the SHA-256 hash is stored. A database read does not reveal a usable cookie. Expiry is by timestamp inside the lookup. Idle (14 d) slides at most once an hour; absolute (90 d) never extends.
5. **CSRF:** SameSite=Lax cookies, an exact `Origin` match on every POST, JSON-only body on reauth; sign-in start is a GET that changes nothing but creates a short-lived attempt.
6. **No tokens kept:** Google's access and ID tokens are used once and discarded; no refresh token is requested (`access_type` is not set).
7. **Personal data:** the Google subject lives only in `users`; name and email only in `sessions`, and only the email if Google marks it verified. Logs hold event names and reason codes, never identifiers (tested).
8. **Open redirects:** the post sign-in destination is a same-site path or `/`; `/auth/*` and `/me*` are refused as destinations.
9. **Recent authentication is unproven against real Google.** The reauth flow asks for `auth_time` (claims, `max_age`, `prompt=login`) and accepts nothing without a fresh, present `auth_time` on an attempt tied to this session and account. Whether Google returns it to our client is unknown, so self-service deletion must stay off (Phase 4) until a real test confirms it.
10. **Fail closed:** ledger unreadable at sign-in means no sign-in; an account being deleted cannot sign in; bad config disables auth routes only.
11. **Not covered:** account takeover at Google, a compromised device, XSS on our own pages (CSP is unchanged, HttpOnly protects the cookie but not actions taken from the page), and malicious browser extensions.

## What Phase 2 implements
- `migrations/users/0001_users.sql`, `migrations/content/0001_deletion_ledger.sql` and their down scripts (`migrations/down/`).
- `src/db.ts` (the `Db` interface and the D1 adapter), `src/db-sqlite.ts` (local and test adapter), `src/ledger.ts` (versioned HMAC keys), `src/deletion.ts` (resumable deletion, sign-in guard, reconcile, sweep), `src/cron.ts` (15-minute reconcile and alerts).
- `ops/deletion-status.sql` and `ops/deletion-recover.sql` for stuck deletions. How deletion, backups and recovery work: [DELETION-RECOVERY.md](DELETION-RECOVERY.md).
- `wrangler.toml`: a cron trigger (a no-op until auth is enabled) and a **commented-out** `USERS_DB` binding. No database exists remotely.

## Three kinds of test, and what each proves

| Kind | Command | Runs on | Proves | Does not prove |
|---|---|---|---|---|
| Unit and logic | `npm test` (`tests/deletion.test.ts`, `recovery.test.ts`, `db.test.ts`) | SQLite in process, fake D1 binding | Deletion states, ledger, restore, retries, recovery SQL, alerts, logging | Real D1 behaviour |
| Local engine | `npm run test:d1-local` | Real D1 engine via `wrangler d1 execute --local` | Migration applies, foreign keys enforced, a failed multi-statement file rolls back | That the Worker's `d1Db` adapter does so |
| Real stack in a browser | `npm run test:e2e:real` (frontend) | Real Worker on local D1, real Netlify functions, real pages, local stand-in for Google | The whole journey through the real code, on desktop and mobile | Real Google, real Netlify runtime, production D1 |
| Worker integration | `npm run test:worker-d1` | `wrangler dev --local`: workerd, real local D1 bindings | The production `d1Db`, `deleteAccount`, `admitUser` and `scheduled()` code through real bindings, including a rolled-back failed batch | Production D1 (network, latency, limits, Time Travel), the cron trigger firing, real secrets |

The Worker test starts the pinned local `wrangler` directly and stops its whole process tree (`scripts/lib/wrangler.mjs`); it asserts that nothing still answers on the port afterwards.

## Not yet tested (known gaps)
The full checklist of what only production can prove is in [PRODUCTION-VERIFICATION.md](PRODUCTION-VERIFICATION.md). In short:
- **Production D1**: nothing has run against a remote database. Before first deploy, with `AUTH_ENABLED` off: apply migrations to a scratch database, run `test:worker-d1`-style checks against a deployed preview Worker with scratch bindings, then rehearse rollback.
- **The cron trigger firing** on Cloudflare, and the Analytics Engine alert point arriving. Only the handler is tested.
- **Cloudflare notifications on log events**: not verified. The reliable signals are the repeating `deletion_alert` log, the `alert` Analytics point, and `ops/deletion-status.sql`.
- **Real Google** (`auth_time`, consent screen, domain): untested. Owner-run steps are in [REAL-GOOGLE-CHECKLIST.md](REAL-GOOGLE-CHECKLIST.md). The local stand-in proves our handling of a correct token, not Google's behaviour.
- **Netlify precedence** between a function path and redirects: made irrelevant by tests (no redirect matches a private route) and checked on a real deploy by `roundwise-frontend/scripts/verify-preview.mjs`, which has not been run against Netlify.
- **Revision rule for progress**: implemented and tested on SQLite and the real local D1 engine; see [PROGRESS-SYNC.md](PROGRESS-SYNC.md). Not run on production D1.
- **Dashboard cost on production D1**: measured locally (about 6,600 rows read for 25 marked questions, about 113,000 for all 4,075; `LOAD-TEST-RESULTS.md`). What D1 *bills* for `json_each` rows on the hosted service, and which plan applies, are unconfirmed; see `OPERATIONS.md` "Capacity" for the options.
- **Both databases restored to before a deletion**: documented as unprotected.
- **Registry commit:** `data/question-ids.tsv` is committed locally (baseline `d59f5d5`, not pushed). The append-only checks (`kb` `ids:verify` and `validate`, `tests/registry.test.ts`) compare against the committed file. It becomes permanent on the remote only when the owner approves the push; until then a lost local repository would lose the id assignments.
