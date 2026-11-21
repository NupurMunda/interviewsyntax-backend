# Staging status (2026-11-21)

Isolated staging for Google sign-in. Production is unchanged: Worker `ab857330`, `AUTH_ENABLED` unset, its secrets and variables untouched, no production D1 write (content writes stayed at 45,549 for the day, `deletion_ledger` still 0). No secret is in this file or in git.

## What exists

| Item | Value |
|---|---|
| Staging Worker | `interviewsyntax-backend-staging`, version `b38e9224-d86f-4bf3-90da-2657c866bdd0` (later secret uploads created newer versions of the same Worker) |
| Worker URL | https://interviewsyntax-backend-staging.nupurmunda66.workers.dev |
| Config | `wrangler.staging.toml` (deploy only with `npx wrangler deploy -c wrangler.staging.toml`) |
| Staging users DB | `interviewsyntax-users-staging`, id `3fd6f2fe-27d9-4bab-8879-70f3f3fc00f4`, migration `users/0001` applied, fake seeded users only |
| Content DB | production `roundwise-db` (`b0415518-...`), **SELECT-only** (below) |
| Staging site (planned) | https://staging--interviewsyntax.netlify.app (frontend branch `staging`, pushed, same commit as `main`: `e50ab9e`) |
| **OAuth callback URL** | `https://staging--interviewsyntax.netlify.app/auth/callback` (the Worker sends `PUBLIC_ORIGIN` + `/auth/callback`; Netlify's `private.mjs` maps it to the Worker's `/v1/auth/callback`; confirmed in the live redirect) |
| Public vars (in toml) | `PUBLIC_ORIGIN`, `ALLOWED_ORIGIN` (staging site), `AUTH_ENABLED=true`, `CONTENT_READONLY=true`, `LEDGER_KEY_CURRENT=1` |
| Staging secrets | `LEDGER_KEY_V1` (random, set, never shown); `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` hold **temporary placeholders** (so the auth code can start); sign-in redirects to Google but Google will reject until you replace them |
| Not on staging | no cron, no analytics dataset. `API_KEY`: **not set yet**: you set the same new value on this Worker and in Netlify (steps below); production's key is never used here |

## Isolation, verified
- Content is read-only in code: `src/read-only.ts` wraps the content D1 binding (`CONTENT_READONLY=true`): a statement must start with SELECT/WITH and contain no write or schema keyword, or it is refused when prepared; no `exec`/dump method is offered. It is applied in the Worker entry, so the public API, sign-in routes, dashboard, existence checks, deletion-ledger reads and the cron path all go through it. Tests (`tests/read-only.test.ts`) cover refused statements, the account routes' content reads and every public route through the Worker entry.
- Live: after about 60 staging requests and the full journey, production `roundwise-db` shows rows written 45,549 (unchanged), `deletion_ledger` 0, derived tables unchanged, the production users DB has 0 new writes.
- Staging has its own users DB, ledger key, limiter namespaces (2001-2005); production Worker/secrets/deployment unchanged (checked after).
- Residual risk: the guard is application code, not a database permission (D1 has none). Removing `CONTENT_READONLY` from the toml would remove it; `-c wrangler.staging.toml` plus this note are the safeguards.

## Journey checks (`node scripts/staging-check.mjs <worker> <origin> <tokens.json>`), 38 of 38 passed against the real staging Worker
Seeded session sign-in, private/no-store headers, unknown token cleared, isolation between two people (own marks only), Done, Revisit, duplicate op, stale-device 409, clear, unknown question 404, company track/untrack, cross-origin / missing-Origin / non-JSON / no-session writes refused, a user id in a body refused, self-service deletion off (403), sign-in start (state, nonce, S256 PKCE, exact callback, cookie HttpOnly/Secure/Lax), callback with no cookie / wrong state / no state / forged code / replayed state all rejected with no session, an expired session treated as signed out, logout revokes server-side (old cookie 401), cross-origin logout refused, dashboards. Cross-device sync is the same server state read by any cookie; it is shown by the second-person and re-read checks, and needs a real two-browser check with Google.

## Actual Cloudflare CPU (`wrangler tail`, staging Worker; Free-plan limit is 10 ms)
Other routes: `/v1/me`, logout, sign-in start, callbacks 0-5 ms; progress write 2-3; progress list (2,181 marks) 4-5; company list, prep and graph 3-6.

**Dashboard.** First design (breakdown cap 2,500, one run of 11): 100 marks median 8; 1,000 median 10; 2,181 median 14 (10-31); 3,000 median 17. The cost grew with marks, so the breakdown cap is now **500 most recent marks** (`FULL_BREAKDOWN_MARKS`); the response then carries `partial: true` and `breakdownMarks: 500`, the totals still count every mark, and the dashboard page says "Company counts below use your 500 most recent marks" (staging branch only for now). A second change has SQLite pack the marks into the content query's JSON parameter, instead of 500 rows being decoded and rebuilt in JavaScript. Bisecting on the staging Worker (probe, not kept) showed where a warm dashboard goes: session + limiter about 1 ms, reading the marks 2-3 ms in total, reservation + content aggregation 2-5 ms, the rest 1-2 ms.

Final, warm requests (6 per account, interleaved, cap 500 + packing): 100 marks 5-6 ms, 500 marks 7-9, 1,000 marks 7-8, 2,181 marks 7-10, 3,000 marks 7-8. CPU no longer grows with the account; about 80% of requests are 5-8 ms. **Not comfortably below 10 in every case**: roughly one request in five, the first dashboard on a fresh isolate (the memory caches for company names, totals and the content check are refilled: about 600-800 ms longer wall time, 4-5 extra D1 round trips), took 15-34 ms. On this idle staging Worker that is about 6 of 30; a busy production Worker has more warm isolates but will always see some. None of the roughly 130 dashboard requests measured over the two days was stopped (all outcomes `ok`), but 10 ms is the documented limit, so treat this as "typical 5-8 ms, cold 15-35 ms, enforcement unproven". Removing the cold cost would mean not caching in memory (more D1 reads) or a paid plan; neither is proposed.

Rows read per dashboard view as reported by D1 (staging budget table): 100 marks 1,660; 500: 4,220; 1,000: 5,500; 2,181: 11,600; 3,000: 14,900. The reservation estimate was refit to 1,300 + 6 per mark (above all of them).

## Free-tier usage (account-wide, 12:45Z)
D1 reads 2,163,016 (43.3% of 5M), writes 53,345 (53.3% of 100k). Of the day's reads, about 0.49M are the staging users DB (dashboard measurements) and about 0.3M production content read by staging; production content writes are **still 45,549** (all from migrations 0002-0005 this morning). Both reset at 00:00 UTC. Heavy dashboard testing is read-hungry (up to 15k rows a view): do not repeat the large runs on the same day as other work. Netlify function usage: not visible without a Netlify login; the staging branch has not deployed.

## Remaining manual steps (yours)
1. **Staging API key (never the production one).** In PowerShell: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`, keep the output in a password manager, then
   `cd C:Projectoundwise-backend` and `npx wrangler secret put API_KEY -c wrangler.staging.toml` (type/paste at the prompt).
   Use the same value in Netlify in step 2. A Worker holding a key answers 401 to anything without it, so a mismatch shows immediately (staging site errors, or `curl` of the Worker URL without the header returns 401 and the key-ed one returns 200).
2. **Netlify** (Site configuration): *Build and deploy, Branches and deploy contexts*: enable branch deploys for branch `staging`. Then *Environment variables*: add each of these with scope **Branch deploys** (never "Production"), runtime **Functions** enabled:
   | Variable | Value |
   |---|---|
   | `AUTH_ENABLED` | `true` |
   | `API_BASE_URL` | `https://interviewsyntax-backend-staging.nupurmunda66.workers.dev` |
   | `API_KEY` | the staging key from step 1 (a different value from the production variable) |
   Leave the existing Production-scope variables alone. Check afterwards that https://interviewsyntax.netlify.app/api/v1/me still returns 404.
3. **Google Cloud** (console.cloud.google.com): project (e.g. `interviewsyntax-staging`); Google Auth Platform / OAuth consent screen: External, publishing status **Testing**, app name, your support and developer emails, scopes exactly `openid`, `email`, `profile`, Test users: your own Google account(s); Clients, Create client, type **Web application**: Authorized JavaScript origins **empty**; Authorized redirect URI **exactly** `https://staging--interviewsyntax.netlify.app/auth/callback` (no trailing slash). Download or copy the client id and secret only into the next step, never into chat, files or commits.
4. Put them on the staging Worker (typed at the prompt): `npx wrangler secret put GOOGLE_CLIENT_ID -c wrangler.staging.toml` then `npx wrangler secret put GOOGLE_CLIENT_SECRET -c wrangler.staging.toml`. (This replaces the two placeholders.)
5. Tell me when 1-4 are done. I then run, against the staging site: `verify-preview.mjs https://staging--interviewsyntax.netlify.app --start-sign-in`, re-run the 38-check journey with `STAGING_API_KEY` set, and walk you through the real-Google checks (sign-in, refresh, two browsers, logout, cancel at Google, second account, `auth_time`). Google expires Testing-mode consent after 7 days.
6. When finished, delete the seeded fake users: `DELETE FROM users WHERE google_sub LIKE 'seed-sub-%'` on the staging DB (cascades to sessions, marks and tracked companies).

## Domain and Google OAuth
- **netlify.app**: Google verifies the registrable ("top private") domain behind the home page, privacy page and redirect URI; you cannot prove ownership of `netlify.app` (my inference from Google's published rules; its pages do not name Netlify). So it works for **Testing** (up to 100 test users, no verification) but real public use needs "In production", which brings brand verification of the domain. A custom domain you own solves this. Sources: [Google brand verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification), [policy compliance](https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance).
- **Recommendation**: `interviewsyntax.com`, registered at Cloudflare Registrar (at-cost; about $10.5 a year for .com per third-party sources, check cloudflare.com/domains). Same name as the brand, trusted by users and Google, easy to verify in Search Console, DNS at Cloudflare. Runner-up `interviewsyntax.dev` (about $12-15, unverified). A public registry (RDAP) lookup for `.com .dev .app .io .in .ai .co .org .net` returned "not found" for all, which suggests they are unregistered, but only the registrar's search is authoritative. Nothing was bought and no DNS was changed.
- **What changes when you move**: add the domain in Netlify and point DNS at it (CNAME to the Netlify site); `PUBLIC_ORIGIN` becomes `https://<domain>`; new Google redirect URI `https://<domain>/auth/callback`; sessions are per host (`__Host-` cookies), so there are none to migrate before launch. Do this **before** production sign-in so nobody signs in on `netlify.app` first.

## Privacy contact (pending, yours)
`privacy.html` still contains the marked `[PLACEHOLDER ...]` (`data-contact-placeholder`) and a test checks it. Nothing was invented. When you choose a dedicated support address (ideally on the new domain), give it to me: it replaces that one element, the placeholder test is updated, and it ships with the next frontend release.

## Outstanding decisions
1. Dashboard CPU: decided (cap 500); cold-isolate spikes accepted unless you want otherwise.
2. Custom domain: **postponed** (nothing bought, no DNS change).
3. Support email address: pending placeholder, yours to supply.
4. `1147dd9` and the dashboard commits ride the next planned production Worker deploy (no standalone deploy). Whether (cold-start tweak) ships with the production Worker redeploy that will also carry `read-only.ts` (inert on production: no `CONTENT_READONLY` there).

## Launching production authentication later (exact order)
1. Staging passes with real Google, including `auth_time`; decisions above made; privacy contact set; frontend release with that contact deployed (normal `main` push).
2. Domain live in Netlify (if chosen); production Google client created with redirect URI `https://<production host>/auth/callback`.
3. Worker secrets (typed at prompts): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `LEDGER_KEY_V1` (new random, keep an offline copy); variables `PUBLIC_ORIGIN`, `LEDGER_KEY_CURRENT=1`. Do not set `SELF_SERVICE_DELETE`.
4. Redeploy the production Worker (`npx wrangler deploy --keep-vars`) with `AUTH_ENABLED` still unset; verify public answers (`compare-public.mjs`).
5. Set `AUTH_ENABLED=true` on the Worker and in Netlify (Production scope); `node scripts/verify-preview.mjs https://<host> --start-sign-in` in the frontend; sign in yourself; watch `wrangler tail` for `auth_ok`.
6. Rollback: unset both flags. Production Google consent screen to "In production" once the domain is verified.
