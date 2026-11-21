# interviewsyntax-backend

Read-only REST API over the interview knowledge base. Hono + TypeScript. Runs locally on `node:sqlite` and deploys to Cloudflare Workers + D1 by swapping only the storage adapter.

How the whole system works (data flow, caching, error handling, load control, monitoring): see [ARCHITECTURE.md](https://github.com/NupurMunda/interviewsyntax-frontend/blob/main/ARCHITECTURE.md) in the frontend repo.

## Run

```
npm install
npm run dev        # watch mode
npm start          # http://127.0.0.1:8787/v1
npm test
```

| Env | Default | |
|---|---|---|
| `KB_DB_PATH` | `C:\Project\kb\data\kb.db` | SQLite file, opened read-only |
| `ALLOWED_ORIGIN` | `http://localhost:5173` | the only CORS origin |

Tests run against `fixtures/sample.db` (fake rows, same schema).

## Endpoints

All `GET`, under `/v1`. Success is `{data, meta}`, errors are `{error:{code,message}}`. Unknown query params return 400. Lists take `page` (default 1) and `limit` (default 20, capped at 50).

| Path | |
|---|---|
| `/health` | liveness |
| `/companies?q=` | companies with counts per category (`dsa`, `hld`, `ai`, `behavioral`) |
| `/companies/:slug` | profile, category counts, values, sources |
| `/companies/:slug/dsa?time_window=&difficulty=&topic=` | sorted by frequency, desc |
| `/companies/:slug/hld` | questions with our collected `links` and `summary` (plus the older approved `solutions`) |
| `/companies/:slug/ai` | AI questions; each item has `has_answer` (true when a written answer exists) |
| `/companies/:slug/behavioral` | values and topics |
| `/resources/:id` | one resource; the only route that returns `content_md`, and carries its written interview `answer` (or `null`) |
| `/prep/:kind` | `ai`: the questions that have a written answer, newest first, each with its `written` date. `system-design`: every question with its collected solution `links` (label and https url). Both include `meta.questions` (all questions) and per-topic `answered` / `total`. Both also include `meta.companies` (companies with at least one listed question, with counts) for the company filter. Optional `topic`, `company` (a company slug, can be combined with `topic`), `page`, `limit` |
| `/sources` | credits and licenses |

`time_window` is `30d`, `3m`, `6m` (default), `6m+` or `all`. Send `6m+` URL-encoded as `6m%2B`. If the window (after filters) has fewer than 5 rows, the response falls back to `all` and sets `meta.fallback: true` and `meta.time_window: "all"`.

## Rules applied in every query

- `sources.display_mode = 'hidden'` rows never appear, including in counts.
- `link` sources return title, url, topics, difficulty and company links, with `content_md` null. `full` sources return `content_md` from `/resources/:id` only.
- Categories: `leetcode` is `dsa`; `hld` and `system-design` are `hld`; `ai`; `behavioral` comes from values and topics. `readme` rows are never listed.
- A company appears if it has a visible resource or a visible profile.
- Only approved `question_solutions` are returned.

## Interview prep content

Three tables hold the prep content, all built in the `kb` project from files under `kb/data/curated` and loaded to D1 with the rest:

- `question_answers`: the written interview answers for AI questions (`answers/*.json`), matched to a question by exact category and title, so rebuilds keep them attached. Served by `/resources/:id` (`answer`) and `/prep/ai`.
- `question_links` and `question_info`: for each system design question, the solution links we collected, a short description and its key concepts (`hld_links.txt`). Served by `/prep/system-design` and `/companies/:slug/hld`.

Adding more answers later is a data-only change: rebuild the knowledge base, export, and load just those tables. No code deploy is needed, and the API's CDN cache means a new answer can take up to a day to show unless the cache is cleared.

## Deploy to Cloudflare

1. `npx wrangler d1 create roundwise`, then put the id in `wrangler.toml`.
2. `npm run export:d1` writes `dist/d1-import.sql` (hidden sources skipped, `content_md` only for `full` sources, plus a `company_stats` table so requests never count).
3. `npx wrangler d1 execute roundwise --remote --file dist/d1-import.sql`
4. Set `ALLOWED_ORIGIN` in `wrangler.toml`, then `npm run deploy`.

Rate limiting: the public API is 60 requests/min per IP: in memory locally, the Workers rate-limit binding (`RATE_LIMITER`) in production. Signed-in routes have their own limits (per address and per person) and the dashboard a daily read budget; see `docs/OPERATIONS.md`. `npm run test:budget-failure` checks, on the real local Worker and D1, that a missing budget table only takes the dashboard down.

## Traffic dashboard

The founder-only **people report** (registrations, DAU/WAU/MAU, retention, cohorts, sign-in funnel; aggregates only) is at `/admin/users`, behind the same password. How it is measured, kept and priced: `docs/ANALYTICS.md`. `npm run analytics:sample` previews it with invented people.

Every request and every usage event is also written to Cloudflare Analytics Engine (dataset `interviewsyntax_traffic`, kept 90 days; the layout is documented in `src/traffic.ts`). Nothing identifying is stored. A failed write never affects a response.

The dashboard (`src/dashboard.ts`) shows success and failure rate, the most used APIs with their failure rate, requests per day, median and slowest-5% response time, the most clicked companies, round types, pages, unique visitors and failures the browser saw.

- **Live**: `https://interviewsyntax-backend.nupurmunda66.workers.dev/admin` (add `?days=30`, 1 to 90). It asks for a password (any user name), sends `no-store`, `noindex` and a strict content security policy, is rate limited, caches the result for 60 seconds so refreshing does not spend analytics queries, and does not exist at all until `ADMIN_PASSWORD` is set.
- **Local copy**: `npm run dashboard` writes `dist/dashboard.html`; `npm run dashboard -- --sample` previews the layout with fake numbers and needs no token.

Setup, once:
1. Create an API token at Cloudflare → My Profile → API Tokens → Create Token → Custom, with permission **Account · Account Analytics · Read** and nothing else.
2. Set both as secrets in the Cloudflare dashboard: Workers & Pages → `interviewsyntax-backend` → Settings → Variables and Secrets → Add, type **Secret**: `CF_ANALYTICS_TOKEN` (the token) and `ADMIN_PASSWORD` (a long random password you make up and keep in a password manager). Do not use `npx wrangler secret put` from a non-interactive shell: it saved empty values here. Never paste either value into chat or a file; if one is exposed, roll the token or set a new password.
3. Deploy (the Worker builds its app once per instance, so secret changes need a new deploy). Check that `/admin` answers 401 without the password; a 404 means `ADMIN_PASSWORD` is empty or missing, so enter it again. For `npm run dashboard` put `CLOUDFLARE_API_TOKEN=...` in `.env.dashboard` (git-ignored).

Reading it: route counts include only calls that reached the server. The CDN answers most repeat requests, so these numbers are the load the backend really carried. Company clicks are reported by the browser, so cached page views are included.

## Sign-in and progress (local only, off by default)

Built and tested locally, switched on only by `AUTH_ENABLED=true`; nothing is deployed. Start at [docs/AUTH-ARCHITECTURE.md](docs/AUTH-ARCHITECTURE.md). Commands: `npm test`, `npm run test:d1-local`, `npm run test:worker-d1` (real Worker on local D1), `npm run test:load` (local load test, [results](docs/LOAD-TEST-RESULTS.md)), `npm run release:check` (release-readiness gate; says NOT READY until the owner items in [docs/REAL-GOOGLE-CHECKLIST.md](docs/REAL-GOOGLE-CHECKLIST.md) and [docs/LAUNCH-CHECKLIST.md](docs/LAUNCH-CHECKLIST.md) are done). Running it: [docs/OPERATIONS.md](docs/OPERATIONS.md). The browser tests against this Worker live in the frontend repository (`npm run test:e2e:real`) and start it through `scripts/e2e-real-backend.mjs`.

## Layout

`src/app.ts` routes · `src/store/queries.ts` the SQL, shared by both adapters · `src/store/sqlite.ts` and `src/store/d1.ts` thin adapters · `src/rate-limit.ts` · `src/server.ts` and `src/worker.ts` entries. The local adapter builds `company_stats` as a temp table, so the database file is never written.

## Traffic and usage

- **Request log**: every request writes one JSON line, `{"event":"request","method":"GET","route":"/v1/companies/:slug/dsa","status":200,"ms":12}`. It holds the route pattern, status and time only; no IPs, keys or query values. Observability is on in `wrangler.toml`, so view it in the Cloudflare dashboard under **Workers & Pages → interviewsyntax-backend → Logs**, or live with `npx wrangler tail interviewsyntax-backend --format pretty`.
- **Request, error and CPU graphs**: the same page, under **Metrics**. A rise in 503s means D1 is failing (for example the daily free limit).
- **D1 cost**: `npm run usage` lists the ten queries that read the most rows today. The free plan allows 5,000,000 rows read and 100,000 rows written per day, so check this after any query change.
- **Per-visitor limits**: the Netlify proxy forwards each visitor's IP as `x-client-ip`, so the 60 requests/minute limit is per visitor, not per proxy.

### Usage events

`GET /v1/ping?kind=view|query|error&page=&company=&category=&status=` writes one line, `{"event":"track","kind":"query","company":"google","category":"dsa","visitor":"a1b2c3d4e5f6"}`. The visitor is the first 12 hex characters of SHA-256(address + UTC date + secret), so it counts distinct visitors per day, changes daily and cannot be reversed. The address itself is never logged. Params are validated strictly (fixed lists, slug pattern), the response is `no-store`, and the route needs the API key like the others.

In the Cloudflare logs query builder: count by `kind` and `company` (most-queried companies), count by `category` (round types), unique `visitor` per day (visitors), count by `status` where `kind=error` (failure types).
