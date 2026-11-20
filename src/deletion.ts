import type { Db } from './db';
import { DAY_MS, DEFAULT_RETENTION_DAYS, INSERT_ENTRY, findEntry, hashesFor, purgeExpired, type LedgerKeys } from './ledger';
import { deleteBudgetRows } from './user/budget';

// Account deletion is a resumable sequence across two databases, not a transaction. Every step is idempotent and
// the first step fixes `deleted_at`, so repeating any step changes nothing:
//   1 users:   users.deleting_at set, sessions removed        (the account can no longer sign in)
//   2 content: ledger row inserted, status pending            (primary copy)
//   3 users:   one atomic batch: replica row in, all user data out
//   4 content: ledger row status complete
// If a step fails the work stops there; the next attempt (sign-in, DELETE /me, or the cron) resumes it.

export interface Ctx {
  users: Db;
  content: Db;
  keys: LedgerKeys;
  now: () => number;
  retentionDays?: number;
}

export const MAX_ATTEMPTS = 8;
const BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000, 6 * 3_600_000, 6 * 3_600_000, 6 * 3_600_000, 6 * 3_600_000];

// Log lines carry an event name, a step and counts. Never a subject, email, session token, hash or user id.
type Fields = Record<string, string | number | boolean>;
export const logEvent = (event: string, fields: Fields = {}) => console.log(JSON.stringify({ event, ...fields }));

export type DeleteResult =
  | { state: 'complete' }
  | { state: 'in_progress'; step: 1 | 2 | 3 | 4 }
  | { state: 'stuck' }
  | { state: 'not_found' };

interface UserRow { id: number; google_sub: string; created_at: number; deleting_at: number | null; deletion_attempts: number }

const getUser = async (db: Db, where: string, param: unknown) =>
  (await db.run(`SELECT id, google_sub, created_at, deleting_at, deletion_attempts FROM users WHERE ${where}`, [param]))[0] as unknown as UserRow | undefined;

export async function deleteAccount(ctx: Ctx, userId: number): Promise<DeleteResult> {
  const user = await getUser(ctx.users, 'id = ?', userId);
  if (!user) return { state: 'not_found' };
  return runSteps(ctx, user);
}

async function runSteps(ctx: Ctx, user: UserRow): Promise<DeleteResult> {
  const now = ctx.now();
  if (user.deletion_attempts >= MAX_ATTEMPTS) return { state: 'stuck' };
  let step: 1 | 2 | 3 | 4 = 1;
  try {
    await ctx.users.batch([
      { sql: 'UPDATE users SET deleting_at = COALESCE(deleting_at, ?) WHERE id = ?', params: [now, user.id] },
      { sql: 'DELETE FROM oauth_attempts WHERE session_hash IN (SELECT id_hash FROM sessions WHERE user_id = ?)', params: [user.id] },
      { sql: 'DELETE FROM sessions WHERE user_id = ?', params: [user.id] },
    ]);
    const deletedAt = ((await getUser(ctx.users, 'id = ?', user.id))!).deleting_at!;
    const expiresAt = deletedAt + (ctx.retentionDays ?? DEFAULT_RETENTION_DAYS) * DAY_MS;
    const entries = (await hashesFor(ctx.keys, user.google_sub)).filter((h) => h.version === ctx.keys.current);
    const entry = (e: (typeof entries)[number], status: string) => [e.hmac, e.version, deletedAt, expiresAt, status];

    step = 2;
    await ctx.content.batch(entries.map((e) => ({ sql: INSERT_ENTRY, params: entry(e, 'pending') })));

    step = 3;
    await ctx.users.batch([
      ...entries.map((e) => ({ sql: INSERT_ENTRY, params: entry(e, 'complete') })),
      { sql: 'DELETE FROM users WHERE id = ?', params: [user.id] }, // cascades to progress, companies, sessions
    ]);

    // The person's daily dashboard counters. Best effort on purpose: the numbers are only a day's usage under an id that is never
    // reused, so a failure here must not hold up or undo the deletion; the nightly cleanup (pruneBudget) removes any left over.
    await deleteBudgetRows(ctx.users, user.id).catch(() => logEvent('budget_cleanup_failed'));

    step = 4;
    await ctx.content.batch(entries.map((e) => ({
      sql: `UPDATE deletion_ledger SET status = 'complete' WHERE hmac = ? AND key_version = ? AND deleted_at = ?`,
      params: [e.hmac, e.version, deletedAt],
    })));
    return { state: 'complete' };
  } catch {
    // Record the failure for backoff. If the users database is the one failing this may fail too; the cron still sees deleting_at.
    const attempts = user.deletion_attempts + 1;
    await ctx.users.run('UPDATE users SET deletion_attempts = ?, deletion_next_at = ? WHERE id = ?',
      [attempts, now + BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1], user.id]).catch(() => undefined);
    logEvent('deletion_step_failed', { step, attempts });
    return attempts >= MAX_ATTEMPTS ? { state: 'stuck' } : { state: 'in_progress', step };
  }
}

export type Admission =
  | { admit: 'existing'; userId: number }
  | { admit: 'new' }
  | { admit: 'blocked'; reason: 'deleting' | 'stuck' };

// Sign-in guard. Throws if either ledger copy can't be read: callers answer 503 and sign nobody in (fail closed).
export async function admitUser(ctx: Ctx, sub: string): Promise<Admission> {
  const now = ctx.now();
  const user = await getUser(ctx.users, 'google_sub = ?', sub);
  if (user?.deleting_at) {
    const r = await runSteps(ctx, user);
    return { admit: 'blocked', reason: r.state === 'stuck' ? 'stuck' : 'deleting' };
  }
  const [primary, replica] = await Promise.all([findEntry(ctx.content, ctx.keys, sub, now), findEntry(ctx.users, ctx.keys, sub, now)]);
  const entry = [primary, replica].filter(Boolean).sort((a, b) => b!.deleted_at - a!.deleted_at)[0];
  if (!user) return { admit: 'new' };
  if (entry && user.created_at <= entry.deleted_at) {
    // A restore brought back an account that was deleted: remove it again, then let this sign-in start fresh.
    const r = await runSteps(ctx, user);
    logEvent('restored_account_removed', { state: r.state });
    return r.state === 'complete' ? { admit: 'new' } : { admit: 'blocked', reason: r.state === 'stuck' ? 'stuck' : 'deleting' };
  }
  return { admit: 'existing', userId: user.id };
}

export interface ReconcileSummary { resumed: number; stuck: number; oldestPendingMinutes: number; copiedToContent: number; copiedToUsers: number; completed: number; purged: number }

// Cron work (every 15 minutes): resume deletions, mirror ledger rows between the copies, finish pending rows, purge
// expired rows, and alert on anything stuck or older than 15 minutes. Cost is proportional to pending work only.
export async function reconcile(ctx: Ctx): Promise<ReconcileSummary> {
  const now = ctx.now();
  const out: ReconcileSummary = { resumed: 0, stuck: 0, oldestPendingMinutes: 0, copiedToContent: 0, copiedToUsers: 0, completed: 0, purged: 0 };

  const due = await ctx.users.run(
    'SELECT id, google_sub, created_at, deleting_at, deletion_attempts FROM users WHERE deleting_at IS NOT NULL AND (deletion_next_at IS NULL OR deletion_next_at <= ?) LIMIT 50', [now]) as unknown as UserRow[];
  for (const u of due) {
    const r = await runSteps(ctx, u);
    if (r.state === 'complete') out.resumed++;
  }
  const open = await ctx.users.run('SELECT deleting_at, deletion_attempts FROM users WHERE deleting_at IS NOT NULL') as unknown as Pick<UserRow, 'deleting_at' | 'deletion_attempts'>[];
  out.stuck = open.filter((u) => u.deletion_attempts >= MAX_ATTEMPTS).length;
  const oldest = Math.min(...open.map((u) => u.deleting_at!), Infinity);
  out.oldestPendingMinutes = open.length ? Math.floor((now - oldest) / 60_000) : 0;

  // Mirror rows so that restoring either database alone loses nothing.
  const copy = async (from: Db, to: Db) => {
    const rows = await from.run('SELECT hmac, key_version, deleted_at, expires_at, status FROM deletion_ledger WHERE expires_at > ?', [now]);
    const have = new Set((await to.run('SELECT hmac, key_version, deleted_at FROM deletion_ledger WHERE expires_at > ?', [now])).map((r) => `${r.hmac}|${r.key_version}|${r.deleted_at}`));
    const missing = rows.filter((r) => !have.has(`${r.hmac}|${r.key_version}|${r.deleted_at}`));
    if (missing.length) await to.batch(missing.map((r) => ({ sql: INSERT_ENTRY, params: [r.hmac, r.key_version, r.deleted_at, r.expires_at, r.status] })));
    return missing.length;
  };
  out.copiedToContent = await copy(ctx.users, ctx.content);
  out.copiedToUsers = await copy(ctx.content, ctx.users);

  // A pending content row whose users-side copy is complete has finished step 3 and only missed step 4.
  const complete = await ctx.users.run(`SELECT hmac, key_version, deleted_at FROM deletion_ledger WHERE status = 'complete'`);
  const pendingContent = await ctx.content.run(`SELECT hmac, key_version, deleted_at FROM deletion_ledger WHERE status = 'pending'`);
  const completeKeys = new Set(complete.map((r) => `${r.hmac}|${r.key_version}|${r.deleted_at}`));
  const finishable = pendingContent.filter((r) => completeKeys.has(`${r.hmac}|${r.key_version}|${r.deleted_at}`));
  if (finishable.length) {
    await ctx.content.batch(finishable.map((r) => ({
      sql: `UPDATE deletion_ledger SET status = 'complete' WHERE hmac = ? AND key_version = ? AND deleted_at = ?`,
      params: [r.hmac, r.key_version, r.deleted_at],
    })));
  }
  out.completed = finishable.length;

  out.purged = (await purgeExpired(ctx.content, now)).length + (await purgeExpired(ctx.users, now)).length;

  if (out.stuck || out.oldestPendingMinutes > 15) logEvent('deletion_alert', { stuck: out.stuck, oldestPendingMinutes: out.oldestPendingMinutes });
  return out;
}

// Post-restore sweep (operator command, O(users)): after restoring the users database, remove every account the
// ledger says was deleted. Run it with AUTH_ENABLED off, then revoke all sessions.
export async function sweepRestoredUsers(ctx: Ctx): Promise<{ removed: number; failed: number }> {
  const now = ctx.now();
  const users = await ctx.users.run('SELECT id, google_sub, created_at, deleting_at, deletion_attempts FROM users') as unknown as UserRow[];
  let removed = 0, failed = 0;
  for (const u of users) {
    const [a, b] = await Promise.all([findEntry(ctx.content, ctx.keys, u.google_sub, now), findEntry(ctx.users, ctx.keys, u.google_sub, now)]);
    const deletedAt = Math.max(a?.deleted_at ?? 0, b?.deleted_at ?? 0);
    if (!deletedAt || u.created_at > deletedAt) continue;
    const r = await runSteps(ctx, { ...u, deletion_attempts: 0 });
    if (r.state === 'complete') removed++; else failed++;
  }
  return { removed, failed };
}

// Manual recovery for a deletion that exhausted its retries: clear the counter so the cron tries again.
export const resetStuck = (users: Db, userId: number) =>
  users.run('UPDATE users SET deletion_attempts = 0, deletion_next_at = NULL WHERE id = ? AND deleting_at IS NOT NULL RETURNING id', [userId]);
