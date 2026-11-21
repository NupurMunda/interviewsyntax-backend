import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { authConfigFromEnv } from '../src/auth/config';
import { createAuthApp } from '../src/auth/routes';
import { createSession, lookupSession } from '../src/auth/session';
import { scheduled } from '../src/cron';
import { growthQueries } from '../src/dashboard';
import type { Db } from '../src/db';
import { sqliteDb } from '../src/db-sqlite';
import { deleteAccount } from '../src/deletion';
import { memoryRateLimiter } from '../src/rate-limit';
import { DERIVED_TABLES_SQL } from '../src/store/queries';
import { sqliteStore } from '../src/store/sqlite';
import { looksAutomated, type TrafficPoint } from '../src/traffic';
import { createUser, RETENTION_DAYS, rollupActivity, ROLLUP_MAX_DAYS } from '../src/user/activity';
import { DAY_MS } from '../src/user/budget';
import { userMetrics } from '../src/user/metrics';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL, resetDashboardMemo } from '../src/user/queries';

// The founder's analytics: what is recorded for registered people, how it is counted, folded after 13 months, removed with an
// account, and reported (aggregates only, behind the admin password).

const sql = (p: string) => readFileSync(new URL(`../migrations/${p}`, import.meta.url), 'utf8');
const fixture = new URL('../fixtures/sample.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const ORIGIN = 'https://interviewsyntax.example';
const KEY = 'k'.repeat(40);
// Wednesday 2026-11-18, midday UTC. The expected numbers below are worked out by hand from this date.
const NOW = Date.UTC(2026, 10, 18, 12);
const T = Math.floor(NOW / DAY_MS);
let clock = NOW;
let n = 0;
beforeEach(() => { clock = NOW; resetDashboardMemo(); });
afterEach(() => vi.restoreAllMocks());

function setup(o: { traffic?: { write(p: TrafficPoint): void } } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'iw-analytics-'));
  copyFileSync(fixture, join(d, 'c.db'));
  const content = sqliteDb(join(d, 'c.db'));
  content.raw.exec(sql('content/0001_deletion_ledger.sql'));
  content.raw.exec(DERIVED_TABLES_SQL);
  content.raw.exec(`${CONTENT_TOTALS_DDL}; ${CONTENT_TOTALS_FILL};`);
  const users = sqliteDb(join(d, 'u.db'));
  users.raw.exec(sql('users/0001_users.sql'));
  const cfg = authConfigFromEnv({ GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: ORIGIN });
  const app = createAuthApp({
    users, content, keys: { current: 1, keys: { 1: KEY } }, cfg, rateLimiter: memoryRateLimiter(1_000_000), clientIp: () => '203.0.113.9',
    google: { fetch: (async () => { throw new Error('no google'); }) as typeof fetch, now: () => clock }, now: () => clock, traffic: o.traffic,
  });
  return { app, users, content, cfg };
}
type Env = ReturnType<typeof setup>;

async function person(e: Env) {
  const sub = `sub-${++n}`;
  e.users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${sub}`, sub, clock);
  const id = Number((e.users.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub) as { id: number }).id);
  const token = await createSession(e.users, e.cfg, clock, id, 'Pat', 'pat@example.com');
  return { id, token, cookie: `__Host-sid=${token}` };
}
type P = Awaited<ReturnType<typeof person>>;
const call = (e: Env, method: string, path: string, p: P, body?: unknown) =>
  e.app.request(`/v1/me${path}`, {
    method, headers: { cookie: p.cookie, ...(method !== 'GET' ? { origin: ORIGIN, 'content-type': 'application/json' } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const op = () => `op-${++n}-${Math.random().toString(36).slice(2, 10)}`;
const mark = (e: Env, p: P, id: number, status: string, baseRev = 0, opId = op()) =>
  call(e, 'PUT', '/progress', p, { type: 'company_dsa', id, status, baseRev, opId });
const activity = (e: Env, userId?: number) =>
  e.users.raw.prepare(`SELECT day, user_id, marks_done AS done, marks_revisit AS revisit, companies_tracked AS tracked, dashboard_opens AS dash FROM user_activity ${userId === undefined ? '' : `WHERE user_id = ${userId}`} ORDER BY day, user_id`).all() as
    { day: number; user_id: number; done: number; revisit: number; tracked: number; dash: number }[];

describe('what is recorded for a signed-in person', () => {
  it('signing in makes them active that day, once, with all counters at zero', async () => {
    const e = setup();
    const p = await person(e);
    expect(activity(e, p.id)).toEqual([{ day: T, user_id: p.id, done: 0, revisit: 0, tracked: 0, dash: 0 }]);
  });

  it('counts marks, tracked companies and dashboard opens, in one row per person per day', async () => {
    const e = setup();
    const p = await person(e);
    expect((await mark(e, p, 3, 'done')).status).toBe(200);
    expect((await mark(e, p, 4, 'revisit')).status).toBe(200);
    expect((await call(e, 'PUT', '/companies/acme', p, { tracked: true, baseRev: 0, opId: op() })).status).toBe(200);
    expect((await call(e, 'GET', '/dashboard', p)).status).toBe(200);
    expect((await call(e, 'GET', '/dashboard', p)).status).toBe(200);
    expect(activity(e, p.id)).toEqual([{ day: T, user_id: p.id, done: 1, revisit: 1, tracked: 1, dash: 2 }]);
  });

  it('does not count a retry, a conflict, a reset to Not Started or un-tracking a company', async () => {
    const e = setup();
    const p = await person(e);
    const retried = op();
    await mark(e, p, 3, 'done', 0, retried);
    expect((await mark(e, p, 3, 'done', 0, retried)).status).toBe(200);          // the same write again: a duplicate
    expect((await mark(e, p, 3, 'revisit', 0)).status).toBe(409);                 // stale: a conflict
    expect((await mark(e, p, 3, 'none', 1)).status).toBe(200);                    // reset
    await call(e, 'PUT', '/companies/acme', p, { tracked: true, baseRev: 0, opId: op() });
    await call(e, 'PUT', '/companies/acme', p, { tracked: false, baseRev: 1, opId: op() });
    expect(activity(e, p.id)).toEqual([{ day: T, user_id: p.id, done: 1, revisit: 0, tracked: 1, dash: 0 }]);
  });

  it('records the first signed-in request of a new UTC day, but only once, and also across midnight inside the touch window', async () => {
    const e = setup();
    const p = await person(e);
    clock = (T + 1) * DAY_MS - 60_000;                                          // 23:59 on the first day
    await call(e, 'GET', '/progress', p);
    clock = (T + 1) * DAY_MS + 60_000;                                          // two minutes later: after midnight, well inside the one-hour touch window
    await call(e, 'GET', '/progress', p);
    await call(e, 'GET', '/progress', p);
    await call(e, 'GET', '/companies', p);
    expect(activity(e, p.id).map((r) => r.day)).toEqual([T, T + 1]);
  });

  it('never breaks sign-in, writes, reads or the dashboard when the activity table is missing', async () => {
    const e = setup();
    e.users.raw.exec('DROP TABLE user_activity');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const p = await person(e);                                                  // createSession still succeeds
    expect((await mark(e, p, 3, 'done')).status).toBe(200);
    expect((await call(e, 'PUT', '/companies/acme', p, { tracked: true, baseRev: 0, opId: op() })).status).toBe(200);
    expect((await call(e, 'GET', '/dashboard', p)).status).toBe(200);
    clock += 2 * DAY_MS;
    expect((await call(e, 'GET', '/progress', p)).status).toBe(200);
    expect(await lookupSession(e.users, e.cfg, clock, p.token)).not.toBeNull();
  });
});

describe('registrations', () => {
  it('count once per created account, even when the same person is created twice', async () => {
    const e = setup();
    await createUser(e.users, 'ref-a', 'google-sub-a', clock);
    await createUser(e.users, 'ref-b', 'google-sub-a', clock + 1);            // a duplicate or racing callback for the same Google account
    await createUser(e.users, 'ref-c', 'google-sub-c', clock + 2);
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
    expect(e.users.raw.prepare('SELECT day, registrations FROM activity_daily').all()).toEqual([{ day: T, registrations: 2 }]);
  });

  it('still create the account when the counting table is unavailable', async () => {
    const e = setup();
    e.users.raw.exec('DROP TABLE activity_daily');
    await createUser(e.users, 'ref-a', 'google-sub-a', clock);
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });
});

describe('account deletion', () => {
  it("removes the person's activity records, keeps everyone else's, and keeps the anonymous registration count", async () => {
    const e = setup();
    await createUser(e.users, 'ref-x', 'google-sub-x', clock);
    const gone = await person(e);
    const kept = await person(e);
    await mark(e, gone, 3, 'done');
    await mark(e, kept, 3, 'done');
    expect(activity(e, gone.id)).toHaveLength(1);
    const ctx = { users: e.users, content: e.content, keys: { current: 1, keys: { 1: KEY } }, now: () => clock };
    expect((await deleteAccount(ctx, gone.id)).state).toBe('complete');
    expect(activity(e, gone.id)).toEqual([]);
    expect(activity(e, kept.id)).toHaveLength(1);
    expect(e.users.raw.prepare('SELECT SUM(registrations) AS n FROM activity_daily').get()).toEqual({ n: 1 });
  });
});

describe('13-month retention', () => {
  const insert = (e: Env, day: number, userId: number, done = 0, dash = 0) =>
    e.users.raw.prepare('INSERT INTO user_activity (day, user_id, marks_done, dashboard_opens) VALUES (?, ?, ?, ?)').run(day, userId, done, dash);
  const make = (e: Env, count: number) => {
    for (let i = 1; i <= count; i++) e.users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`r${i}`, `s${i}`, NOW);
  };

  it('folds days older than 13 months into anonymous totals, deletes their per-person rows and leaves newer days alone', async () => {
    const e = setup();
    make(e, 3);
    const old = T - RETENTION_DAYS - 5;
    insert(e, old, 1, 2, 1); insert(e, old, 2, 3, 0); insert(e, old, 3, 0, 4);
    insert(e, T - RETENTION_DAYS + 1, 1, 9);                                   // inside the retention period
    e.users.raw.prepare('INSERT INTO activity_daily (day, registrations) VALUES (?, 7)').run(old);
    expect(await rollupActivity(e.users, NOW)).toBe(1);
    expect(e.users.raw.prepare('SELECT * FROM activity_daily WHERE day = ?').get(old)).toEqual({
      day: old, registrations: 7, active_users: 3, marks_done: 5, marks_revisit: 0, companies_tracked: 0, dashboard_opens: 5, dashboard_users: 2,
    });
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM user_activity WHERE day = ?').get(old)).toEqual({ n: 0 });
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM user_activity').get()).toEqual({ n: 1 });
    expect(await rollupActivity(e.users, NOW)).toBe(0);                          // nothing left to fold; safe to repeat
  });

  it('works through a backlog a few days per run', async () => {
    const e = setup();
    make(e, 1);
    for (let i = 0; i < ROLLUP_MAX_DAYS + 2; i++) insert(e, T - RETENTION_DAYS - 100 + i, 1, 1);
    expect(await rollupActivity(e.users, NOW)).toBe(ROLLUP_MAX_DAYS);
    expect(await rollupActivity(e.users, NOW)).toBe(2);
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM activity_daily').get()).toEqual({ n: ROLLUP_MAX_DAYS + 2 });
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM user_activity').get()).toEqual({ n: 0 });
  });

  it('is run by the scheduled job, and a failure there never stops the rest of it', async () => {
    const e = setup();
    make(e, 1);
    insert(e, T - RETENTION_DAYS - 3, 1, 1);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const env = { DB: e.content as never, USERS_DB: undefined, AUTH_ENABLED: 'true', LEDGER_KEY_V1: KEY, LEDGER_KEY_CURRENT: '1' };
    // The cron talks to D1 bindings; wrap the sqlite databases as the minimum D1 surface it uses.
    const d1 = (db: ReturnType<typeof sqliteDb>) => ({
      prepare: (q: string) => ({ bind: (...p: unknown[]) => ({ q, p }) }),
      batch: async (st: { q: string; p: unknown[] }[]) => Promise.all(st.map(async ({ q, p }) => ({ results: await db.run(q, p) }))),
    });
    await scheduled({ ...env, DB: d1(e.content) as never, USERS_DB: d1(e.users) as never }, () => NOW);
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM user_activity').get()).toEqual({ n: 0 });
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM activity_daily').get()).toEqual({ n: 1 });
  });
});

// ---- the report ----

// Seeded by hand so every number below can be checked on paper. T is Wednesday 2026-11-18.
function seedReport(e: Env) {
  const db = e.users.raw;
  const user = (name: string, created: number) => {
    db.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${name}`, `sub-${name}`, created * DAY_MS + 3_600_000);
    return Number((db.prepare('SELECT id FROM users WHERE google_sub = ?').get(`sub-${name}`) as { id: number }).id);
  };
  const act = (id: number, days: number[], c: { done?: number; revisit?: number; tracked?: number; dash?: number } = {}, countOn?: number) => {
    for (const d of days) {
      const withCounts = d === countOn;
      db.prepare('INSERT INTO user_activity (day, user_id, marks_done, marks_revisit, companies_tracked, dashboard_opens) VALUES (?, ?, ?, ?, ?, ?)')
        .run(T + d, id, withCounts ? c.done ?? 0 : 0, withCounts ? c.revisit ?? 0 : 0, withCounts ? c.tracked ?? 0 : 0, withCounts ? c.dash ?? 0 : 0);
    }
  };
  const [u1, u2, u3, u4] = ['u1', 'u2', 'u3', 'u4'].map((s) => user(s, T - 10));  // Sunday 8 Nov
  const [u5, u6] = ['u5', 'u6'].map((s) => user(s, T - 2));                          // Monday 16 Nov
  const u7 = user('u7', T - 40);                                                      // Friday 9 Oct
  act(u1, [-10, -9, -3, -1], { done: 2, revisit: 1 }, -3);
  act(u2, [-10, -9], { dash: 2 }, -9);
  act(u3, [-10, -3]);
  act(u4, [-10]);
  act(u5, [-2, -1, 0], { done: 1, tracked: 1, dash: 1 }, 0);
  act(u6, [-2]);
  act(u7, [-40, -10, -3]);
  const reg = db.prepare('INSERT INTO activity_daily (day, registrations) VALUES (?, ?)');
  reg.run(T - 40, 2); reg.run(T - 10, 4); reg.run(T - 2, 2);                          // 2 on 9 Oct: u7 and one account that was deleted since
}

describe('the account report', () => {
  it('computes registrations, active users, returning users, retention, usage and cohorts', async () => {
    const e = setup();
    seedReport(e);
    const m = await userMetrics(e.users, NOW);

    expect(m.today).toBe('2026-11-18');
    expect(m.registrations).toMatchObject({ total: 8, currentAccounts: 7, deleted: 1, today: 0, last7: 2, last30: 6 });
    expect(m.registrations.perDay.find((d) => d.day === '2026-11-08')?.n).toBe(4);
    expect(m.registrations.perWeek.slice(-3)).toEqual([{ day: 'week of 2026-10-05', n: 2 }, { day: 'week of 2026-11-02', n: 4 }, { day: 'week of 2026-11-16', n: 2 }]);
    expect(m.registrations.perMonth).toEqual([{ day: '2026-10', n: 2 }, { day: '2026-11', n: 6 }]);

    expect(m.active).toMatchObject({ dauToday: 1, dauYesterday: 2, wau: 5, mau: 7 });
    expect(m.active.series.find((d) => d.day === '2026-11-08')?.dau).toBe(5);
    expect(m.returning).toEqual({ last7: 3, last30: 1 });

    expect(m.retention.d1).toEqual({ eligible: 7, retained: 3, rate: 42.9 });
    expect(m.retention.d7).toEqual({ eligible: 5, retained: 2, rate: 40 });
    expect(m.retention.d30).toEqual({ eligible: 1, retained: 1, rate: 100 });

    expect(m.usage.last7).toEqual({ markedDone: 3, markedRevisit: 1, companiesTracked: 1, dashboardOpens: 1, dashboardUsers: 1 });
    expect(m.usage.last30).toEqual({ markedDone: 3, markedRevisit: 1, companiesTracked: 1, dashboardOpens: 3, dashboardUsers: 2 });

    expect(m.cohorts.weekly).toEqual([
      { cohort: 'week of 2026-10-05', size: 1, active: [100, 0, 0, 0, 100] },
      { cohort: 'week of 2026-11-02', size: 4, active: [100, 75, 25] },
      { cohort: 'week of 2026-11-16', size: 2, active: [100] },
    ]);
    expect(m.cohorts.monthly).toEqual([{ cohort: '2026-10', size: 1, active: [100, 100] }, { cohort: '2026-11', size: 6, active: [100] }]);
  });

  it('contains no identity, no progress and nothing about any one person', async () => {
    const e = setup();
    seedReport(e);
    e.users.raw.prepare("INSERT INTO sessions (id_hash, user_id, name, email, created_at, last_seen_at, expires_at) VALUES ('h', 1, 'Ada Lovelace', 'ada@example.com', ?, ?, ?)").run(NOW, NOW, NOW + DAY_MS);
    e.users.raw.prepare("INSERT INTO user_progress VALUES (1, 'company_dsa', 4242, 'done', 1, 'opopopop', ?)").run(NOW);
    const text = JSON.stringify(await userMetrics(e.users, NOW));
    for (const secret of ['ref-', 'sub-', '@', 'Ada', 'ada', '4242', 'user_id', 'google', 'email', 'name"']) expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
  });

  it('is a fixed number of database calls however many people there are, and reads nothing on an empty database', async () => {
    const small = setup();
    const empty = await userMetrics(small.users, NOW);
    expect(empty.registrations.total).toBe(0);
    expect(empty.retention.d1.rate).toBeNull();
    const calls = (db: Db) => { let c = 0; return { db: { ...db, run: (...a: Parameters<Db['run']>) => { c++; return db.run(...a); } } as Db, count: () => c }; };
    const a = calls(small.users);
    await userMetrics(a.db, NOW);
    const big = setup();
    seedReport(big);
    const b = calls(big.users);
    await userMetrics(b.db, NOW);
    expect(b.count()).toBe(a.count());
    expect(a.count()).toBeLessThanOrEqual(16);
  });

  it('leaves out accounts that are being deleted', async () => {
    const e = setup();
    seedReport(e);
    e.users.raw.prepare("UPDATE users SET deleting_at = ? WHERE google_sub = 'sub-u1'").run(NOW);
    const m = await userMetrics(e.users, NOW);
    expect(m.registrations.currentAccounts).toBe(6);
    expect(m.cohorts.weekly.find((c) => c.cohort === 'week of 2026-11-02')?.size).toBe(3);
  });
});

describe('the founder-only report routes', () => {
  const base = { allowedOrigin: 'http://localhost:5173', rateLimiter: memoryRateLimiter(1_000_000), clientIp: () => '203.0.113.7' };
  const auth = (password: string) => ({ authorization: `Basic ${btoa(`admin:${password}`)}` });
  const seen: string[] = [];
  const analytics = {
    accountId: 'acc', token: 'tok',
    fetchImpl: (async (_url: string, init: RequestInit) => {
      const q = String(init.body);
      seen.push(q);
      if (q.includes("blob1 = 'auth'")) return Response.json({ data: [{ step: 'start', n: 10 }, { step: 'complete', n: 6 }, { step: 'new', n: 4 }, { step: 'cancelled', n: 3 }, { step: 'failed', n: 1 }] });
      if (q.includes('AS visitors')) return Response.json({ data: [{ day: '2026-11-17 00:00:00', visitors: 40 }, { day: '2026-11-18 00:00:00', visitors: 25 }] });
      if (q.includes("blob1 = 'bot'")) return Response.json({ data: [{ n: 12 }] });
      return Response.json({ data: [] });
    }) as unknown as typeof fetch,
  };
  const app = (admin: object | undefined, e = setup()) => { seedReport(e); return { a: createApp(sqliteStore(fixture), { ...base, apiKey: 'api-key', admin: admin as never }), e }; };
  const make = (extra: object = {}) => { const e = setup(); seedReport(e); return createApp(sqliteStore(fixture), { ...base, apiKey: 'api-key', admin: { password: 's3cret', analytics, users: e.users, ...extra } }); };
  beforeEach(() => { seen.length = 0; vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
  afterEach(() => vi.useRealTimers());

  it('do not exist without a password, or without the users database, and ask for the password otherwise', async () => {
    expect((await app(undefined).a.request('/admin/users')).status).toBe(404);
    const noUsers = createApp(sqliteStore(fixture), { ...base, admin: { password: 's3cret', analytics } });
    expect((await noUsers.request('/admin/users', { headers: auth('s3cret') })).status).toBe(404);
    const a = make();
    for (const path of ['/admin/users', '/admin/users.json']) {
      expect((await a.request(path)).status).toBe(401);
      expect((await a.request(path, { headers: auth('wrong') })).status).toBe(401);
      expect((await a.request(path, { headers: { 'x-api-key': 'api-key' } })).status).toBe(401);
    }
  });

  it('show the page and the JSON to the founder, privately and without any identity', async () => {
    const a = make();
    const page = await a.request('/admin/users?days=30', { headers: auth('s3cret') });
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('x-robots-tag')).toBe('noindex');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await page.text();
    for (const text of ['InterviewSyntax people', 'Registered accounts, ever', 'Sign-in funnel', '60%', 'Day 7', 'Weekly cohorts', 'Definitions', '12 automated hits']) expect(html).toContain(text);
    for (const secret of ['ref-u', 'sub-u', 'pat@', '@example']) expect(html).not.toContain(secret);

    const json = await (await a.request('/admin/users.json', { headers: auth('s3cret') })).json() as { metrics: { registrations: { total: number } }; anonymous: { funnel: Record<string, number>; bots: number } };
    expect(json.metrics.registrations.total).toBe(8);
    expect(json.anonymous.funnel).toMatchObject({ start: 10, complete: 6 });
    expect(json.anonymous.bots).toBe(12);
    expect(JSON.stringify(json)).not.toMatch(/sub-u|ref-u|@/);
  });

  it('read the users database at most once every five minutes and validate the period', async () => {
    const e = setup(); seedReport(e);
    let reads = 0;
    const users: Db = { ...e.users, run: (...args) => { reads++; return e.users.run(...args); }, batch: e.users.batch };
    const a = createApp(sqliteStore(fixture), { ...base, admin: { password: 's3cret', analytics, users } });
    await a.request('/admin/users', { headers: auth('s3cret') });
    const first = reads;
    expect(first).toBeGreaterThan(0);
    await a.request('/admin/users.json', { headers: auth('s3cret') });
    expect(reads).toBe(first);
    vi.setSystemTime(NOW + 301_000);
    await a.request('/admin/users', { headers: auth('s3cret') });
    expect(reads).toBe(first * 2);
    expect((await a.request('/admin/users?days=500', { headers: auth('s3cret') })).status).toBe(400);
  });

  it('still show the account numbers when Analytics Engine is unavailable, and say so', async () => {
    const down = { accountId: 'acc', token: 'tok', fetchImpl: (async () => new Response('no', { status: 500 })) as unknown as typeof fetch };
    const html = await (await make({ analytics: down }).request('/admin/users', { headers: auth('s3cret') })).text();
    expect(html).toContain('Some panels could not be loaded');
    expect(html).toContain('Registered accounts, ever');
  });

  it("are not counted as the API's own traffic", async () => {
    const points: TrafficPoint[] = [];
    const e = setup(); seedReport(e);
    const a = createApp(sqliteStore(fixture), { ...base, traffic: { write: (p) => void points.push(p) }, admin: { password: 's3cret', analytics, users: e.users } });
    await a.request('/admin/users', { headers: auth('s3cret') });
    await a.request('/admin/users.json', { headers: auth('s3cret') });
    expect(points).toEqual([]);
  });

  it('use only the documented Analytics Engine queries, all anonymous', () => {
    const queries = Object.values(growthQueries(30)).join('\n');
    expect(queries).toContain("blob1 = 'auth'");
    expect(queries).not.toMatch(/blob7|email|user/i);
  });
});

describe('automated traffic is set aside', () => {
  const base = { allowedOrigin: 'http://localhost:5173', rateLimiter: memoryRateLimiter(1_000_000), clientIp: () => '203.0.113.7' };
  const BROWSERS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
    'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0.0.0 Mobile Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  ];
  const BOTS = [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Mozilla/5.0 (compatible; bingbot/2.0)', 'python-requests/2.31.0', 'curl/8.4.0',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/130.0.0.0 Safari/537.36', 'node-fetch/1.0', 'UptimeRobot/2.0',
    'Mozilla/5.0 (Linux; Android 11) Chrome/119 Mobile Safari/537.36 Chrome-Lighthouse', 'Slackbot-LinkExpanding 1.0',
  ];

  it('recognises common crawlers and tools, and none of the common browsers', () => {
    for (const ua of BROWSERS) expect(looksAutomated(ua), ua).toBe(false);
    for (const ua of BOTS) expect(looksAutomated(ua), ua).toBe(true);
    expect([looksAutomated(undefined), looksAutomated('')]).toEqual([false, false]); // unknown is not assumed to be a bot
  });

  it("counts a recognised bot's ping apart, never as a visitor, and counts a person's normally (behind the proxy)", async () => {
    const points: TrafficPoint[] = [];
    const a = createApp(sqliteStore(fixture), { ...base, apiKey: 'api-key', traffic: { write: (p) => void points.push(p) } });
    const ping = (ua?: string) => a.request('/v1/ping?kind=view&page=home', { headers: { 'x-api-key': 'api-key', ...(ua ? { 'x-client-ua': ua } : {}) } });
    expect((await ping(BOTS[0])).status).toBe(200);
    expect((await ping(BROWSERS[0])).status).toBe(200);
    expect((await ping()).status).toBe(200);
    const kinds = points.filter((p) => p.blobs[0] !== 'request').map((p) => p.blobs[0]);
    expect(kinds).toEqual(['bot', 'track', 'track']);
    expect(points.find((p) => p.blobs[0] === 'bot')!.blobs.join('')).toBe('botping');   // no visitor hash, nothing else
  });

  it('writes ONE analytics point per successful ping (not a request point as well), and still records a failed ping and every other request', async () => {
    const points: TrafficPoint[] = [];
    const a = createApp(sqliteStore(fixture), { ...base, apiKey: 'api-key', traffic: { write: (p) => void points.push(p) } });
    const headers = { 'x-api-key': 'api-key', 'x-client-ua': BROWSERS[0] };
    await a.request('/v1/ping?kind=view&page=home', { headers });
    await a.request('/v1/ping?kind=view&page=home', { headers: { ...headers, 'x-client-ua': BOTS[0] } });
    expect(points.map((p) => p.blobs[0])).toEqual(['track', 'bot']);
    points.length = 0;
    expect((await a.request('/v1/ping?kind=nonsense', { headers })).status).toBe(400);
    expect(points.map((p) => [p.blobs[0], p.blobs[1], p.doubles[0]])).toEqual([['request', '/v1/ping', 400]]);
    points.length = 0;
    expect((await a.request('/v1/companies', { headers })).status).toBe(200);
    expect(points.map((p) => [p.blobs[0], p.blobs[1]])).toEqual([['request', '/v1/companies']]);
  });

  it('uses the request\'s own user agent when there is no proxy', async () => {
    const points: TrafficPoint[] = [];
    const a = createApp(sqliteStore(fixture), { ...base, traffic: { write: (p) => void points.push(p) } });
    await a.request('/v1/ping?kind=view&page=home', { headers: { 'user-agent': 'curl/8.4.0' } });
    await a.request('/v1/ping?kind=view&page=home', { headers: { 'user-agent': BROWSERS[3] } });
    expect(points.filter((p) => p.blobs[0] !== 'request').map((p) => p.blobs[0])).toEqual(['bot', 'track']);
  });
});
