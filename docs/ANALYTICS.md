# Product analytics

What the site records about its use, how the numbers are defined, who can see them, how long they are kept, and what they cost.
The rule behind all of it: **counts and percentages only**. No analytics record holds a name, email, OAuth token, IP address,
question content or any one person's progress, and no screen or endpoint shows an individual.

## Where the numbers come from

| Source | What it holds | Kept | Who/what writes it |
|---|---|---|---|
| **Cloudflare Analytics Engine** (`interviewsyntax_traffic`, binding `TRAFFIC`) | Anonymous events: requests (route, status, time), usage pings (page, company, round type), a **daily-rotating visitor hash**, sign-in funnel steps, automated pings set aside | 90 days (Cloudflare's retention for this dataset) | The Worker, one data point per event; a failed write never affects a response |
| **Users database, `user_activity`** | One row per registered person per UTC day on which they were active: `day`, opaque internal `user_id`, four counters | **13 months**, then folded into `activity_daily` and deleted | The Worker, on sign-in, on the first signed-in request of a day, and on a mark, a tracked company or a dashboard open |
| **Users database, `activity_daily`** | Anonymous daily totals: registrations, active people, marks, tracked companies, dashboard opens. **No ids.** | Kept (it is aggregate) | Registrations are counted when an account is created; the other columns when old `user_activity` days are folded in |
| **Users database, `users`** | `created_at` per account (already needed to run the site) | Until the account is deleted | Sign-up |

`user_activity` columns: `marks_done`, `marks_revisit` (times a question was set to Done or Revisit), `companies_tracked` (times a
company was tracked), `dashboard_opens`. They count **how many**, never **which** question or company.

Not collected anywhere in analytics: names, emails, tokens, IP addresses, user agents (the proxy passes the browser's user agent
to one decision, "is this a crawler?", which is then discarded), question or company identities per person, session ids.

## Who can see it

Only someone holding `ADMIN_PASSWORD`:

- `GET /admin/users` - the people report (HTML). `?days=7|30|90` (1-90) sets the window for the anonymous panels.
- `GET /admin/users.json` - the same numbers as JSON.
- `GET /admin` - the existing traffic report.

All three are on the Worker, **outside** `/v1`, so they are not reachable through the Netlify proxy or the CDN (the proxy allows
a short list of public GET paths only). They answer 404 when `ADMIN_PASSWORD` is not set (and `/admin/users*` also when sign-in
is off or `USERS_DB` is not bound), 401 without the password, are rate limited per address, send `Cache-Control: no-store`,
`X-Robots-Tag: noindex` and a locked-down Content-Security-Policy, and are never cached by the Worker for more than 5 minutes.
The report contains no row per person. Small cohorts (a handful of people) are shown as they are, so treat the page as
confidential.

Local preview with invented people and no token: `npm run analytics:sample` writes `dist/analytics-sample.html`.

## Definitions

All days are **UTC**. "Today" is still in progress, so "yesterday" is the latest complete day. "Last N days" includes today.

| Metric | Definition |
|---|---|
| Registered account | A person who completed Google sign-in at least once. "Ever" = registrations counted at creation (survives deletion). "Exist now" = accounts in `users` that are not being deleted. |
| New registrations | Accounts created per day / week (Monday start) / month. |
| Active | Signed in, or made any signed-in request, on a UTC day. Counted **once per person per day**. |
| DAU / WAU / MAU | Distinct active people on one day / in the last 7 days / in the last 30 days. |
| Returning users | Active in the last 7 (or 30) days **and** registered before that window began. |
| Day 1 / 7 / 30 retention | Of people who registered N days before a complete day (cohorts from the last 90 days), the share active **exactly** N days after their registration day. Shown as `retained of eligible`. |
| Weekly / monthly cohorts | For each registration week (last 8) or month (last 6): the share of that cohort active in the same period and in each following one. |
| Questions marked Done / Revisit | **Events**: times a question was set to Done or Revisit (a transition, not a retry, not a conflict, not a reset). Setting the same question twice counts twice. |
| Companies tracked | Times a company was switched to tracked (un-tracking is not counted). |
| Dashboard usage | Dashboard opens, and the number of distinct people who opened it that day. |
| Visitor-days (traffic report) | Per day, distinct daily visitor hashes on page-view pings. Includes signed-in people browsing. |
| Sign-in conversion | `completed / started` sign-ins in the window. Steps: `start` (sign-in begun), `complete`, `new` (a first sign-in), `cancelled` (declined at Google), `failed`. |

### Registered accounts versus anonymous visitors

They are measured separately and never joined. Registered numbers come from the users database; visitor numbers from the usage
ping. A signed-in person who browses also appears among the visitors. Someone's visit cannot be linked to their account.

### Limits to know

- **Visitors are daily only.** The hash changes every day on purpose, so weekly or monthly *unique* visitors cannot be computed. The
  page shows daily uniques and "visitor-days" per month (daily uniques added up, which counts a returning visitor once per day).
  A longer-lived visitor id would need a cookie or a longer-lived hash and a privacy-policy change; this build does not do that.
- **Bots are filtered where recognised, not perfectly.** The browser does not ping when it says it is automated
  (`navigator.webdriver`) or has Do Not Track on; the Worker sets aside pings whose user agent looks like a crawler, monitor or
  script (counted separately, never as visitors). A bot that pretends to be a browser is counted. A request with no user agent
  is not assumed to be a bot.
- **The sign-in funnel is anonymous.** A started sign-in cannot be matched to a visitor, so "visitors who registered" is not
  computable. Anything that opens the sign-in address, including a bot, counts as a start.
- **Deleted accounts leave the per-person figures.** Their activity is removed with them, so retention and cohorts cover current
  accounts only; the registration total keeps counting them (that is the "ever" versus "exist now" difference).
- **Cohort sizes are small at first.** A percentage over a handful of people is noise.
- **Your own visits count.** The owner signing in and testing is a registered account like any other.
- **Analytics Engine data is sampled when volume is high** (the page uses the sampling-adjusted counts) and is kept 90 days, so
  funnel and visitor panels are limited to that window.

## Retention and deletion

- Per-person activity: **13 months** (`RETENTION_DAYS = 396`). The scheduled job (every 15 minutes, the same one as the other
  cleanups) folds the oldest days beyond that into `activity_daily` (totals only) and deletes the per-person rows, at most 10 days
  per run, each day atomically. Repeating it is harmless.
- **Account deletion removes the person's activity rows** in the same transaction that removes the account (foreign key cascade,
  `idx_activity_user` keeps that fast). Rows already folded into `activity_daily` contain no identity and stay.
- The registration counter stays after deletion by design: it is a count with no identity.
- The deletion ledger, restore handling and runbook (`DELETION-RECOVERY.md`) are unchanged. A backup restore can bring back
  activity rows of a deleted account only together with the account, which the existing restore sweep removes (with its rows).
- Analytics Engine data ages out after 90 days by itself.

The privacy page (`privacy.html`) states the activity record, its purpose, the 13 months, the daily totals and that deletion
removes it.

## Cost on the Cloudflare D1 Free plan

This is arithmetic from the limits Cloudflare documents (Free: 100,000 rows written per day, 5 million rows read per day, 5 GB
storage). **Confirm the current limits and your plan before relying on it; the plan is an owner decision and is not assumed here.**

Plan facts this relies on (Cloudflare's published Free-plan limits, to be confirmed in the dashboard; the owner confirmed Workers Free
is active and Workers Paid is not subscribed): D1 5 million rows read and 100,000 rows written per day for the whole account (every
database counts together, so the public content database shares the allowance with sign-in), Workers 100,000 requests per day and
10 ms of CPU per request. When a D1 daily limit is exceeded, queries fail until the next UTC day, which would affect the public
site too; the per-person and service-wide dashboard read budgets exist to stop that (service cap 1,500,000 rows a day, 30% of the
read allowance).

Writes added per person:
- sign-in: 1 activity row (+1 index entry) and, for a new account, 1 registration-count row;
- the first signed-in request of each UTC day: 1 activity row (+1 index entry), skipped if the row exists;
- each mark, tracked company or dashboard open: **1 extra row written** (the counter), next to the progress/company write that
  already happens (the dashboard also writes its budget rows).

So a mark now costs 2 row writes instead of 1. As an illustration: 1,000 people active in a day, each setting 30 questions, is
about 30,000 progress writes + 30,000 counters + about 2,000 activity rows, roughly 62,000 of the 100,000 daily writes. If real
use approaches the ceiling, the counters are the first thing to relax (they could move to Analytics Engine, losing only the
per-person split).

Reads: nothing is added to page loads. The report runs **only when opened**, reads at most the last 30 days of `user_activity`
plus small joins, about 16 queries, and is cached for 5 minutes. Several of those queries scan the same 30 days, so with 1,000 daily people a single opening reads on the order of a few hundred thousand rows (an estimate from the
query shapes, **not measured on a hosted database**). With 5 million reads a day that is fine for occasional use, but opening it
dozens of times a day would matter; the 5-minute cache absorbs repeats. Storage: about 1 row per person per active day, a few MB per year at 1,000 daily people.

**Analytics Engine is a separate subscription from D1 and the Workers plan** (the owner's account shows it as its own active
subscription), so its cost is accounted for on its own and is not part of the D1 arithmetic above. What it receives: one data point
per request that reaches the Worker, one per usage ping, and a few per sign-in (funnel steps), each written by the Worker and read
only when a report is opened. On the Workers Free plan the Worker can serve at most 100,000 requests a day (Cloudflare's published
limit; confirm it in the dashboard), so writes are bounded by roughly that many data points a day, about 3 million a month, plus pings
and funnel steps. The allowance and any charge for the Analytics Engine subscription were **not visible to this audit**; the owner
should read them from that subscription's page and record them here.

## What "marked Done" and "marked Revisit" count

They count **events, not questions**. The status button cycles Not Started, Done, Revisit, Not Started, and each press that changes the
status is one saved change. So reaching Revisit from Not Started takes two presses and records one Done event and one Revisit
event; going on to Not Started records neither (a reset is not counted); a retry of the same save and a conflict are not counted. Read
"Marked Done" as "Done presses", not "questions finished": it will be higher than the number of questions currently Done. The number
of questions a person has Done right now is progress data and is deliberately not in analytics.

## Operations

> Since the Free-tier work (local, not deployed) a successful `/v1/ping` writes one analytics point (the track or bot point), not two: the traffic panel's Requests count therefore excludes answered pings; pings still appear under Usage. A failed ping and every other route still write a request point.

1. Set `ADMIN_PASSWORD` (secret), and for the anonymous panels `CF_ANALYTICS_TOKEN` and `CF_ACCOUNT_ID` (read-only Analytics
   token). See `README.md` "Traffic dashboard" for how to set them without displaying them. `USERS_DB` must be bound and
   `AUTH_ENABLED=true`.
2. Open `https://<worker>/admin/users`. Check that without the password it answers 401, and that the same path through the site
   (`https://<site>/api/admin/users` or `/admin/users`) does not reach it.
3. If a panel says it could not be loaded, the account numbers are unaffected (they do not depend on Analytics Engine).
4. Logs (`wrangler tail`): `activity_failed` means a counter write failed (the user's action succeeded), `activity_rolled_up`
   reports days folded, `activity_rollup_failed` means the fold failed (it retries on the next run).

## Owner decisions still open

- **Cloudflare plan** (D1 Free versus paid, Analytics Engine allowance): not assumed anywhere in code or config.
- Whether to use Cloudflare's own bot signals (plan-specific) in addition to the user-agent filter.
- Whether the privacy-policy wording and the contact address are final (the contact address is still the placeholder).
- Whether weekly or monthly unique visitors are worth a longer-lived identifier (not recommended; it changes the privacy promise).
