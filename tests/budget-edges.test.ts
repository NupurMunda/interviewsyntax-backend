import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authConfigFromEnv } from '../src/auth/config';
import { createAuthApp } from '../src/auth/routes';
import { createSession } from '../src/auth/session';
import type { Db } from '../src/db';
import { sqliteDb } from '../src/db-sqlite';
import { deleteAccount, type Ctx } from '../src/deletion';
import { memoryRateLimiter } from '../src/rate-limit';
import { DERIVED_TABLES_SQL } from '../src/store/queries';
import { DAY_MS, correct, estimateDashboardRows, pruneBudget, reserveDashboard } from '../src/user/budget';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL, resetDashboardMemo } from '../src/user/queries';

// Permanent regression tests for the dashboard budget's edge cases: an estimate that is too low, a Worker that dies before it
// reconciles, UTC midnight, concurrent reservations, a budget that cannot be read, a malformed setting, and account deletion.
// Together they document that the budget is a SOFT cap (it can overshoot by what is in flight) that always fails closed.

const fixture = new URL('../fixtures/sample.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const sql = (p: string) => readFileSync(new URL(`../migrations/${p}`, import.meta.url), 'utf8');
const ORIGIN = 'https://example.test';
const KEY = 'k'.repeat(40);
const MIDNIGHT = Math.ceil(1_800_000_000_000 / DAY_MS) * DAY_MS; // a UTC day boundary
let clock = MIDNIGHT - 60_000;
let seq = 0;
beforeEach(() => { clock = MIDNIGHT - 60_000; resetDashboardMemo(); });
afterEach(() => vi.restoreAllMocks());

const EST3 = estimateDashboardRows(3);

function setup(o: { perCall?: number; env?: Record<string, string> } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'iw-edge-'));
  const file = join(d, 'c.db');
  copyFileSync(fixture, file);
  const raw = sqliteDb(file);
  raw.raw.exec(sql('content/0001_deletion_ledger.sql'));
  raw.raw.exec(DERIVED_TABLES_SQL);
  raw.raw.exec(`${CONTENT_TOTALS_DDL}; ${CONTENT_TOTALS_FILL};`);
  const users = sqliteDb(':memory:');
  users.raw.exec(sql('users/0001_users.sql'));
  const content: Db = o.perCall === undefined ? raw : {
    ...raw,
    metered: (report) => ({ run: async (q, p) => { report(o.perCall!); return raw.run(q, p); }, batch: async (s) => { report(o.perCall! * s.length); return raw.batch(s); } }),
  };
  const cfg = authConfigFromEnv({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: ORIGIN, ...o.env });
  const app = createAuthApp({
    users, content, keys: { current: 1, keys: { 1: KEY } }, cfg, rateLimiter: memoryRateLimiter(1_000_000), clientIp: () => '203.0.113.9',
    google: { fetch: (async () => { throw new Error('no google'); }) as typeof fetch, now: () => clock }, now: () => clock,
  });
  return { app, users, content, cfg };
}
type Env = ReturnType<typeof setup>;

async function person(e: Env, marked = 3) {
  const sub = `sub-${++seq}`;
  e.users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${sub}`, sub, clock);
  const id = Number((e.users.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub) as { id: number }).id);
  const token = await createSession(e.users, e.cfg, clock, id, 'Pat', 'pat@example.com');
  for (let q = 3; q < 3 + marked; q++) e.users.raw.prepare("INSERT INTO user_progress VALUES (?, 'company_dsa', ?, 'done', 1, 'seedseed', ?)").run(id, q, clock);
  return { id, headers: { cookie: `__Host-sid=${token}`, origin: ORIGIN } };
}
type P = Awaited<ReturnType<typeof person>>;
const dash = (e: Env, p: P) => e.app.request('/v1/me/dashboard', { headers: p.headers });
const rows = (e: Env) => e.users.raw.prepare('SELECT day, user_id, rows_read FROM dashboard_budget ORDER BY day, user_id').all() as { day: number; user_id: number; rows_read: number }[];
const day = (ms: number) => Math.floor(ms / DAY_MS);
const caps = (user: number, service = 1_000_000_000) => ({ user, service });

describe('the estimate', () => {
  it('is close to what the dashboard really read in the local measurements (light 25 marked, heavy 4,075 marked)', () => {
    const measured: [number, number][] = [[25, 1016], [2500, 9000], [4075, 23876]]; // scripts/bench.mjs, first view after a Worker starts (2,500: an interpolation, the largest account below the cap) (docs/FREE-TIER-PLAN.md)
    for (const [marked, actual] of measured) {
      const estimate = estimateDashboardRows(marked);
      expect(estimate).toBeGreaterThanOrEqual(actual);            // never below what was measured
      expect(estimate).toBeLessThanOrEqual(actual * 1.5);         // and not wildly above it
    }
  });
});

describe('a soft cap that always fails closed afterwards', () => {
  it('overshoot: when actual reads exceed the estimate the true-up is applied in full, and the next request is refused', async () => {
    const e = setup({ perCall: 100_000, env: { DASHBOARD_USER_DAILY_ROWS: '7000' } });   // above one estimate, far below one real view
    const p = await person(e);
    expect((await dash(e, p)).status).toBe(200);
    const charged = rows(e).find((r) => r.user_id === p.id)!.rows_read;
    expect(charged).toBeGreaterThan(7000);                                                // passed the cap by the overage ...
    expect(rows(e).find((r) => r.user_id === 0)!.rows_read).toBe(charged);                // ... which the service total reflects too
    expect((await dash(e, p)).status).toBe(429);                                           // ... and nothing more is let through
  });

  it('a Worker that dies before reconciling leaves only the estimate, until its UTC day ends', async () => {
    const e = setup({ env: { DASHBOARD_USER_DAILY_ROWS: '2000' } });
    const p = await person(e);
    await reserveDashboard(e.users, p.id, clock, EST3, caps(2000));                       // "crash": no correct() ever runs
    expect(rows(e).find((r) => r.user_id === p.id)!.rows_read).toBe(EST3);
    expect((await dash(e, p)).status).toBe(429);                                           // it counts for the rest of that day (fails closed)
    clock = MIDNIGHT + 1000;
    expect((await dash(e, p)).status).toBe(200);                                           // and never carries into the next one
  });

  it('a Worker that dies between the person reservation and the service reservation over-charges only that person, for one day', async () => {
    const e = setup();
    const p = await person(e);
    const failingService: Db = { ...e.users, run: async (q, params) => { if (Array.isArray(params) && params[1] === 0) throw new Error('boom'); return e.users.run(q, params); } };
    await expect(reserveDashboard(failingService, p.id, clock, EST3, caps(1_000_000))).rejects.toThrow('boom');
    expect(rows(e).find((r) => r.user_id === p.id)?.rows_read ?? 0).toBe(0);              // the person's share is given back when it can be
    expect(rows(e).find((r) => r.user_id === 0)).toBeUndefined();                         // and the service row was never charged
  });

  it('requests crossing UTC midnight are corrected on the day they reserved, and the new day starts clean', async () => {
    const e = setup();
    const p = await person(e);
    clock = MIDNIGHT - 1000;
    const before = await reserveDashboard(e.users, p.id, clock, 500, caps(1_000_000));
    clock = MIDNIGHT + 1000;                                                              // midnight passes while the request runs
    await correct(e.users, before, 800);
    const after = await reserveDashboard(e.users, p.id, clock, 100, caps(1_000_000));
    expect(after.day).toBe(before.day + 1);
    expect(rows(e)).toEqual([
      { day: day(MIDNIGHT - 1000), user_id: 0, rows_read: 800 }, { day: day(MIDNIGHT - 1000), user_id: p.id, rows_read: 800 },
      { day: day(MIDNIGHT + 1000), user_id: 0, rows_read: 100 }, { day: day(MIDNIGHT + 1000), user_id: p.id, rows_read: 100 },
    ]);
  });

  it('concurrent reservations on both sides of the daily reset are limited per day and do not affect each other', async () => {
    const e = setup();
    const p = await person(e);
    const cap = caps(3 * 1000, 3 * 1000);                                                 // exactly three reservations of 1,000 fit per day
    const attempt = (at: number) => reserveDashboard(e.users, p.id, at, 1000, cap).then(() => true, () => false);
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => attempt(MIDNIGHT - 100)),
      ...Array.from({ length: 8 }, () => attempt(MIDNIGHT + 100)),
    ]);
    expect(results.slice(0, 8).filter(Boolean)).toHaveLength(3);
    expect(results.slice(8).filter(Boolean)).toHaveLength(3);
    for (const r of rows(e)) expect(r.rows_read).toBe(3000);                              // each day exactly full, none over, both service and person
    expect(rows(e)).toHaveLength(4);
  });
});

describe('when the budget cannot be used', () => {
  it('a missing budget table makes only the dashboard unavailable', async () => {
    const e = setup();
    const p = await person(e);
    e.users.raw.exec('DROP TABLE dashboard_budget');
    const failing = await dash(e, p);
    expect(failing.status).toBeGreaterThanOrEqual(500);                                   // refused, never served unmetered
    expect(failing.headers.get('cache-control')).toBe('private, no-store');
    const write = await e.app.request('/v1/me/progress', { method: 'PUT', headers: { ...p.headers, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'ai', id: 1, status: 'done', baseRev: 0, opId: 'edge-op-0001' }) });
    expect(write.status).toBe(200);
    expect((await e.app.request('/v1/me/progress', { headers: p.headers })).status).toBe(200);
    expect((await e.app.request('/v1/me', { headers: p.headers })).status).toBe(200);
    expect((await e.app.request('/v1/auth/logout', { method: 'POST', headers: p.headers })).status).toBe(200);
  });

  it('a malformed budget setting disables the dashboard only (503), not sign-in, sync or logout', async () => {
    for (const bad of ['abc', '12.5', '-5', '999', '99999999999']) {
      const e = setup({ env: { DASHBOARD_USER_DAILY_ROWS: bad } });
      expect(e.cfg.dashboardUserDailyRows).toBeNull();
      const p = await person(e);
      const res = await dash(e, p);
      expect(res.status).toBe(503);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('unavailable');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(rows(e)).toEqual([]);                                                        // nothing was reserved or read
      const write = await e.app.request('/v1/me/progress', { method: 'PUT', headers: { ...p.headers, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'ai', id: 1, status: 'done', baseRev: 0, opId: 'edge-op-0002' }) });
      expect(write.status).toBe(200);
      expect((await e.app.request('/v1/me', { headers: p.headers })).status).toBe(200);
      expect((await e.app.request('/v1/auth/logout', { method: 'POST', headers: p.headers })).status).toBe(200);
    }
    expect(authConfigFromEnv({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: ORIGIN, DASHBOARD_GLOBAL_DAILY_ROWS: 'x' }).dashboardGlobalDailyRows).toBeNull();
  });

  it('an exhausted budget never blocks writes, the list, companies or logout', async () => {
    const e = setup({ perCall: 100_000, env: { DASHBOARD_USER_DAILY_ROWS: '7000' } });
    const p = await person(e);
    expect((await dash(e, p)).status).toBe(200);
    expect((await dash(e, p)).status).toBe(429);
    const write = await e.app.request('/v1/me/progress', { method: 'PUT', headers: { ...p.headers, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'ai', id: 1, status: 'done', baseRev: 0, opId: 'edge-op-0003' }) });
    expect(write.status).toBe(200);
    expect((await e.app.request('/v1/me/progress', { headers: p.headers })).status).toBe(200);
    expect((await e.app.request('/v1/me/companies', { headers: p.headers })).status).toBe(200);
    expect((await e.app.request('/v1/auth/logout', { method: 'POST', headers: p.headers })).status).toBe(200);
  });
});

describe('account deletion and the budget rows', () => {
  function world() {
    const users = sqliteDb(':memory:');
    const content = sqliteDb(':memory:');
    users.raw.exec(sql('users/0001_users.sql'));
    content.raw.exec(sql('content/0001_deletion_ledger.sql'));
    const add = (sub: string) => {
      users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${sub}`, sub, clock);
      return Number((users.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub) as { id: number }).id);
    };
    const [a, b] = [add('sub-a'), add('sub-b')];
    const d = day(clock);
    const put = users.raw.prepare('INSERT INTO dashboard_budget (day, user_id, rows_read) VALUES (?, ?, ?)');
    for (const [dd, id, n] of [[d, 0, 900], [d, a, 500], [d - 1, a, 300], [d, b, 400]] as const) put.run(dd, id, n);
    const ctx = (db: Db = users): Ctx => ({ users: db, content, keys: { current: 1, keys: { 1: KEY } }, now: () => clock });
    return { users, content, a, b, ctx };
  }
  const left = (users: ReturnType<typeof sqliteDb>) => users.raw.prepare('SELECT user_id, rows_read FROM dashboard_budget ORDER BY user_id, day').all() as { user_id: number; rows_read: number }[];

  it('deleting an account removes that account\'s budget rows, and only those (the service row and others stay)', async () => {
    const w = world();
    expect(await deleteAccount(w.ctx(), w.a)).toEqual({ state: 'complete' });
    expect(left(w.users)).toEqual([{ user_id: 0, rows_read: 900 }, { user_id: w.b, rows_read: 400 }]);
  });

  it('is idempotent: deleting again changes nothing and is not an error', async () => {
    const w = world();
    await deleteAccount(w.ctx(), w.a);
    expect(await deleteAccount(w.ctx(), w.a)).toEqual({ state: 'not_found' });
    expect(left(w.users)).toHaveLength(2);
  });

  it('if the budget cleanup fails the deletion still completes, and the nightly cleanup removes what was left', async () => {
    const w = world();
    const broken: Db = { ...w.users, run: async (q, p) => { if (/dashboard_budget/.test(q)) throw new Error('budget table unavailable'); return w.users.run(q, p); } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await deleteAccount(w.ctx(broken), w.a)).toEqual({ state: 'complete' });       // the person is gone regardless
    expect(w.users.raw.prepare('SELECT COUNT(*) n FROM users WHERE id = ?').get(w.a)).toEqual({ n: 0 });
    expect(left(w.users).filter((r) => r.user_id === w.a)).toHaveLength(2);               // ... their counters are still there
    expect(log.mock.calls.some((c) => String(c[0]).includes('budget_cleanup_failed'))).toBe(true);
    // The scheduled cleanup (retry): removes rows of accounts that no longer exist, never the service row or other people's.
    expect(await pruneBudget(w.users, clock)).toBe(2);
    expect(left(w.users)).toEqual([{ user_id: 0, rows_read: 900 }, { user_id: w.b, rows_read: 400 }]);
    expect(await pruneBudget(w.users, clock)).toBe(0);                                    // and repeating it is harmless
  });
});
