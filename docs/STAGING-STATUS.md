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
| Not on staging | no cron, no analytics dataset, no `API_KEY` (the Worker holds no real data) |

## Isolation, verified
- Content is read-only in code: `src/read-only.ts` wraps the content D1 binding (`CONTENT_READONLY=true`): a statement must start with SELECT/WITH and contain no write or schema keyword, or it is refused when prepared; no `exec`/dump method is offered. It is applied in the Worker entry, so the public API, sign-in routes, dashboard, existence checks, deletion-ledger reads and the cron path all go through it. Tests (`tests/read-only.test.ts`) cover refused statements, the account routes' content reads and every public route through the Worker entry.
- Live: after about 60 staging requests and the full journey, production `roundwise-db` shows rows written 45,549 (unchanged), `deletion_ledger` 0, derived tables unchanged, the production users DB has 0 new writes.
- Staging has its own users DB, ledger key, limiter namespaces (2001-2005); production Worker/secrets/deployment unchanged (checked after).
- Residual risk: the guard is application code, not a database permission (D1 has none). Removing `CONTENT_READONLY` from the toml would remove it; `-c wrangler.staging.toml` plus this note are the safeguards.

## Journey checks (`node scripts/staging-check.mjs <worker> <origin> <tokens.json>`), 38 of 38 passed against the real staging Worker
Seeded session sign-in, private/no-store headers, unknown token cleared, isolation between two people (own marks only), Done, Revisit, duplicate op, stale-device 409, clear, unknown question 404, company track/untrack, cross-origin / missing-Origin / non-JSON / no-session writes refused, a user id in a body refused, self-service deletion off (403), sign-in start (state, nonce, S256 PKCE, exact callback, cookie HttpOnly/Secure/Lax), callback with no cookie / wrong state / no state / forged code / replayed state all rejected with no session, an expired session treated as signed out, logout revokes server-side (old cookie 401), cross-origin logout refused, dashboards. Cross-device sync is the same server state read by any cookie; it is shown by the second-person and re-read checks, and needs a real two-browser check with Google.

## Actual Cloudflare CPU (`wrangler tail`, staging Worker, Free-plan limit is 10 ms)
| Request | CPU ms |
|---|---|
| `/v1/me`, logout, sign-in start, callbacks | 0-5 (first request on a cold isolate 10) |
| progress write | 2-3 (cold 8) |
| progress list (2,181 marks, 122 KB) | 4-5 |
| company list / prep / graph (staging, cold-ish) | 3-6 |
| **dashboard**, 100 marks (293 companies touched, 50 KB) | median 8 (5-9) |
| dashboard, 300 marks | median 7 (6-8; one 20) |
| dashboard, 1,000 marks | median 10 (7-11) |
| dashboard, 2,181 marks + 8 tracked | median 14 (10-31 across 11 runs) |
| dashboard, 3,000 marks (over the 2,500 cap, `partial`) | median 17 (15-18) |

All 60 events ended `ok` (no exceeded-CPU outcome, no exception) even above 10 ms, so Cloudflare did not stop any of them, but 10 ms is the documented Free limit and I cannot tell how strictly it is enforced. Local estimates (4.3 ms) were about 2-3x low. Cost grows with the number of companies a person's marks touch (the response lists each) and marks; the 3-mark account is about 5 ms. **This is the one concrete launch risk.** Options, your call: accept (typical people have far fewer marks than these seeds; nothing was stopped), or ship a lighter dashboard before enabling sign-in (e.g. cap the breakdown lower than 2,500, which the code already supports with `partial`, or trim the per-company payload). Not changed now.

## Free-tier usage (account-wide, 12:15Z)
D1 reads 1,624,180 (32.5% of 5M), writes 52,444 (52.4% of 100k): staging seeding wrote about 6.9k to the staging DB (2,207 + 4,432 + small), staging requests read about 130k from the staging DB and about 120k from production content. All resets 00:00 UTC. Netlify function usage: not visible without a Netlify login; the staging branch has not deployed.

## Remaining manual steps (yours)
1. **Netlify**: Site configuration, Build and deploy, Branches: enable branch deploys for `staging` (it returns 404 until then). Then Environment variables, scope "Deploy: branch deploys" (or only branch `staging`), Functions runtime: `AUTH_ENABLED=true`, `API_BASE_URL=https://interviewsyntax-backend-staging.nupurmunda66.workers.dev`, and `API_KEY` set to an empty/dummy value for that scope (so the production key is not sent to staging). Do not change the "Production" scope. Confirm the production deploy is unchanged afterwards.
2. **Google Cloud** (https://console.cloud.google.com): create the project and consent screen (External, Testing, scopes `openid` `email` `profile`, your Google account as test user); create an OAuth client, Web application, **no JavaScript origins**, one redirect URI `https://staging--interviewsyntax.netlify.app/auth/callback`. Keep the secret out of chat and files.
3. Put the credentials on the staging Worker (type them at the prompt; do not paste into chat):
   `cd C:\Project\roundwise-backend`
   `npx wrangler secret put GOOGLE_CLIENT_ID -c wrangler.staging.toml`
   `npx wrangler secret put GOOGLE_CLIENT_SECRET -c wrangler.staging.toml`
4. Sign in on the staging site with a real account; run `REAL-GOOGLE-CHECKLIST.md` sections 3 to 5 (including `auth_time`). Note: in Testing, Google expires test-user consent after 7 days.
5. When done testing, delete the seeded fake users (`DELETE FROM users WHERE google_sub LIKE 'seed-sub-%'` on the staging DB, cascades to sessions and marks).

## Domain and Google OAuth
- **netlify.app**: Google verifies the registrable ("top private") domain behind the home page, privacy page and redirect URI; you cannot prove ownership of `netlify.app` (my inference from Google's published rules; its pages do not name Netlify). So it works for **Testing** (up to 100 test users, no verification) but real public use needs "In production", which brings brand verification of the domain. A custom domain you own solves this. Sources: [Google brand verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification), [policy compliance](https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance).
- **Recommendation**: `interviewsyntax.com`, registered at Cloudflare Registrar (at-cost; about $10.5 a year for .com per third-party sources, check cloudflare.com/domains). Same name as the brand, trusted by users and Google, easy to verify in Search Console, DNS at Cloudflare. Runner-up `interviewsyntax.dev` (about $12-15, unverified). A public registry (RDAP) lookup for `.com .dev .app .io .in .ai .co .org .net` returned "not found" for all, which suggests they are unregistered, but only the registrar's search is authoritative. Nothing was bought and no DNS was changed.
- **What changes when you move**: add the domain in Netlify and point DNS at it (CNAME to the Netlify site); `PUBLIC_ORIGIN` becomes `https://<domain>`; new Google redirect URI `https://<domain>/auth/callback`; sessions are per host (`__Host-` cookies), so there are none to migrate before launch. Do this **before** production sign-in so nobody signs in on `netlify.app` first.

## Privacy contact (pending, yours)
`privacy.html` still contains the marked `[PLACEHOLDER ...]` (`data-contact-placeholder`) and a test checks it. Nothing was invented. When you choose a dedicated support address (ideally on the new domain), give it to me: it replaces that one element, the placeholder test is updated, and it ships with the next frontend release.

## Outstanding decisions
1. Dashboard CPU: accept or lighten before launch (above).
2. Custom domain: approve buying `interviewsyntax.com` (or choose another).
3. Support email address.
4. Whether `1147dd9` (cold-start tweak) ships with the production Worker redeploy that will also carry `read-only.ts` (inert on production: no `CONTENT_READONLY` there).

## Launching production authentication later (exact order)
1. Staging passes with real Google, including `auth_time`; decisions above made; privacy contact set; frontend release with that contact deployed (normal `main` push).
2. Domain live in Netlify (if chosen); production Google client created with redirect URI `https://<production host>/auth/callback`.
3. Worker secrets (typed at prompts): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `LEDGER_KEY_V1` (new random, keep an offline copy); variables `PUBLIC_ORIGIN`, `LEDGER_KEY_CURRENT=1`. Do not set `SELF_SERVICE_DELETE`.
4. Redeploy the production Worker (`npx wrangler deploy --keep-vars`) with `AUTH_ENABLED` still unset; verify public answers (`compare-public.mjs`).
5. Set `AUTH_ENABLED=true` on the Worker and in Netlify (Production scope); `node scripts/verify-preview.mjs https://<host> --start-sign-in` in the frontend; sign in yourself; watch `wrangler tail` for `auth_ok`.
6. Rollback: unset both flags. Production Google consent screen to "In production" once the domain is verified.
