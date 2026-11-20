import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduled } from '../src/cron';
import type { D1Binding } from '../src/db';
import { sqliteDb } from '../src/db-sqlite';
import { PURGE_BATCH, PURGE_MAX_BATCHES, lookupSession, purgeExpired } from '../src/auth/session';
import { sha256Hex } from '../src/auth/crypto';
import { authConfigFromEnv } from '../src/auth/config';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
afterEach(() => vi.restoreAllMocks());

function setup() {
  const users = sqliteDb(':memory:');
  users.raw.exec(readFileSync(new URL('../migrations/users/0001_users.sql', import.meta.url), 'utf8'));
  users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run('r', 'sub-1', NOW);
  const addSessions = (count: number, expiresAt: number, prefix: string) => {
    const insert = users.raw.prepare('INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, 1, ?, ?, ?)');
    users.raw.exec('BEGIN');
    for (let i = 0; i < count; i++) insert.run(`${prefix}${i}`, NOW - 30 * 24 * HOUR, NOW - 20 * 24 * HOUR, expiresAt);
    users.raw.exec('COMMIT');
  };
  const count = (table: string) => (users.raw.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;
  return { users, addSessions, count };
}

describe('scheduled purge of expired sessions and sign-in attempts', () => {
  it('deletes expired rows (boundary included) and keeps live ones', async () => {
    const s = setup();
    s.addSessions(3, NOW - HOUR, 'old');
    s.addSessions(2, NOW, 'edge');          // expires exactly now: already expired for lookups, so purgeable
    s.addSessions(4, NOW + HOUR, 'live');
    s.users.raw.prepare("INSERT INTO oauth_attempts (state_hash, nonce, code_verifier, next_path, intent, created_at, expires_at) VALUES ('a','n','v','/','login',?,?), ('b','n','v','/','login',?,?)").run(NOW - 2 * HOUR, NOW - HOUR, NOW, NOW + 600_000);
    expect(await purgeExpired(s.users, NOW)).toEqual({ sessions: 5, attempts: 1 });
    expect(s.count('sessions')).toBe(4);
    expect(s.count('oauth_attempts')).toBe(1);
    expect(await purgeExpired(s.users, NOW)).toEqual({ sessions: 0, attempts: 0 }); // idempotent
  });

  it('is bounded per run and finishes over later runs', async () => {
    const s = setup();
    const total = PURGE_BATCH * PURGE_MAX_BATCHES + 700;
    s.addSessions(total, NOW - HOUR, 'x');
    expect((await purgeExpired(s.users, NOW)).sessions).toBe(PURGE_BATCH * PURGE_MAX_BATCHES);
    expect(s.count('sessions')).toBe(700);
    expect((await purgeExpired(s.users, NOW)).sessions).toBe(700);
    expect(s.count('sessions')).toBe(0);
  });

  it('uses the expiry indexes, never a table scan', () => {
    const s = setup();
    const plan = (sql: string) => (s.users.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(NOW, PURGE_BATCH) as { detail: string }[]).map((r) => r.detail).join(' | ');
    expect(plan('DELETE FROM sessions WHERE id_hash IN (SELECT id_hash FROM sessions WHERE expires_at <= ? LIMIT ?)')).toContain('idx_sessions_expires');
    expect(plan('DELETE FROM oauth_attempts WHERE state_hash IN (SELECT state_hash FROM oauth_attempts WHERE expires_at <= ? LIMIT ?)')).toContain('idx_attempts_expires');
  });

  it('concurrent runs delete each row exactly once and neither fails', async () => {
    const s = setup();
    s.addSessions(1200, NOW - HOUR, 'c');
    s.addSessions(10, NOW + HOUR, 'live');
    const results = await Promise.all([purgeExpired(s.users, NOW), purgeExpired(s.users, NOW), purgeExpired(s.users, NOW)]);
    expect(results.reduce((n, r) => n + r.sessions, 0)).toBe(1200);
    expect(s.count('sessions')).toBe(10);
  });

  it('a database failure stops the purge, raises an alert, and does not stop the deletion work', async () => {
    const s = setup();
    s.addSessions(5, NOW - HOUR, 'old');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const seen: string[] = [];
    const flaky: D1Binding = {
      prepare: (sql) => ({ bind: (...values) => ({ sql, params: values }) }),
      batch: async (st) => {
        const { sql } = st[0] as { sql: string };
        seen.push(sql);
        if (/DELETE FROM sessions/.test(sql)) throw new Error('D1 unavailable');
        return (await s.users.batch(st as { sql: string; params: unknown[] }[])).map((results) => ({ results }));
      },
    };
    const points: { blobs: string[] }[] = [];
    const env = { DB: flaky, USERS_DB: flaky, AUTH_ENABLED: 'true', LEDGER_KEY_V1: 'k'.repeat(40), LEDGER_KEY_CURRENT: '1', TRAFFIC: { writeDataPoint: (p: { blobs: string[] }) => void points.push(p) } };
    await expect(scheduled(env, () => NOW)).resolves.toBeUndefined();
    expect(points.some((p) => p.blobs[1] === 'purge_failed')).toBe(true);
    expect(seen.some((sql) => /deletion_ledger|FROM users/.test(sql))).toBe(true); // reconcile still ran
    expect(s.count('sessions')).toBe(5); // nothing half-deleted
    // and once the database is back, the next run cleans up
    expect(await purgeExpired(s.users, NOW)).toMatchObject({ sessions: 5 });
  });

  it('does nothing while sign-in is off', async () => {
    const s = setup();
    s.addSessions(3, NOW - HOUR, 'old');
    const never: D1Binding = { prepare: () => { throw new Error('must not be used'); }, batch: async () => { throw new Error('must not be used'); } };
    await scheduled({ DB: never, USERS_DB: never, AUTH_ENABLED: 'false' }, () => NOW);
    expect(s.count('sessions')).toBe(3);
  });
});

describe('expired sessions stop authenticating immediately, with no cleanup involved', () => {
  it('rejects at the exact expiry instant while the row is still stored', async () => {
    const s = setup();
    const cfg = authConfigFromEnv({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: 'https://example.test' });
    const token = 'tok-expiry-test';
    const id = await sha256Hex(token);
    s.users.raw.prepare('INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, 1, ?, ?, ?)').run(id, NOW - HOUR, NOW, NOW + HOUR); // seen just now, so no sliding-expiry touch
    expect(await lookupSession(s.users, cfg, NOW, token)).not.toBeNull();
    expect(await lookupSession(s.users, cfg, NOW + HOUR - 1, token)).not.toBeNull();
    expect(await lookupSession(s.users, cfg, NOW + HOUR, token)).toBeNull();
    expect(await lookupSession(s.users, cfg, NOW + HOUR + 1, token)).toBeNull();
    expect(s.count('sessions')).toBe(1); // never purged, still rejected
  });
});

describe('operator files for sessions', () => {
  const sqlOf = (file: string) => readFileSync(new URL(`../ops/${file}`, import.meta.url), 'utf8').replace(/^--.*$/gm, '').trim();
  const twoPeople = () => {
    const s = setup();
    s.users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run('r2', 'sub-2', NOW);
    s.addSessions(2, NOW + HOUR, 'one');
    s.users.raw.prepare('INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, 2, ?, ?, ?)').run('two0', NOW, NOW, NOW + HOUR);
    return s;
  };

  it('sessions-status.sql reports what is waiting for the purge', () => {
    const s = twoPeople();
    s.users.raw.prepare("UPDATE sessions SET expires_at = 1 WHERE id_hash = 'one0'").run();
    expect(s.users.raw.prepare(sqlOf('sessions-status.sql')).get()).toMatchObject({ sessions: 3, waiting_for_purge: 1, people_signed_in: 2 });
  });

  it('revoke-sessions.sql signs out one person only and keeps their data', () => {
    const s = twoPeople();
    s.users.raw.prepare("INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at) VALUES (1, 'ai', 1, 'done', 1, 'opopop01', ?)").run(NOW);
    s.users.raw.exec(sqlOf('revoke-sessions.sql').replace('REPLACE-WITH-REFERENCE', 'r'));
    expect(s.count('sessions')).toBe(1);
    expect((s.users.raw.prepare('SELECT user_id FROM sessions').get() as { user_id: number }).user_id).toBe(2);
    expect(s.count('user_progress')).toBe(1);
  });

  it('revoke-all-sessions.sql signs everyone out and clears unfinished sign-ins, keeping accounts and progress', () => {
    const s = twoPeople();
    s.users.raw.prepare("INSERT INTO oauth_attempts (state_hash, nonce, code_verifier, next_path, intent, created_at, expires_at) VALUES ('a','n','v','/','login',?,?)").run(NOW, NOW + 600_000);
    s.users.raw.exec(sqlOf('revoke-all-sessions.sql'));
    expect([s.count('sessions'), s.count('oauth_attempts'), s.count('users')]).toEqual([0, 0, 2]);
  });
});
