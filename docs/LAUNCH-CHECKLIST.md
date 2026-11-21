# Production launch checklist

Nothing below has been done. Every item that touches Cloudflare, Netlify, Google or GitHub needs the owner's explicit go at the time. Tick a box only when you have seen the result. `scripts/release-check.mjs` refuses to say "ready" while any box here, or in `REAL-GOOGLE-CHECKLIST.md`, is empty.

Order matters: backend first (nothing changes for visitors while the flag is off), then frontend, then the flags.

## A. Decisions only the owner can make
- [ ] Privacy page contact address chosen and put in `privacy.html` in place of the marked placeholder (nobody else invents it).
- [ ] Custom domain, or a recorded decision to stay on `netlify.app` (see `REAL-GOOGLE-CHECKLIST.md`, section 1).
- [ ] Self-service deletion stays **off** at launch (default), or is switched on only after `REAL-GOOGLE-CHECKLIST.md` section 4 fully passed.
- [ ] D1 plan confirmed (free or paid) and the dashboard read cost in `OPERATIONS.md` "Capacity" accepted, or one of its options chosen.
- [ ] Who looks at alerts, how (query in `OPERATIONS.md`, or a Cloudflare notification), and that a test alert actually reached them.

## B. Real Google
- [ ] `docs/REAL-GOOGLE-CHECKLIST.md` completed on a test location, every box ticked, results table filled in.

## C. Cloudflare (production), one step at a time
- [ ] Export of the existing `roundwise-db` taken first (rollback point). Time Travel is available on it.
- [ ] `interviewsyntax-users` D1 database created; `migrations/users/0001_users.sql` applied (it includes the `dashboard_budget` table); `migrations/content/0001_deletion_ledger.sql` applied to `roundwise-db`. (Both are new tables only; the content tables are untouched. A down script exists for each.)
- [ ] `USERS_DB` binding uncommented in `wrangler.toml` with the real id; no other `wrangler.toml` change.
- [ ] Secrets set interactively: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (the **production** client), `LEDGER_KEY_V1`, `LEDGER_KEY_CURRENT`. `PUBLIC_ORIGIN` set to the production origin exactly.
- [ ] Worker deployed with `AUTH_ENABLED` **unset**. Public site and API behave exactly as before (compare `/api/v1/health`, a company page, `/prep/ai`).
- [ ] Cron `*/15 * * * *` is listed under Triggers; with the flag off, logs show no `reconcile` lines.

## D. Netlify and the frontend
- [ ] Frontend merged and deployed with `AUTH_ENABLED` **unset**: the site looks exactly as before (no Sign in button).
- [ ] `node scripts/verify-preview.mjs https://<production site>` passes and reports the feature OFF (private routes answer 404; every non-page path is not downloadable; public API still CDN-cached).
- [ ] The Netlify `API_KEY` equals the Worker's `API_KEY`.

## E. Switching on
- [ ] Production OAuth client's redirect URI is exactly `https://<production site>/auth/callback`.
- [ ] `AUTH_ENABLED=true` set on the Worker **and** in Netlify. `SELF_SERVICE_DELETE` still unset.
- [ ] `node scripts/verify-preview.mjs https://<production site> --start-sign-in` passes and reports ON.
- [ ] Owner signs in for real, marks two questions, signs out and in again, opens the dashboard, checks the privacy page shows the real contact address.
- [ ] `wrangler tail`: `auth_ok` appears, no `auth_failed` or `auth_config_invalid`; `ops/sessions-status.sql` shows the session.
- [ ] Rollback rehearsed once: set both flags off, confirm the Sign in button disappears and public pages are unaffected, set them on again.

## F. First days
- [ ] Analytics: `ADMIN_PASSWORD` set; `/admin/users` answers 401 without the password and shows the people report with it; the same path through the site does not reach it; the privacy page's activity-record wording was read and approved (`ANALYTICS.md`, "Owner decisions still open").
- [ ] Daily for the first week: alert query and `ops/sessions-status.sql` (`OPERATIONS.md`), `auth_failed` reasons, D1 rows read vs the load-test numbers.
- [ ] Time Travel restore procedure (`DELETION-RECOVERY.md`) rehearsed once on scratch databases.
- [ ] `ROADMAP.md` updated: sign-in live, what remains.
