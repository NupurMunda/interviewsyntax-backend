# Progress sync: how revisions are enforced

Status: **implemented in Phase 4** (`src/user/queries.ts`, routes in `src/user/routes.ts`) and tested locally on SQLite and on the real local D1 engine (`npm run test:worker-d1`). The first sentence below records why this rule is written as application SQL: a CHECK constraint cannot compare against the previous value, so the schema alone does not enforce it. Not yet run on production D1.

## The rule

Course progress (System Design Foundations) follows exactly the same rule in its own table, `user_lessons` (`migrations/users/0002_user_lessons.sql`, additive; rollback in `migrations/down/users/`). A lesson is named by its slug and checked against the fixed list in `src/user/lesson-slugs.ts`; routes `GET /v1/me/lessons` and `PUT /v1/me/lessons/:slug` take the same `status` (`done`, `revisit`, `none`), `baseRev` and `opId`. It is deliberately kept out of the dashboard query (the expensive request, with its own read budget): the dashboard page reads the at most 77 rows from `/v1/me/lessons` itself. The migration must be applied to the users database before a Worker with these routes is deployed.

A write carries `baseRev`: the revision the client last saw for that question (`0` = it has never seen a row). The server applies it only if `baseRev` equals the current revision. A missing row is revision 0. The same rule applies to `user_progress` and `user_companies`. Server clocks only fill `updated_at` for display; no client clock is used.

`PUT /me/progress {type, id, status, baseRev, opId}` (`opId` is a client UUID, the idempotency key). Statements are issued from the Worker, so each is atomic in D1 (D1 serialises writes to one database).

### Case 1: first write (`baseRev === 0`)
```sql
INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at)
VALUES (?, ?, ?, ?, 1, ?, ?)
ON CONFLICT (user_id, question_type, question_id) DO NOTHING
RETURNING status, rev;
```
A row returned means applied (rev 1). No row means someone created it first: go to "Mismatch".

### Case 2: update (`baseRev >= 1`)
```sql
UPDATE user_progress SET status = ?, rev = rev + 1, last_op = ?, updated_at = ?
WHERE user_id = ? AND question_type = ? AND question_id = ? AND rev = ?   -- baseRev
RETURNING status, rev;
```
A row returned means applied. No row returned means mismatch (stale `baseRev`, or the row is gone).

### Never insert when `baseRev > 0`
A stale device may hold `baseRev = 3` for a row that was pruned (a `none` tombstone older than 35 days). Case 2 matches nothing, and the application **must not** fall back to inserting: it answers 409, the client adopts the server state (missing = revision 0) and the user's next click uses `baseRev = 0`. This stops an old queued action from silently recreating a row.

### Mismatch handling (one extra read, only on the failure path)
```sql
SELECT status, rev, last_op FROM user_progress WHERE user_id = ? AND question_type = ? AND question_id = ?;
```
- `last_op = opId`: this is a retry of a write that already applied (lost response, double click, offline replay). Answer 200 with the stored `{status, rev}`.
- Anything else (including no row): answer **409** `{current: {status, rev}}`, where `current` is `{status: null, rev: 0}` when the row is missing. Nothing is overwritten.

Concurrency: two devices with the same `baseRev` race; D1 runs one first, and the second finds `rev` already bumped and gets 409. The check and the write are the same statement, so there is no read-then-write window.

Limit of the idempotency key: only the latest `opId` is stored. A replay of an older op whose `rev` has since moved on gets 409, which is the safe outcome (the client adopts the server state).

## Reset to "not started"
Stored as `status = 'none'` with the same rules, so the revision keeps advancing. `none` rows older than 35 days are pruned by maintenance, which is why the missing-row rule above matters. Counts and the dashboard ignore `none`.

## Client behaviour (Phase 6)
On 409 the client adopts `current`, drops that question's queued intent and tells the user once that it changed on another device. One in-flight write per question; a retry reuses its `opId`. The cache and queue are keyed by `public_ref` and cleared at sign-out and account deletion, so a different account never inherits them.

## Where each required test lives (`tests/progress.test.ts`, plus the D1 checks in `scripts/worker-d1-check.mjs`)
1. First write with `baseRev = 0` creates rev 1; with a non-zero `baseRev` on a missing row it returns 409 and creates **no row**, for both tables: "REGRESSION ... (progress)" and "REGRESSION ... companies".
2. Races: "50 devices racing", "racing first writes", "same write ten times at once"; and 20 concurrent first writes on real D1.
3. "a retry with the same opId is a success and does not bump the revision" (first write and update).
4. "an older opId replayed after the revision moved on is a conflict".
5. "a stale revision conflicts, reports the current state and overwrites nothing".
6. "a reset keeps the revision moving", then the pruning regression (stale revisions 1, 2 and 7 all return 409 after pruning, nothing recreated), plus "pruning is bounded ... uses its index".
7. "ignores any client clock": the API refuses `updatedAt`, `rev` and `clientTs` fields outright.
8. "isolation between people" (lists, dashboard and writes).
