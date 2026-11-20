import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduled } from '../src/cron';
import type { D1Binding } from '../src/db';
import { sqliteDb } from '../src/db-sqlite';
import { MAX_ATTEMPTS, deleteAccount, type Ctx } from '../src/deletion';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const K = 'k'.repeat(40);
let clock = 1_800_000_000_000;
const head = (p: unknown) => (p as { blobs: string[] }).blobs.slice(0, 2);
afterEach(() => vi.restoreAllMocks());

// An in-memory D1 stand-in over SQLite, enough for the cron's prepare().bind() and batch() calls.
const asD1 = (db: ReturnType<typeof sqliteDb>): D1Binding => ({
  prepare: (sql) => ({ bind: (...values) => ({ sql, params: values }) }),
  batch: async (st) => (await db.batch((st as { sql: string; params: unknown[] }[]))).map((results) => ({ results })),
});

function setup() {
  const d = mkdtempSync(join(tmpdir(), 'iw-rec-'));
  const users = sqliteDb(join(d, 'u.db'));
  const content = sqliteDb(join(d, 'c.db'));
  users.raw.exec(read('migrations/users/0001_users.sql'));
  content.raw.exec(read('migrations/content/0001_deletion_ledger.sql'));
  users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run('r', 'sub-1', clock);
  const ctx: Ctx = { users, content, keys: { current: 1, keys: { 1: K } }, now: () => clock };
  const points: unknown[] = [];
  const env = { DB: asD1(content), USERS_DB: asD1(users), AUTH_ENABLED: 'true', LEDGER_KEY_V1: K, LEDGER_KEY_CURRENT: '1', TRAFFIC: { writeDataPoint: (p: unknown) => void points.push(p) } };
  return { ctx, users, content, env, points };
}

describe('stuck deletions: visibility and operator recovery', () => {
  it('stays visible on every cron run, then recovers with ops/deletion-recover.sql', async () => {
    const s = setup();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const working = s.content.batch.bind(s.content);
    s.content.batch = async () => { throw new Error('content down'); };
    await deleteAccount(s.ctx, 1);
    for (let i = 1; i < MAX_ATTEMPTS; i++) { clock += 7 * 3_600_000; await scheduled(s.env, () => clock); }
    expect((s.users.raw.prepare('SELECT deletion_attempts a FROM users').get() as { a: number }).a).toBe(MAX_ATTEMPTS);

    // While the database is still down the cron alerts reconcile_failed; here the cause is fixed but nobody has reset it yet.
    s.points.length = 0;
    clock += 15 * 60_000; await scheduled(s.env, () => clock);
    expect(head(s.points[0])).toEqual(['alert', 'reconcile_failed']);
    s.content.batch = working;

    // Stuck: the status file lists it, and every later cron run raises the alert again (no silent state).
    expect(s.users.raw.prepare(read('ops/deletion-status.sql').replace(/--.*\n/g, '')).all()).toMatchObject([{ id: 1, state: 'stuck' }]);
    s.points.length = 0;
    for (let i = 0; i < 3; i++) { clock += 15 * 60_000; await scheduled(s.env, () => clock); }
    expect(s.points).toHaveLength(3);
    expect(head(s.points[0])).toEqual(['alert', 'deletion_incomplete']);
    expect((s.points[0] as { doubles: number[] }).doubles[0]).toBe(1);

    // Operator fixes the cause, runs the recovery file; the next cron run finishes the deletion.
    s.users.raw.exec(read('ops/deletion-recover.sql'));
    expect(s.users.raw.prepare('SELECT COUNT(*) n FROM users').get()).toEqual({ n: 1 }); // the file deletes nothing itself
    clock += 15 * 60_000;
    await scheduled(s.env, () => clock);
    expect(s.users.raw.prepare('SELECT COUNT(*) n FROM users').get()).toEqual({ n: 0 });
    expect(s.content.raw.prepare(`SELECT status FROM deletion_ledger`).all()).toEqual([{ status: 'complete' }]);
    expect(s.users.raw.prepare(read('ops/deletion-status.sql').replace(/--.*\n/g, '')).all()).toEqual([]);
    s.points.length = 0;
    clock += 15 * 60_000;
    await scheduled(s.env, () => clock);
    expect(s.points).toHaveLength(0); // alert cleared
  });

  it('the recovery file leaves deletions that are still retrying alone', async () => {
    const s = setup();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    s.users.raw.prepare('UPDATE users SET deleting_at = ?, deletion_attempts = 3, deletion_next_at = ?').run(clock, clock + 1000);
    s.users.raw.exec(read('ops/deletion-recover.sql'));
    expect(s.users.raw.prepare('SELECT deletion_attempts a, deletion_next_at n FROM users').get()).toEqual({ a: 3, n: clock + 1000 });
  });

  it('a failing reconcile raises its own alert and never throws', async () => {
    const s = setup();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(scheduled({ ...s.env, LEDGER_KEY_CURRENT: '9' }, () => clock)).resolves.toBeUndefined();
    expect(head(s.points[0])).toEqual(['alert', 'reconcile_failed']);
  });

  it('does nothing while auth is disabled', async () => {
    const s = setup();
    await scheduled({ ...s.env, AUTH_ENABLED: 'false' }, () => clock);
    expect(s.points).toHaveLength(0);
  });
});
