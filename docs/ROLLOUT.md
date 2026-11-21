# Production rollout: Free-tier optimizations

Status: **prepared and rehearsed locally; nothing has been run against production.** Each of the three parts below needs the owner's separate go. Sign-in stays off (`AUTH_ENABLED` unset) throughout. No paid plan, no new paid service.

What changes, and what it risks:

| Part | What | If it goes wrong |
|---|---|---|
| A. Content migrations 0002 to 0005 on `roundwise-db` | Adds four derived tables and one index. Changes no existing row. | The Worker ignores a missing or empty table and uses the original queries; the down scripts remove everything. |
| B. Worker deploy | New code: in-memory catalog, precomputed-table queries, dashboard fast path, one analytics point per ping. | `wrangler rollback` to the previous version. |
| C. Frontend push | Longer CDN lifetime for content, test-gated Netlify build. | A failing test blocks the deploy (the live site stays as it is); or publish the previous deploy in Netlify. |

The order is A, then B, then C. The code is safe with or without the tables, so a pause between parts is fine.

## 0. Checks before starting (read-only)

1. Local gate green: `npm run release:check` in the backend (every suite in both projects) and `node --test` in the frontend. Last full run: see the end of this file.
2. `npm run usage:account` (D1 rows read and written today, whole account). Proceed only if today's writes are under 20,000 (the sequence writes about 45,500 of the 100,000 a day; a normal day writes about 100).
3. The Cloudflare dashboard: Workers & Pages > interviewsyntax-backend > Metrics shows no errors in the last hour.

Safe window: any time works because the sequence uses 45% of the daily write allowance and the site writes almost nothing. The cleanest is just after 00:00 UTC (05:30 IST), when the allowance has just reset. Do not run it on a day that already carries other bulk loads (an answers delta, a content reload).

## 1. Backup and proof it can be restored

```
cd C:\Project\roundwise-backend
npx wrangler d1 export roundwise-db --remote --output C:\Project\backups\roundwise-db-<UTC stamp>.sql
certutil -hashfile C:\Project\backups\roundwise-db-<UTC stamp>.sql SHA256        (record it in a new launch record)
npx wrangler d1 time-travel info roundwise-db                                     (record the bookmark)
npm run rehearse -- C:\Project\backups\roundwise-db-<UTC stamp>.sql               (must end: All rehearsal checks passed.)
node scripts/compare-public.mjs record https://interviewsyntax.netlify.app C:\Project\backups\public-before-<UTC stamp>.json
```

`npm run rehearse` loads the fresh export into a throwaway local database and runs 0001 to 0005 on it, checking that existing content is unchanged, that every migrated table equals the one the original definitions build, that repeating a migration and rolling back both work, and the rows each step writes. The recording is about 90 public API answers (about 2.5 minutes, paced under the Worker's rate limit); it is compared after Part B.

## 2. Part A: content migrations (one at a time)

Each file is safe to run again (it drops what it creates first). Run them in order and check after each.

```
npx wrangler d1 execute roundwise-db --remote --file migrations/content/0002_company_counts.sql
npx wrangler d1 execute roundwise-db --remote --command "SELECT COUNT(*) AS n FROM company_dsa_counts"
npm run usage:account
```
Expected row counts are the ones `npm run rehearse` printed for this export (on the 2026-11-21 export: 0002 has 3,411 rows, 0003 4,075, 0004 815, 0005 3). Cost on that export: 0002 about 40,600 rows written (3,411 rows plus 37,162 index entries), 0003 4,075, 0004 815, 0005 3: **45,466 in total**. Reads are not measurable locally; they are well under 1M (0002 scans the 37,162 company links with two lookups each; the others are smaller), against 5M a day with a normal day near 0.1M to 0.6M.

```
npx wrangler d1 execute roundwise-db --remote --file migrations/content/0003_resource_companies.sql
npx wrangler d1 execute roundwise-db --remote --file migrations/content/0004_company_prep_questions.sql
npx wrangler d1 execute roundwise-db --remote --file migrations/content/0005_content_blobs.sql
npx wrangler d1 execute roundwise-db --remote --file scripts/sql/check_0005_fresh.sql        (stale_blobs must be 0)
```
Then confirm the existing content row counts equal the ones in `LAUNCH-RECORD.md` (companies 460, company_resources 37,162, and so on), and load the site's home page, a company page and `/prep/ai`.

A statement that fails reports an error and changes nothing from that statement (each table is filled by one INSERT); run the file again. A table left empty or absent is ignored by the Worker.

## 3. Part B: Worker deploy

```
cd C:\Project\roundwise-backend
npx tsc --noEmit && npm test
npx wrangler deploy --keep-vars
```
Record the new version id and the previous one (`7779d134-7a14-448b-b944-72020f03ce29`). Then:

```
node scripts/compare-public.mjs compare https://interviewsyntax.netlify.app C:\Project\backups\public-before-<UTC stamp>.json    (all identical)
npm run usage:account
```
Check the dashboard Metrics again (errors 0, CPU time low). `AUTH_ENABLED` must still be unset: `npx wrangler secret list` and the dashboard's Variables page show no `AUTH_ENABLED`, `GOOGLE_*` or `PUBLIC_ORIGIN`.

## 4. Part C: frontend push

```
cd C:\Project\roundwise-frontend
git push origin main
```
Netlify installs the five packages, runs `node --test` (127 tests) and publishes only if they pass. Then `node scripts\verify-preview.mjs https://interviewsyntax.netlify.app` (it reads `Cache-Status` to confirm content is held by the CDN for an hour and private routes are never held).

## 5. After 24 hours

`npm run usage:account`: expect reads well under the pre-change days (11-19 was 575k) for similar traffic.

## Rollback (newest first; each step is independent)

| Part | Command | Notes |
|---|---|---|
| C. Frontend | Netlify > Deploys > the previous deploy > Publish deploy (or `git revert` and push) | Previous main was `06284e9`. |
| B. Worker | `npx wrangler rollback 7779d134-7a14-448b-b944-72020f03ce29` | Keeps variables and secrets. |
| A. Migrations | `npx wrangler d1 execute roundwise-db --remote --file migrations/down/content/0005_content_blobs.sql`, then 0004, 0003, 0002 | Destroys only the derived tables and the ordering index. Safe at any time; the Worker uses the original queries. Re-applying is safe. |
| Last resort | `npx wrangler d1 time-travel restore roundwise-db --bookmark=<bookmark from step 1>` | Restores the whole database to that moment (Free plan keeps 7 days). Or import the backup `.sql` into a NEW database. |

## Rules that follow from this change

- **After any content change, refresh the snapshot.** A full reload (`npm run export:d1`, then `wrangler d1 execute ... --file dist/d1-import.sql`) rebuilds every derived table, including `content_blobs`, in the same file (proved by `npm run test:content-migration`). The answers workflow loads only a delta into `question_answers`; after it, run `migrations/content/0005_content_blobs.sql` again and then `scripts/sql/check_0005_fresh.sql` (must print 0). The Worker picks up new rows within 10 minutes. If `content_blobs` is ever stale, the public prep filters show old answer counts until it is refreshed; nothing else breaks.
- **Dashboard breakdown cap.** An account with more than 2,500 marks gets its per-company counts from its 2,500 most recent marks (totals still count every mark) and the response carries `"partial": true`. This keeps the Worker under 10 ms of CPU however many questions the site has.

## Before sign-in is enabled (separate approval)

Confirm Worker CPU on Cloudflare itself, which no local measurement can do: with a seeded test account (about 2,500 marks) on a staging copy or the real Worker with sign-in on for that account only, open the dashboard while running `npx wrangler tail interviewsyntax-backend --format json` and read `cpuTime`. The local estimate is about 4 ms for that account; the limit is 10 ms.

## Last full local run (2026-11-21, nothing remote touched)

Backend `ec3968a` in a clean clone (fresh `npm ci`): `tsc` clean; 269 vitest tests; `test:d1-local`, `test:content-migration`, `test:worker-d1`, `test:budget-failure` and `test:load` pass; `npm run rehearse` on the 2026-11-21 production export passes. Frontend `e50ab9e`: 127 `node --test`, 114 Playwright browser tests, 10 real-Worker journeys pass. `scripts/compare-public.mjs` recorded and compared against the live site twice back to back: 92 answers, all identical (so a difference after Part B means a real change).
