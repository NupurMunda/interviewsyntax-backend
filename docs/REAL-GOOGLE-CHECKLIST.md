# Real Google verification (owner-run)

Everything automated so far uses a local stand-in for Google. This list is the part that **only real Google can prove**. It has to be done by the owner (it needs a Google account, the Google Cloud Console and Cloudflare/Netlify access) and nothing here has been done yet. Tick a box only when you have seen the result yourself; `scripts/release-check.mjs` refuses to say "ready" while any box in this file is empty.

Console wording changes over time; where a step names a menu, look for the equivalent. Never paste a client secret into a chat, a file or a commit.

## 0. Where to test
- [ ] Decide the test location. Google needs the **exact** return address registered (no wildcards), and a Netlify deploy-preview address changes with every deploy. Use a **branch deploy** (stable address such as `https://<branch>--<site>.netlify.app`) or a custom domain. Use a **separate OAuth client for testing**, so the production client and its secret are never touched while testing.
- [ ] The test location is bound to **scratch** databases (`interviewsyntax-users-test` and a content copy), never production ones. Migrations were applied there first (`migrations/users/0001_users.sql`, `migrations/content/0001_deletion_ledger.sql`).

## 1. Google Cloud Console (test client)
- [ ] A project exists; the OAuth consent screen is configured with an app name, **your own** support email and developer contact email.
- [ ] Scopes are exactly `openid`, `email`, `profile` (nothing sensitive; the Worker requests no others).
- [ ] While the app is in "Testing", your Google account(s) are listed as test users.
- [ ] An OAuth client of type "Web application" exists with **one** authorised redirect URI: `https://<test host>/auth/callback` (scheme, host, path exactly; no trailing slash). No JavaScript origins are needed (the sign-in is a server flow).
- [ ] Write down what Google says about the `netlify.app` domain: consent-screen branding and "In production" publishing need an authorised domain you can verify, and a shared `*.netlify.app` host generally cannot be verified. Record the actual behaviour in the table at the end. (Likely consequence: a custom domain is needed before the app can leave "Testing".)

## 2. Secrets and settings on the test location
- [ ] `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `LEDGER_KEY_V1` (long random), `LEDGER_KEY_CURRENT=1` are set on the **test Worker** with `wrangler secret put` typed interactively (an empty secret has happened here before).
- [ ] `PUBLIC_ORIGIN` equals the test site's origin exactly (`https://<test host>`).
- [ ] `AUTH_ENABLED=true` on the test Worker and in the Netlify environment **for that branch/context only**. `SELF_SERVICE_DELETE` is **not** set anywhere.
- [ ] `node scripts/verify-preview.mjs https://<test host> --start-sign-in` (in `roundwise-frontend`) ends with "All checks passed" and "Sign-in feature on this site: ON". (It makes only GET requests; `--start-sign-in` stores one sign-in attempt that expires in 10 minutes.) Keep the output.

## 3. The real sign-in, by hand (desktop and phone)
- [ ] "Sign in with Google" opens Google's account chooser; the consent screen shows the right app name; after consent you land on the page you started from, signed in as the right person.
- [ ] In the browser's developer tools, cookie `__Host-sid` is **HttpOnly**, **Secure**, SameSite=Lax, Path=/, no Domain; no token or email appears in the page URL after the redirect.
- [ ] Mark a question Done and another Revisit, reload: both persist. Open the site in a second browser, sign in: same state. Change one in each: the older one is told "Changed on another device".
- [ ] Track a company; the dashboard shows it with correct counts.
- [ ] Sign out: the button returns, personal state is gone from the page, public pages still work. Sign in again: everything is back.
- [ ] Press "Cancel" at Google, and also close the Google tab and come back: you see "Sign-in did not complete" and are signed out, with no error page.
- [ ] A **second** Google account signs in as a separate person and sees none of the first one's marks. A person who revokes the app in their Google account settings can sign in again.

## 4. `auth_time` (the gate for self-service deletion)
Self-service deletion needs proof that the person signed in **just now**. The Worker asks Google for that (`prompt=login`, `max_age`, `auth_time` as an essential claim) and refuses to proceed if the ID token has no fresh `auth_time`. Whether real Google returns it for this client is the unknown. The test works while deletion stays off, because the reauth endpoint does not depend on that flag:

1. Sign in on the test site. Start `wrangler tail` for the test Worker.
2. In the browser console on the test site run:
   `fetch('/auth/reauth', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({next:'/dashboard'})}).then(r => r.json()).then(j => { location = j.redirect; })`
3. Google must ask you to sign in **again** (password, passkey or equivalent), not just pick an account. Complete it.

- [ ] Google asked for a fresh sign-in (not an account chooser) before returning.
- [ ] The tail shows `{"event":"auth_ok","intent":"reauth",...}` (success). If it shows `auth_failed` with reason `reauth_no_auth_time`, `reauth_stale` or `reauth_wrong_account`, **stop: self-service deletion must stay off.** Record the reason.
- [ ] Repeat after waiting longer than `REAUTH_MAX_AGE_MINUTES` (default 10) without re-signing in; a deletion attempt would be refused (`reauth_stale` / no fresh sign-in), i.e. the time window is enforced.
- [ ] Only if all of the above succeeded: the owner may decide to set `SELF_SERVICE_DELETE=true` **on the test location**, delete a throwaway account end to end, and run `ops/deletion-status.sql` until it is empty. Setting it in production is a separate decision after this section is complete.

## 5. Things the code checks about Google's token, seen working
- [ ] A real sign-in succeeds, so the signature, `iss`, `aud`, `exp` and nonce checks pass against Google's real keys (the local tests use a stand-in key).
- [ ] The account menu shows the name and email of the signed-in Google account. (An email Google marks unverified is not stored or shown, but sign-in still works; the person is identified by Google's stable id, not the email. Only testable with such an account, otherwise write "not testable".)

## 6. Before production (owner decisions)
- [ ] The privacy page contact: replace the marked placeholder with a real address **you** choose (the build will not be called ready while the placeholder remains). Nobody else may invent it.
- [ ] A custom domain, or a recorded decision to stay on `netlify.app` and the consent-screen consequences found in section 1.
- [ ] The production OAuth client is created separately (production redirect URI only); its secret is set directly in Cloudflare.
- [ ] The rest of `docs/LAUNCH-CHECKLIST.md`.

## Results (fill in)
| Item | Date | Who | Result / what Google actually did |
|---|---|---|---|
| Test location and branch address | | | |
| `netlify.app` domain behaviour | | | |
| `auth_time` returned and fresh | | | |
| Consent screen status achievable | | | |
