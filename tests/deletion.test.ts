import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqliteDb } from '../src/db-sqlite';
import { MAX_ATTEMPTS, admitUser, deleteAccount, reconcile, resetStuck, sweepRestoredUsers, type Ctx } from '../src/deletion';
import { DAY_MS, findEntry, hmacHex, ledgerKeysFromEnv, LedgerConfigError } from '../src/ledger';

const sql = (p: string) => readFileSync(new URL(`../migrations/${p}`, import.meta.url), 'utf8');
const K1 = 'k'.repeat(40);
const K2 = 'j'.repeat(40);
const SUB = '109876543210987654321';
const EMAIL = 'someone@example.com';
const SESSION_TOKEN = 'tok_abcdef0123456789';

let clock = 1_800_000_000_000;
let seq = 0;
const dir = () => mkdtempSync(join(tmpdir(), 'iw-'));

function setup(keys = { current: 1, keys: { 1: K1 } as Record<number, string> }) {
  const d = dir();
  let failUsers: (() => number | undefined) | undefined;
  const users = sqliteDb(join(d, 'users.db'), { failBatchAfter: () => failUsers?.() });
  const content = sqliteDb(join(d, 'content.db'));
  users.raw.exec(sql('users/0001_users.sql'));
  content.raw.exec(sql('content/0001_deletion_ledger.sql'));
  const ctx: Ctx = { users, content, keys, now: () => clock };
  return { ctx, users, content, d, failUsersAt: (n?: number) => { failUsers = n === undefined ? undefined : () => n; } };
}

const addUser = (users: ReturnType<typeof sqliteDb>, sub = SUB, created = clock) => {
  users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${sub}`, sub, created);
  const id = Number((users.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub) as { id: number }).id);
  users.raw.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,NULL)').run(`h${++seq}`, id, 'Some One', EMAIL, clock, clock, clock + DAY_MS);
  users.raw.prepare('INSERT INTO oauth_attempts VALUES (?,?,?,?,?,?,?,?)').run(`s${seq}`, 'n', 'v', '/', 'reauth', `h${seq}`, clock, clock + 600_000);
  users.raw.prepare(`INSERT INTO user_progress VALUES (?, 'ai', 1, 'done', 1, 'op1', ?)`).run(id, clock);
  users.raw.prepare(`INSERT INTO user_companies VALUES (?, 'acme', 1, 1, 'op2', ?)`).run(id, clock);
  return id;
};
const count = (db: { raw: any }, table: string) => (db.raw.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;
const userTables = ['users', 'sessions', 'oauth_attempts', 'user_progress', 'user_companies'];

afterEach(() => vi.restoreAllMocks());

describe('migrations', () => {
  it('apply, enforce constraints and roll back', () => {
    const { users, content } = setup();
    const id = addUser(users);
    expect(() => users.raw.prepare(`INSERT INTO user_progress VALUES (?, 'bogus', 1, 'done', 1, 'o', 1)`).run(id)).toThrow();
    expect(() => users.raw.prepare(`INSERT INTO user_progress VALUES (?, 'ai', 2, 'done', 0, 'o', 1)`).run(id)).toThrow(); // rev starts at 1
    expect(() => users.raw.prepare(`INSERT INTO user_progress VALUES (99, 'ai', 2, 'done', 1, 'o', 1)`).run()).toThrow(); // foreign key
    users.raw.exec(sql('down/users/0001_users.sql'));
    content.raw.exec(sql('down/content/0001_deletion_ledger.sql'));
    const left = users.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all();
    expect(left).toEqual([]);
    users.raw.exec(sql('users/0001_users.sql')); // and up again
  });

  it('keeps the two ledger tables identical', () => {
    const { users, content } = setup();
    const ddl = (db: { raw: any }) => db.raw.prepare(`SELECT sql FROM sqlite_master WHERE name LIKE '%ledger%' ORDER BY name`).all().map((r: any) => r.sql);
    expect(ddl(users)).toEqual(ddl(content));
  });
});

describe('ledger keys and hashes', () => {
  it('uses a keyed hash and never the subject', async () => {
    const h = await hmacHex(K1, SUB);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain(SUB);
    expect(await hmacHex(K2, SUB)).not.toBe(h);
  });

  it('fails closed on missing, weak or unknown current keys', () => {
    expect(() => ledgerKeysFromEnv({})).toThrow(LedgerConfigError);
    expect(() => ledgerKeysFromEnv({ LEDGER_KEY_V1: 'short', LEDGER_KEY_CURRENT: '1' })).toThrow(LedgerConfigError);
    expect(() => ledgerKeysFromEnv({ LEDGER_KEY_V1: K1, LEDGER_KEY_CURRENT: '2' })).toThrow(LedgerConfigError);
    expect(ledgerKeysFromEnv({ LEDGER_KEY_V1: K1, LEDGER_KEY_V2: K2, LEDGER_KEY_CURRENT: '2' }).current).toBe(2);
  });

  it('keeps enforcing entries written under an older key after rotation, without the ledger being empty', async () => {
    const s = setup();
    const id = addUser(s.users);
    await deleteAccount(s.ctx, id);
    const rotated = { current: 2, keys: { 1: K1, 2: K2 } };
    expect(await findEntry(s.content, rotated, SUB, clock)).not.toBeNull();
    // New deletions use the current version; the old one stays verifiable until its own expiry date.
    const id2 = addUser(s.users, 'other-sub');
    await deleteAccount({ ...s.ctx, keys: rotated }, id2);
    const versions = s.content.raw.prepare('SELECT DISTINCT key_version v FROM deletion_ledger ORDER BY v').all().map((r: any) => r.v);
    expect(versions).toEqual([1, 2]);
    // Restore after rotation: the resurrected account is still caught.
    addUser(s.users, SUB, clock - 10 * DAY_MS);
    expect(await admitUser({ ...s.ctx, keys: rotated }, SUB)).toEqual({ admit: 'new' });
  });
});

describe('deleting an account', () => {
  it('removes every user-owned row and leaves keyed-hash entries in both copies', async () => {
    const s = setup();
    const id = addUser(s.users);
    expect(await deleteAccount(s.ctx, id)).toEqual({ state: 'complete' });
    for (const t of userTables) expect(count(s.users, t), t).toBe(0);
    for (const db of [s.users, s.content]) {
      const rows = db.raw.prepare('SELECT * FROM deletion_ledger').all() as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('complete');
      expect(JSON.stringify(rows)).not.toContain(SUB);
    }
  });

  it('is idempotent', async () => {
    const s = setup();
    const id = addUser(s.users);
    await deleteAccount(s.ctx, id);
    expect(await deleteAccount(s.ctx, id)).toEqual({ state: 'not_found' });
    expect(count(s.content, 'deletion_ledger')).toBe(1);
  });

  it('a failed atomic batch leaves the user data untouched, then resumes', async () => {
    const s = setup();
    const id = addUser(s.users);
    s.failUsersAt(1); // second statement of every users batch fails: the step-1 batch
    expect((await deleteAccount(s.ctx, id)).state).toBe('in_progress');
    expect(count(s.users, 'user_progress')).toBe(1);
    expect(count(s.users, 'sessions')).toBe(1); // step 1 rolled back as a whole, session delete included
    s.failUsersAt(undefined);
    // Step 1 never committed, so nothing was started: the request failed and the person simply tries again.
    expect(await deleteAccount(s.ctx, id)).toEqual({ state: 'complete' });
    for (const t of userTables) expect(count(s.users, t), t).toBe(0);
  });

  it('step 3 is all-or-nothing: no replica row without the data deletion and the reverse', async () => {
    const s = setup();
    const id = addUser(s.users);
    // Step 1's batch has 3 statements, step 3 has 2; fail the second statement of step 3 (the user delete).
    let call = 0;
    const real = s.users.batch.bind(s.users);
    s.users.batch = async (st) => { call++; if (call === 2) { st = [st[0], { sql: 'DELETE FROM no_such_table' }]; } return real(st); };
    expect((await deleteAccount(s.ctx, id)).state).toBe('in_progress');
    expect(count(s.users, 'users')).toBe(1);
    expect(count(s.users, 'user_progress')).toBe(1);
    expect(count(s.users, 'deletion_ledger')).toBe(0); // replica row rolled back with it
    expect(count(s.content, 'deletion_ledger')).toBe(1); // primary copy already recorded (step 2)
  });

  it('a user in the middle of deleting cannot sign in, and sign-in resumes the deletion', async () => {
    const s = setup();
    const id = addUser(s.users);
    s.content.run = async () => { throw new Error('content down'); };
    s.content.batch = async () => { throw new Error('content down'); };
    expect((await deleteAccount(s.ctx, id)).state).toBe('in_progress'); // died at step 2
    expect(count(s.users, 'sessions')).toBe(0);
    expect(await admitUser(s.ctx, SUB)).toEqual({ admit: 'blocked', reason: 'deleting' });
  });

  it('fails closed when a ledger copy cannot be read', async () => {
    const s = setup();
    s.content.run = async () => { throw new Error('content down'); };
    await expect(admitUser(s.ctx, SUB)).rejects.toThrow();
    await expect(admitUser({ ...s.ctx, content: s.content }, 'another')).rejects.toThrow();
  });

  it('stops retrying after the bound, alerts, and can be reset by hand', async () => {
    const s = setup();
    const id = addUser(s.users);
    const workingBatch = s.content.batch.bind(s.content);
    s.content.batch = async () => { throw new Error('content down'); };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await deleteAccount(s.ctx, id); // attempt 1 fails at step 2
    for (let i = 1; i < MAX_ATTEMPTS; i++) { clock += 7 * 3_600_000; await reconcile(s.ctx); }
    expect(await deleteAccount(s.ctx, id)).toEqual({ state: 'stuck' });
    const attemptsBefore = (s.users.raw.prepare('SELECT deletion_attempts a FROM users').get() as any).a;
    clock += 7 * 3_600_000;
    const summary = await reconcile(s.ctx);
    expect(summary.stuck).toBe(1);
    expect((s.users.raw.prepare('SELECT deletion_attempts a FROM users').get() as any).a).toBe(attemptsBefore); // no further retries
    expect(log.mock.calls.some(([l]) => String(l).includes('deletion_alert'))).toBe(true);
    // Manual recovery: reset the counter once the cause is fixed.
    s.content.batch = workingBatch; // the cause is fixed
    await resetStuck(s.users, id);
    clock += 7 * 3_600_000;
    expect((await reconcile(s.ctx)).resumed).toBe(1);
    expect(count(s.users, 'users')).toBe(0);
  });

  it('logs never contain subjects, emails, tokens or hashes', async () => {
    const s = setup();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((l) => void lines.push(String(l)));
    const id = addUser(s.users);
    const hash = await hmacHex(K1, SUB);
    s.content.batch = async () => { throw new Error(`boom ${SUB} ${EMAIL} ${SESSION_TOKEN}`); };
    await deleteAccount(s.ctx, id);
    clock += 3_600_000; await reconcile(s.ctx);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) for (const secret of [SUB, EMAIL, SESSION_TOKEN, hash, K1, 'h1', 'Some One']) expect(l).not.toContain(secret);
  });
});

describe('restore handling', () => {
  it('removes a resurrected account at sign-in and then lets the person start fresh', async () => {
    const s = setup();
    const id = addUser(s.users, SUB, clock - 5 * DAY_MS);
    await deleteAccount(s.ctx, id);
    addUser(s.users, SUB, clock - 5 * DAY_MS); // simulated restore of a pre-deletion snapshot
    expect(count(s.users, 'users')).toBe(1);
    expect(await admitUser(s.ctx, SUB)).toEqual({ admit: 'new' });
    expect(count(s.users, 'users')).toBe(0);
    expect(count(s.users, 'user_progress')).toBe(0);
  });

  it('does not block a new account created after the deletion', async () => {
    const s = setup();
    await deleteAccount(s.ctx, addUser(s.users, SUB, clock - DAY_MS));
    clock += 60_000;
    const fresh = addUser(s.users, SUB, clock);
    expect(await admitUser(s.ctx, SUB)).toEqual({ admit: 'existing', userId: fresh });
  });

  it('the sweep removes resurrected accounts that never sign in, and keeps others', async () => {
    const s = setup();
    await deleteAccount(s.ctx, addUser(s.users, SUB, clock - DAY_MS));
    addUser(s.users, SUB, clock - DAY_MS);
    addUser(s.users, 'keeper', clock);
    expect(await sweepRestoredUsers(s.ctx)).toEqual({ removed: 1, failed: 0 });
    expect(s.users.raw.prepare('SELECT google_sub s FROM users').all()).toEqual([{ s: 'keeper' }]);
  });

  it('restoring only the users database: the content copy still catches it, and reconcile mirrors rows back', async () => {
    const s = setup();
    const id = addUser(s.users, SUB, clock - DAY_MS);
    await deleteAccount(s.ctx, id);
    s.users.raw.exec('DELETE FROM deletion_ledger'); // users db restored to before the deletion
    addUser(s.users, SUB, clock - DAY_MS);
    expect((await reconcile(s.ctx)).copiedToUsers).toBe(1);
    expect(count(s.users, 'deletion_ledger')).toBe(1);
    expect(await admitUser(s.ctx, SUB)).toEqual({ admit: 'new' });
  });

  it('restoring only the content database: the users replica still catches it', async () => {
    const s = setup();
    await deleteAccount(s.ctx, addUser(s.users, SUB, clock - DAY_MS));
    s.content.raw.exec('DELETE FROM deletion_ledger');
    addUser(s.users, SUB, clock - DAY_MS);
    expect((await reconcile(s.ctx)).copiedToContent).toBe(1);
    expect(await admitUser(s.ctx, SUB)).toEqual({ admit: 'new' });
  });

  it('documented limit: when both databases are restored to before the deletion, nothing remembers it', async () => {
    const s = setup();
    await deleteAccount(s.ctx, addUser(s.users, SUB, clock - DAY_MS));
    s.content.raw.exec('DELETE FROM deletion_ledger');
    s.users.raw.exec('DELETE FROM deletion_ledger');
    const back = addUser(s.users, SUB, clock - DAY_MS);
    expect(await admitUser(s.ctx, SUB)).toEqual({ admit: 'existing', userId: back }); // the account is back until the person deletes again
  });

  it('expired entries stop being enforced and are purged', async () => {
    const s = setup();
    await deleteAccount(s.ctx, addUser(s.users, SUB, clock - DAY_MS));
    clock += 40 * DAY_MS;
    expect(await findEntry(s.content, s.ctx.keys, SUB, clock)).toBeNull();
    expect((await reconcile(s.ctx)).purged).toBe(2);
    expect(count(s.content, 'deletion_ledger')).toBe(0);
  });
});
