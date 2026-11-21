# Google sign-in: audit, setup and staging plan

Written 2026-11-21 from the code at backend `0a7702e` (the deployed Worker `ab857330`) and frontend `e50ab9e` (live). Nothing here has been done:
no Google project, secret, flag, staging resource or deploy exists yet. Every item that touches Google, Cloudflare or Netlify needs the owner's go at the time.
Never paste a client secret into chat, a file, a commit or a Netlify variable that the browser can read.

## 1. Audit (checked in the code, not the docs)

| Area | Verified in code | Where |
|---|---|---|
| Authorization request | Authorization-code flow, scope exactly `openid email profile`, `prompt=select_account` | `src/auth/google.ts` |
| State / login CSRF | 256-bit random state; its hash is stored in `oauth_attempts` (10 min); the raw state is also in a `__Host-oauth` cookie, so a state planted by someone else fails; compared with a constant-time hash compare; the attempt row is consumed by one `DELETE ... RETURNING`, so a replay finds nothing; the cookie is cleared on every callback | `routes.ts` (`startAttempt`, `/v1/auth/callback`) |
| PKCE and nonce | Verifier per attempt, challenge method S256, sent at the token exchange; nonce stored with the attempt and compared to the ID token's | `google.ts`, `routes.ts` |
| ID token | Algorithm pinned to RS256 with a `kid`; signature checked against Google's JWKS (cached, one refetch a minute); `iss` is Google's two issuers; `aud` equals our client id (and `azp` when `aud` is a list); `exp` and `iat` with 60 s skew; `sub` length-checked | `verifyIdToken` |
| Verified email | The email is kept only when `email_verified` is true; the person is identified by `sub`, not by email | `verifyIdToken` |
| Redirect safety | The callback only redirects to `PUBLIC_ORIGIN` plus a checked path: relative only, no `//`, backslash, control character, `/auth/*` or `/me*`; the Netlify proxy additionally allows only Google's sign-in host or its own host | `safeNext`, `private.mjs` |
| Sessions | 256-bit random token; only its SHA-256 is stored; idle expiry 14 days, absolute 90 days (configurable); expiry is checked on every lookup, the cron only tidies; a user being deleted never authenticates | `session.ts` |
| Cookies | `__Host-sid`: HttpOnly, Secure, SameSite=Lax, Path=/, no Domain (the proxy also drops any Set-Cookie that has a Domain or is not ours) | `routes.ts`, `config.ts`, `private.mjs` |
| CSRF on writes | Every PUT/POST/DELETE requires `Origin` equal to `PUBLIC_ORIGIN`, a JSON content type and a size cap; plus SameSite=Lax | `sameOrigin`, `writeGuard` |
| Rate limits | Sign-in routes 30 per minute per address (`AUTH_LIMITER`), `/me*` 240 (`ME_LIMITER`), writes 60 per person, list 30, dashboard 10 per person plus a daily read budget | `routes.ts`, `user/routes.ts` |
| Account isolation | Every progress, company and dashboard query is keyed by `session.userId` from the server-side session; the browser never supplies a user id. D1 has no row-level security, so isolation is by these queries (covered by tests) | `user/queries.ts` |
| Logout | Deletes the session row, clears the cookie, answers 503 and keeps the cookie if the database is down | `/v1/auth/logout` |
| Errors | The browser only sees `denied`, `expired`, `invalid`, `unavailable` or `deleting`; the detailed reason goes to the log; a bad config answers 503 for sign-in only | `fail`, `index.ts` |
| Deletion | Self-service deletion is **off** (`SELF_SERVICE_DELETE` unset): `DELETE /me` answers 403; it would also need a fresh Google `auth_time`. Deletion is operator-assisted (`ops/request-deletion.sql`) | `user/routes.ts` |
| Off switch | `AUTH_ENABLED` must be exactly `true` on **both** the Worker and Netlify; otherwise `/auth/*` and `/me*` answer 404 and the pages add nothing | `worker.ts`, `private.mjs` |

Production database is ready: `interviewsyntax-users` has `users, sessions, oauth_attempts, user_progress, user_companies, user_activity, activity_daily, dashboard_budget`; `roundwise-db` has `deletion_ledger`.

Observations (not blockers, decide whether to act):
- Signing in again does not revoke an older session of the same person; it expires on its own. Logout revokes only the session being used.
- The session cookie lives 90 days in the browser while the server expires idle sessions after 14; the server decides.
- Cloudflare rate-limit bindings are per location and approximate, so treat the limits as a flood guard, not an exact quota.
- The Worker caches its built auth app (and a failed build) per isolate; after changing secrets the new deploy/version starts fresh isolates.

Not provable locally (see `REAL-GOOGLE-CHECKLIST.md`): that real Google returns `auth_time` (so deletion stays off), what Google allows on a `netlify.app` address for consent-screen branding/publishing, and the dashboard's real Worker CPU with ~2,500 marks.

## 2. Actual blockers before real users

1. **Privacy page contact**: `privacy.html` still contains `[PLACEHOLDER ...]`. Only the owner can choose the address.
2. **No Google OAuth client exists**, and none of these Worker settings exist (production has only `ADMIN_PASSWORD`, `API_KEY`, `CF_ANALYTICS_TOKEN`): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `LEDGER_KEY_V1`, `LEDGER_KEY_CURRENT`, `PUBLIC_ORIGIN`, `AUTH_ENABLED`.
3. **Real Google run on a staging location** (below), including the dashboard CPU check.
4. Owner decisions: stay on `netlify.app` or get a custom domain; who watches alerts.

## 3. Settings, and where each lives

| Name | Kind | Production value | Set where |
|---|---|---|---|
| `GOOGLE_CLIENT_ID` | secret (treat as one) | from Google | Worker, `wrangler secret put`, typed at the prompt |
| `GOOGLE_CLIENT_SECRET` | **secret** | from Google | Worker only, `wrangler secret put`. Never Netlify, GitHub or the frontend |
| `LEDGER_KEY_V1` | **secret** | 32+ random characters you generate (e.g. `openssl rand -base64 48`) | Worker only. Keep an offline copy: losing it breaks the deleted-account ledger |
| `LEDGER_KEY_CURRENT` | public | `1` | Worker (plain var or secret) |
| `PUBLIC_ORIGIN` | public | `https://interviewsyntax.netlify.app` (exact, no slash) | Worker variable. Must equal the site origin or sign-in and the CSRF origin check fail |
| `AUTH_ENABLED` | public flag | `true` | Worker **and** Netlify; last step |
| `SELF_SERVICE_DELETE` | public flag | leave unset | nowhere |
| `API_KEY` (already set), `API_BASE_URL` (already set) | secret / public | existing | Netlify has both; Worker has `API_KEY`; they must match (already true) |
| `SESSION_*_DAYS`, `REAUTH_MAX_AGE_MINUTES`, `DASHBOARD_*_DAILY_ROWS` | public, optional | defaults 14/90/10/500k/1.5M | not needed |
| `USERS_DB`, `TRAFFIC`, five rate limiters | bindings | already in production | `wrangler.toml`, unchanged |

There are no session signing keys: sessions are random tokens stored hashed, so there is nothing to rotate except Google's secret and the ledger key. The frontend needs no Google client id (sign-in is a server redirect).

## 4. Google Cloud Console

1. Go to console.cloud.google.com, create a project (e.g. `interviewsyntax-auth`), or reuse one you own.
2. APIs and Services, OAuth consent screen (Google Auth Platform): user type External; app name `InterviewSyntax`; your own support and developer contact emails; scopes exactly `openid`, `email`, `profile`; publishing status **Testing**; add your own Google account(s) as test users (up to 100). Only listed test users can complete sign-in while in Testing, which is what keeps a staging address closed to the public.
3. Credentials, Create credentials, OAuth client ID, type **Web application**:
   - Authorized JavaScript origins: **leave empty** (the sign-in is a server redirect, no Google script runs in the page).
   - Authorized redirect URIs: exactly one per client, `https://<host>/auth/callback`. Derivation: the Worker sends `PUBLIC_ORIGIN + /auth/callback`, and Netlify's `private.mjs` maps `/auth/callback` to the Worker's `/v1/auth/callback`.
     - Staging client: `https://<branch>--<site>.netlify.app/auth/callback`.
     - Production client: `https://interviewsyntax.netlify.app/auth/callback`.
4. Copy the client id and secret straight into `wrangler secret put` prompts (no chat, files or commits). Use **separate clients** for staging and production.
5. Publishing to production: for these non-sensitive scopes Google does not require verification, but the consent-screen links (home page, privacy policy) must be on an authorized domain. A shared `netlify.app` host probably cannot be verified as one; I have not confirmed Google's current behaviour, so record what the console says in `REAL-GOOGLE-CHECKLIST.md`. A custom domain removes the question. Until published, production would be limited to test users, so move to "In production" only after the staging run passes.

## 5. Staging

Practical, and recommended. Production stays untouched: it has no `[env]` sections, so staging is a **second Worker with its own config file** (a new `wrangler.staging.toml`, not edits to `wrangler.toml`).

- **Worker**: name `interviewsyntax-backend-staging`, no cron, no custom routes, own `API_KEY`, own Google staging client, `PUBLIC_ORIGIN` = the staging address, `AUTH_ENABLED=true`.
- **Users DB**: a new `interviewsyntax-users-staging`, with `migrations/users/0001_users.sql` applied. No production account data.
- **Content DB**: the Worker needs content to check that a question or company exists, and the deletion ledger. Two options:
  - (recommended) bind staging to the real `roundwise-db` for reading. It is public content, deletion is off so the ledger is never written, and it avoids ~45k D1 writes of a copy, which would count against the same 100k/day account allowance (about 46% already used today). Decision for you, because it is a production binding on a second Worker.
  - or a scratch copy loaded over a day with spare writes.
- **Rate limiters / analytics**: reuse the same binding definitions with new namespace ids (e.g. 2001-2005); omit `TRAFFIC` so staging adds no analytics.
- **Frontend**: a Netlify branch deploy of a `staging` branch cut from `e50ab9e` (requires pushing that branch and enabling branch deploys; both need your go). Set `AUTH_ENABLED=true`, `API_BASE_URL` (staging Worker) and `API_KEY` (staging key) scoped to **branch deploys only**, so the production context never sees them. Netlify password protection is a paid feature; the Google "Testing + test users" restriction is the access control.
- Dashboard CPU: on staging, insert a seeded user with ~2,500 marks and a known session (hash of a token you choose), then read `cpuTime` with `wrangler tail`. No Google login needed for that measurement.

## 6. Test plan (run on staging, then repeat the short list on production)

1. New user signs in; lands back on the page they started from; the menu shows name and email; `__Host-sid` is HttpOnly, Secure, SameSite=Lax, no token in the URL.
2. Returning user: same `users` row, no duplicate.
3. Refresh and a new tab keep the session.
4. Mark Done and Revisit; reload; both persist.
5. Second browser or phone signs in: same marks; a conflicting edit gets "Changed on another device".
6. Dashboard loads; numbers match the marks; on staging also the seeded 2,500-mark account (CPU and `partial` flag).
7. Track a company; dashboard shows it.
8. Logout: cookie cleared, the old cookie value then answers 401 (replay it with curl), public pages still work.
9. Expired session: set `expires_at` in the past in the staging users DB; next request answers 401 and clears the cookie, UI returns to signed-out.
10. Bad callbacks answer a redirect to `/?auth_error=invalid|expired`: wrong `state`, no `oauth` cookie, replayed callback, tampered `code`, a callback after 10 minutes, Cancel at Google (`denied`).
11. One person cannot see or change another's data: a second Google account sees none of the first's marks; a write with someone else's id is impossible by design (no id is accepted), and cross-origin writes (`Origin` different) answer 403.
12. Public site unaffected, `verify-preview.mjs <staging> --start-sign-in` ends "Sign-in feature: ON", production still reports OFF.
13. Privacy page shows the real contact address; `DELETE /me` answers 403 `deletion_unavailable`.

## 7. Production switch-on order (after staging passes and you approve)
Follow `docs/LAUNCH-CHECKLIST.md` sections C to E: secrets, `PUBLIC_ORIGIN` on the Worker, redeploy with `AUTH_ENABLED` unset and re-verify, then set `AUTH_ENABLED=true` on the Worker and in Netlify, run `verify-preview --start-sign-in`, sign in yourself, watch `wrangler tail` for `auth_ok`. Rollback: unset both flags (sign-in disappears, public pages unaffected).

The truncated item 11 of the request ("One user…") is read as the isolation test above; correct me if it meant something else.
