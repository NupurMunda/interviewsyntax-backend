# Local load test results

Produced by `node scripts/load-test.mjs --out <file>` (real Worker on local D1 under workerd, content from the newest local KB build, nothing remote). Local latency is not Cloudflare latency: use the **D1 cost per request** column and the correctness checks; treat the milliseconds as relative.

## What this tells us

- **Correctness under concurrency holds.** 1000 concurrent writes by 40 people: all stored, none lost. 40 devices writing the same question at revision 0: exactly one wins, 39 get 409 with the current revision, one row at revision 1. The same write retried 20 times with one `opId`: one applied, 19 reported as duplicates. No 5xx anywhere.
- **Writes are cheap:** about 8 rows read and 1 written per progress write (3 D1 queries including the question-exists check).
- **The dashboard is the expensive endpoint.** Each done question is joined to every company that asks it (average about 11 links per coding question, popular ones far more), so cost grows with how much a person has marked, not with how often they mark: about 6,600 rows read for 25 marked questions, about 113,000 for someone who marked all 4,075 (60 tracked companies). The indexes are in place (`idx_cr_resource`); the cost is the fan-out itself. See "Capacity" in `docs/OPERATIONS.md` for what this means against D1 plan limits and the options if it matters.
- **Rate limits work as designed, with one consequence to know about:** `/v1/me*` is limited per address (60/min), writes also per person (60/min), sign-in starts 10/min per address. People behind one shared address (school, office) share the 60/min.

## Measurements (2026-11-20)
Real Worker on local D1 (workerd), content from kb-new19.db (read-only), nothing remote.

## Run 1 — relaxed rate limits (throughput and correctness)
Content: 4075 questions (company_dsa 3396, ai 598, system_design 81), 460 companies, 37162 company links.

| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |
|---|---|---|---|---|---|
| progress writes (distinct people) | 1000 @40 | 200×1000 | 65/s | 491.4 / 1384.2 / 1534.3 ms | 3.00 q, 8.0 read, 1.0 written |
- PASS: all 1000 concurrent writes by different people succeed
- PASS: all 1000 writes are stored (found 1000)
| same question, 40 devices at rev 0 | 40 @40 | 200×1 409×39 | 80/s | 496.7 / 497.8 / 497.8 ms | 3.98 q, 8.0 read, 0.0 written |
- PASS: exactly one device wins, 39 get 409 (won 1, 409 39)
- PASS: every 409 reports the current revision (1)
- PASS: one row at revision 1 (no lost or doubled write): [1]
| same write retried 20×, one opId | 20 @20 | 200×20 | 79/s | 250.0 / 250.8 / 250.8 ms | 3.95 q, 8.0 read, 0.1 written |
- PASS: a retried write with the same opId never conflicts with itself
- PASS: exactly one is applied, the rest are reported as duplicates
| same question, 30 devices at rev 1 | 30 @30 | 200×1 409×29 | 55/s | 538.5 / 538.9 / 538.9 ms | 3.97 q, 7.0 read, 0.1 written |
- PASS: second round: one winner, 29 conflicts

| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |
|---|---|---|---|---|---|
| dashboard, light account (25 rows) | 100 @20 | 200×100 | 66/s | 288.2 / 349.6 / 352.2 ms | 6.00 q, 6649.0 read, 0.0 written |
| dashboard, heavy account (all questions, 60 tracked companies) | 100 @20 | 200×100 | 12/s | 1633.8 / 1689.2 / 1697.8 ms | 6.00 q, 113466.0 read, 0.0 written |
- PASS: heavy dashboard counts match the seeded data (done 3260/3260, revisit 815/815)
| progress list, light account | 100 @20 | 200×100 | 88/s | 186.3 / 368.1 / 374.1 ms | 2.00 q, 28.0 read, 0.0 written |
| progress list, heavy account | 100 @20 | 200×100 | 62/s | 319.2 / 365.9 / 383.6 ms | 2.00 q, 4077.0 read, 0.0 written |

Response sizes (bytes): dashboard, light account (25 rows) 40276; dashboard, heavy account (all questions, 60 tracked companies) 78624; progress list, light account 1447; progress list, heavy account 228413

| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |
|---|---|---|---|---|---|
| mixed: 20% writes, 40% dashboard, 40% progress | 600 @30 | 200×592 409×8 | 111/s | 262.4 / 305.4 / 313.4 ms | 3.81 q, 935.2 read, 0.2 written |
- PASS: mixed load: only 200 or expected 409 (no 5xx)
- PASS: no 5xx in the whole mixed run

## Run 2 — production rate limits (60/min for /v1/me*, 10/min for sign-in)
- one address, 70 rapid reads: 60×200, 10×429
- PASS: reads are limited to 60 per minute per address
- PASS: every 429 carries Retry-After
- PASS: a visitor on a different address is not affected
- a different person behind the SAME address while it is limited: 429
- PASS: people behind one shared address share the limit (documented behaviour, see remaining risks)
- PASS: a write from the limited address is refused
- PASS: the refused write left no row behind
- one person writing from 70 different addresses: 200×60 429×10
- PASS: writes are limited to 60 per minute per person, whatever the address
- 14 sign-in starts from one address: 10×302, 4×429
- PASS: sign-in starts are limited to 10 per minute per address
- PASS: another address can still start sign-in

**All checks passed.**
