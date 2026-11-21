# CI/CD: how the backend Worker is deployed

Status: PROPOSED. Nothing here is connected yet. Cloudflare is not linked to GitHub until the owner approves.

## Netlify build gate: verified locally (2026-11-21)

In a clean clone of the frontend at `e50ab9e`: `npm install` adds 5 packages and `node --test` runs 127 tests, passing with the dev dependencies and with `npm ci --omit=dev` (the tests need none). With one deliberately failing test the command exits 1, so Netlify marks the build failed and keeps the previous deploy live; with all passing it exits 0. `node --test` does not pick up the Playwright specs (`tests-e2e/*.spec.mjs`). The live site returns 404 for `package.json`, `netlify.toml`, `tests/` and `node_modules/`, so installing and testing during the build exposes nothing. `publish`, `functions` and the redirects are unchanged.

## Branches
- `main`: development and testing. Pushing to `main` deploys nothing. GitHub Actions runs the checks.
- `production`: the only branch Cloudflare deploys. Merging approved changes from `main` into `production` is the deployment approval.
- Promote: `git checkout production && git merge --ff-only main && git push origin production` (or a pull request from `main` into `production`).
- Recommended on GitHub: protect `production` (no force-push, no deletion; pull request with one approval if the plan allows).

## Cloudflare Workers Builds settings
| Setting | Value |
|---|---|
| Repository | `NupurMunda/interviewsyntax-backend` (GitHub app limited to this one repository) |
| Worker | `interviewsyntax-backend` (must equal `name` in `wrangler.toml`) |
| Production branch | `production` |
| Root directory | `/` |
| Build command | `npm ci && npx tsc --noEmit && npm test` |
| Deploy command | `npx wrangler deploy --keep-vars` |
| Branch control | Non-production branch builds: OFF (previews share the production databases) |
| Pull request / preview builds | none |
| Build watch paths | include `*`; exclude `docs/*`, `*.md`, `.github/*`, `tests/*`, `fixtures/*`, `ops/*` |

Why `--keep-vars`: variables set in the dashboard (a future `AUTH_ENABLED`, `PUBLIC_ORIGIN`) are not in `wrangler.toml`, and a deploy without it would delete them. Secrets are not touched by a deploy.

## Node version
`.node-version` contains `22` (the code needs Node 22.5 or newer; local is 22.17.1). Workers Builds reads it. As a fallback, set the build variable `NODE_VERSION=22`.

## Environment variables
- Required build variables: none beyond `NODE_VERSION` (only if the file is not honoured).
- Do NOT put secrets in the build settings. Runtime secrets (`ADMIN_PASSWORD`, `API_KEY`, `CF_ANALYTICS_TOKEN`) already live on the Worker and are kept.
- Runtime vars `ALLOWED_ORIGIN` and `CF_ACCOUNT_ID` come from `wrangler.toml`.
- `AUTH_ENABLED` must stay unset. Do not add it to `wrangler.toml` or the build settings.

## GitHub permissions
- Cloudflare GitHub app: installed on the backend repository only, with read access to code, metadata and webhooks; it writes commit statuses and check runs.
- The workflow `.github/workflows/test.yml` has `permissions: contents: read`, no secrets and no deploy step. It runs on pull requests and on pushes to `main`: typecheck, `npm test`, `test:d1-local`, `test:content-migration`, `test:worker-d1`, `test:budget-failure`.
- Workers Builds creates an API token owned by the owner; review it under My Profile > API Tokens after connecting.

## What CI never does
- Run database migrations (manual, owner-approved; keep schema changes backward compatible, because a rollback does not undo them).
- Set or change secrets, or enable sign-in.
- Deploy from `main` or from pull requests.

## One deployer
After connecting, do not run `wrangler deploy` by hand. The deployment history shows the source of each deployment (`wrangler` for manual, a git build for CI), so a stray manual deploy is visible. The free plan runs one build at a time; close pushes queue.

## Rollback
1. Fast: Workers > `interviewsyntax-backend` > Deployments > pick the previous version > Rollback (or `wrangler rollback <version-id>`).
2. Then fix git so the next promotion does not redeploy the bad code: `git revert <bad commit>` on `main`, test, promote to `production`.
3. The database is not rolled back. The pre-launch version is `86ed4c06-b071-4adc-a80b-ad0c3c043444` and the current one is `7779d134-7a14-448b-b944-72020f03ce29` (see `backups/LAUNCH-RECORD.md`).
4. If a build fails, the live Worker keeps its current version; fix on `main` and promote again.

## First-connection checks
- Connecting should not deploy by itself; confirm the deployment list is unchanged after connecting.
- First promotion: merge `main` into `production` with no code change and confirm one new deployment, the same bindings, and the same public responses (`scripts/verify-live.cjs`-style checks).
