# Account deletion, the ledger and recovery

Status: designed and tested locally (Phase 2). Nothing here has been applied to a remote database.

## What deletion removes

`DELETE /me` (Phase 4) removes the `users` row, every progress and tracked-company row, all sessions on every device (which is where name and email lived) and pending OAuth attempts. What stays is a **ledger entry**: `HMAC-SHA256(google_sub, secret key)`, the deletion time and an expiry. It holds no email, name or Google id.

## The steps (a resumable sequence, not a transaction)

The two databases cannot share a transaction, so deletion is four idempotent steps. Step 1 fixes `deleted_at`, so repeating any step changes nothing.

| # | Database | Action | Account state |
|---|---|---|---|
| 1 | users | `deleting_at` set, sessions and their OAuth attempts removed | cannot sign in |
| 2 | content | ledger row inserted, `pending` (primary copy) | recorded |
| 3 | users | **one atomic batch**: replica ledger row in, user row out (cascades to progress, companies, sessions) | data gone |
| 4 | content | ledger row `complete` | done |

Failures: if step 1 fails nothing started and the request returns an error; the person retries. If a later step fails, the account is already blocked and the work resumes from sign-in, `DELETE /me` or the cron (every 15 minutes), with backoff (1, 5, 15 minutes, 1 hour, then 6 hours). After 8 failed attempts the deletion is **stuck**: retries stop and it raises an alert.

## Fail closed

- Sign-in reads both ledger copies. If either read fails, sign-in answers 503 and signs nobody in.
- A missing, short (<32 characters) or unknown-current ledger key stops auth from enabling (`LedgerConfigError`).
- An account with `deleting_at` set can never authenticate.

## Backups, restore and reconciliation

The ledger exists in two places that are backed up and restored independently:

| Copy | Database | Backed up by |
|---|---|---|
| primary | `roundwise-db` (content) | D1 Time Travel (7 days free, 30 paid) and the content export |
| replica | `interviewsyntax-users` | D1 Time Travel and the export taken before every users migration |

`reconcile` (cron) copies any entry missing from one side to the other, finishes `pending` rows whose replica is `complete`, and purges expired rows. After restoring **either** database alone, the surviving copy still knows the deletion, so a resurrected account is removed at its next sign-in or by the sweep.

**Limit, stated plainly: the two copies do not protect against both databases being restored to a point before the deletion.** Then no copy remembers it and the account is back. The only recovery is for the person to delete again, or for the operator to delete it from a record kept outside both databases (support request, email). To reduce the chance: never restore both databases to the same old point unless the incident requires it, and if you must, keep the support list of deletions made inside the restored window.

Time Travel and exports keep deleted data until they expire (30 days at most on the paid plan; exports are deleted after 35 days by the runbook). The ledger therefore expires at `deleted_at + 37 days`. The privacy page must say deleted data can persist in backups until then.

### Restore procedure (users database)

1. Set `AUTH_ENABLED=false` and redeploy. Public pages keep working.
2. Restore the users database (`wrangler d1 time-travel restore`) from the chosen point.
3. Run `reconcile` (the cron does it, or trigger the Worker scheduled handler) so ledger copies are mirrored.
4. Run the sweep: removes every account the ledger says was deleted (`sweepRestoredUsers`, cost is proportional to the number of users).
5. Delete all rows in `sessions` (every device signs in again).
6. Set `AUTH_ENABLED=true`.

### Key rotation

Entries store `key_version`. Secrets are `LEDGER_KEY_V1`, `LEDGER_KEY_V2` and `LEDGER_KEY_CURRENT`. Add the new version and set it current; sign-in checks every configured version; new entries use the current one. Remove an old version only after the last entry written under it has expired (37 days after the rotation). This does not depend on the ledger being empty. A lost key makes its entries unverifiable, so keep every key in a password manager, apart from database backups.

## Stuck deletions: visibility and recovery

**They cannot stay silent.** While any deletion is stuck (8 failed attempts) or older than 15 minutes, every cron run (15 minutes) writes a `deletion_alert` log line and an Analytics Engine point (`blobs[0..1] = alert, deletion_incomplete`, `doubles = [stuck, oldest minutes]`). If reconcile itself fails it writes `reconcile_failed`. Both repeat until resolved. The `/admin` Accounts block (Phase 7) will chart them. Until then, run `ops/deletion-status.sql` to list every unfinished deletion and whether it is `stuck`.

**Operator procedure** (nothing here is run automatically):
1. Run `ops/deletion-status.sql` against the users database. Each row is an unfinished deletion.
2. Read the `deletion_step_failed` logs: the step (1 to 4) and the attempt count. Logs never hold Google ids, emails, tokens or hashes. Typical causes: a database outage, a missing ledger secret, a schema mismatch.
3. Fix the cause.
4. Run `ops/deletion-recover.sql`. It clears the retry counter and backoff only for stuck rows and deletes nothing itself.
5. The next cron run (15 minutes) performs the deletion, with the ledger rules applied. Run the status file again: it should return no rows, and the alert should stop.
6. If a row still cannot complete, delete its data by hand in one batch (progress, companies, sessions by user id, then the user row), make sure the ledger row exists in both databases, and record the incident.

## Tests

`tests/deletion.test.ts` (20 tests) covers: every user-owned table empty after deletion; idempotent repeats; a failed batch leaving data untouched then resuming; step 3 all-or-nothing; blocked while deleting; fail-closed on a ledger error; bounded retries, alert and manual reset; logs free of subject, email, token, hash and key; restore of either database alone; the documented both-restored limit; a new account after deletion not blocked; the sweep; key rotation; expiry and purge.
`tests/recovery.test.ts` (4 tests) runs the real `scheduled()` path: the alert repeats on every run while stuck, the status file lists the stuck row, `ops/deletion-recover.sql` plus the next cron run completes the deletion and clears the alert, it leaves still-retrying rows alone, and a failing reconcile alerts without throwing.
The atomic batch is covered at three levels (see AUTH-ARCHITECTURE.md): `tests/db.test.ts` (SQLite and a fake binding), `npm run test:d1-local` (real local D1 engine) and `npm run test:worker-d1` (the Worker's actual adapter on real local D1 bindings). None of these touch production D1.
