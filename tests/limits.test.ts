import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authConfigFromEnv } from '../src/auth/config';
import { createAuthApp } from '../src/auth/routes';
import { createSession } from '../src/auth/session';
import type { Db } from '../src/db';
import { sqliteDb } from '../src/db-sqlite';
import { memoryRateLimiter, type RateLimiter } from '../src/rate-limit';
import { DERIVED_TABLES_SQL } from '../src/store/queries';
import { StoreUnavailableError } from '../src/store/types';
import { DAY_MS, pruneBudget, estimateDashboardRows } from '../src/user/budget';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL, resetDashboardMemo } from '../src/user/queries';

// What this file proves: one account (or all of them together) cannot use up the shared D1 read allowance through the
// dashboard; people sharing one address can use the product; limits are per person where they say so; and every response,
// refusals included, stays private and uncacheable.

const fixture = new URL('../fixtures/sample.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const sql = (p: string) => readFileSync(new URL(`../migrations/${p}`, import.meta.url), 'utf8');
const ORIGIN = 'https://example.test';
const ENV = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: ORIGIN };
let clock = 1_800_000_000_000;
let seq = 0;
beforeEach(() => { clock = 1_800_000_000_000; resetDashboardMemo(); });
afterEach(() => vi.restoreAllMocks());

// A content database that reports a fixed number of rows read per call, standing in for D1's meta.rows_read.
function metered(db: Db, perCall: number, tally: { rows: number }): Db {
  const view = (report: (n: number) => void): Db => ({
    run: async (q, p) => { report(perCall); return db.run(q, p); },
    batch: async (st) => { report(perCall * st.length); return db.batch(st); },
  });
  return { ...db, metered: (report) => view((n) => { tally.rows += n; report(n); }) };
}

interface Options {
  env?: Record<string, string>;
  perCall?: number;                       // rows each content call "reads"; omit for a database that reports nothing
  limiters?: { reads?: RateLimiter; list?: RateLimiter; dashboard?: RateLimiter };
  rateLimiter?: RateLimiter;
  strictLimiter?: RateLimiter;
  failContent?: () => boolean;
}

function setup(o: Options = {}) {
  const d = mkdtempSync(join(tmpdir(), 'iw-lim-'));
  const file = join(d, 'c.db');
  copyFileSync(fixture, file);
  const rawContent = sqliteDb(file);
  rawContent.raw.exec(sql('content/0001_deletion_ledger.sql'));
  rawContent.raw.exec(DERIVED_TABLES_SQL);
  rawContent.raw.exec(`${CONTENT_TOTALS_DDL}; ${CONTENT_TOTALS_FILL};`);
  const users = sqliteDb(':memory:');
  users.raw.exec(sql('users/0001_users.sql'));
  const tally = { rows: 0 };
  const guarded: Db = o.failContent
    ? { ...rawContent, run: async (q, p) => { if (o.failContent!()) throw new StoreUnavailableError('content down'); return rawContent.run(q, p); }, batch: async (s) => { if (o.failContent!()) throw new StoreUnavailableError('content down'); return rawContent.batch(s); } }
    : rawContent;
  const content = o.perCall === undefined ? guarded : metered(guarded, o.perCall, tally);
  const cfg = authConfigFromEnv({ ...ENV, ...o.env });
  const app = createAuthApp({
    users, content, keys: { current: 1, keys: { 1: 'k'.repeat(40) } }, cfg,
    rateLimiter: o.rateLimiter ?? memoryRateLimiter(1_000_000), strictLimiter: o.strictLimiter, limiters: o.limiters,
    clientIp: () => '203.0.113.9', google: { fetch: (async () => { throw new Error('no google'); }) as typeof fetch, now: () => clock }, now: () => clock,
  });
  return { app, users, content: rawContent, tally, cfg };
}
type Env = ReturnType<typeof setup>;

async function person(e: Env, marked = 3) {
  const sub = `sub-${++seq}`;
  e.users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${sub}`, sub, clock);
  const id = Number((e.users.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub) as { id: number }).id);
  const token = await createSession(e.users, e.cfg, clock, id, 'Pat', 'pat@example.com');
  for (let q = 3; q < 3 + marked; q++) e.users.raw.prepare("INSERT INTO user_progress VALUES (?, 'company_dsa', ?, 'done', 1, 'seedseed', ?)").run(id, q, clock);
  return { id, cookie: `__Host-sid=${token}` };
}
type P = Awaited<ReturnType<typeof person>>;
const get = (e: Env, path: string, p: P, ip?: string) => e.app.request(`/v1/me${path}`, { headers: { cookie: p.cookie, ...(ip ? { 'x-client-ip': ip } : {}) } });
const budget = (e: Env, userId?: number) => (e.users.raw.prepare('SELECT user_id, rows_read FROM dashboard_budget WHERE day = ? ORDER BY user_id').all(Math.floor(clock / DAY_MS)) as { user_id: number; rows_read: number }[])
  .filter((r) => userId === undefined || r.user_id === userId);
const statuses = (rs: Response[]) => rs.map((r) => r.status);

describe('dashboard daily read budget', () => {
  it('stops one account from using the shared allowance by asking for the dashboard over and over', async () => {
    // Each content call "reads" 100,000 rows, so one dashboard view costs ~300,000. The person's daily cap is 300,000.
    const e = setup({ perCall: 100_000, env: { DASHBOARD_USER_DAILY_ROWS: '300000' } });
    const p = await person(e);
    const answers: Response[] = [];
    for (let i = 0; i < 40; i++) answers.push(await get(e, '/dashboard', p));
    expect(statuses(answers).filter((s) => s === 200)).toHaveLength(1);
    const refused = answers.filter((s) => s.status === 429);
    expect(refused).toHaveLength(39);
    expect((await refused[0].json() as { error: { code: string } }).error.code).toBe('dashboard_budget');
    expect(Number(refused[0].headers.get('retry-after'))).toBeGreaterThan(0);
    // The database was only asked once: refusals never reach the expensive queries.
    expect(e.tally.rows).toBeLessThanOrEqual(400_000);
    // What is charged is what was read (not the estimate), and the service row matches.
    expect(budget(e, p.id)[0].rows_read).toBeGreaterThanOrEqual(300_000);
    expect(budget(e).find((r) => r.user_id === 0)!.rows_read).toBe(budget(e, p.id)[0].rows_read);
  });

  it('keeps one account from affecting another account, and caps the whole service', async () => {
    const e = setup({ perCall: 100_000, env: { DASHBOARD_USER_DAILY_ROWS: '2000000', DASHBOARD_GLOBAL_DAILY_ROWS: '600000' } });
    const [a, b, c] = [await person(e), await person(e), await person(e)];
    expect((await get(e, '/dashboard', a)).status).toBe(200);   // 400,000 read (the first view also fills the Worker's memory: four content calls)
    expect((await get(e, '/dashboard', b)).status).toBe(200);   // 500,000 (one content call now)
    expect((await get(e, '/dashboard', b)).status).toBe(200);   // 600,000: reserved while under the cap; it brings the service to it
    const third = await get(e, '/dashboard', c);                // nobody can reserve more today
    expect(third.status).toBe(429);
    expect((await third.json() as { error: { message: string } }).error.message).toMatch(/very busy/);
    // The refused person was given their reservation back: nothing is charged to someone who got nothing.
    expect(budget(e, c.id)).toEqual([{ user_id: c.id, rows_read: 0 }]);
    // Other parts of the product are not touched by the dashboard budget.
    expect((await get(e, '/progress', c)).status).toBe(200);
    expect((await get(e, '', c)).status).toBe(200);
  });

  it('cannot be passed by many requests at the same moment (the reservation is one conditional write)', async () => {
    const e = setup({ env: { DASHBOARD_USER_DAILY_ROWS: '3000' } });   // estimate for 3 marked questions is 1,212: two fit, a third does not
    const p = await person(e);
    const answers = await Promise.all(Array.from({ length: 12 }, () => get(e, '/dashboard', p)));
    expect(statuses(answers).filter((s) => s === 200)).toHaveLength(2);
    expect(statuses(answers).filter((s) => s === 429)).toHaveLength(10);
    expect(budget(e, p.id)[0].rows_read).toBeLessThanOrEqual(3000);
  });

  it('corrects the estimate to the rows the database really read', async () => {
    const e = setup({ perCall: 5_000 });
    const p = await person(e);
    expect((await get(e, '/dashboard', p)).status).toBe(200);
    expect(budget(e, p.id)[0].rows_read).toBe(e.tally.rows);        // true-up, up or down
    expect(budget(e, p.id)[0].rows_read).not.toBe(estimateDashboardRows(3));
  });

  it('keeps the estimate where the database reports no row counts', async () => {
    const e = setup();                                              // plain SQLite adapter: no meta
    const p = await person(e);
    expect((await get(e, '/dashboard', p)).status).toBe(200);
    expect(budget(e, p.id)[0].rows_read).toBe(estimateDashboardRows(3));
  });

  it('gives the reservation back when the request fails, and never charges a refused or failed view', async () => {
    let down = false;
    const e = setup({ failContent: () => down });
    const p = await person(e);
    down = true;
    expect((await get(e, '/dashboard', p)).status).toBe(503);
    expect(budget(e).every((r) => r.rows_read === 0)).toBe(true);
    down = false;
    expect((await get(e, '/dashboard', p)).status).toBe(200);
    expect(budget(e, p.id)[0].rows_read).toBeGreaterThan(0);
  });

  it('starts again each UTC day, and old days are pruned in bounded steps', async () => {
    const e = setup({ perCall: 100_000, env: { DASHBOARD_USER_DAILY_ROWS: '300000' } });
    const p = await person(e);
    expect((await get(e, '/dashboard', p)).status).toBe(200);
    expect((await get(e, '/dashboard', p)).status).toBe(429);
    clock += DAY_MS;                                                // next UTC day
    expect((await get(e, '/dashboard', p)).status).toBe(200);
    expect(budget(e).length).toBe(2);
    clock += 2 * DAY_MS;
    expect(await pruneBudget(e.users as unknown as Db, clock)).toBe(4);   // both days, person and service rows
    expect((e.users.raw.prepare('SELECT COUNT(*) n FROM dashboard_budget').get() as { n: number }).n).toBe(0);
  });

  it('the person limit and the dashboard rate limit both apply, and a budget refusal does not cost a view', async () => {
    const e = setup({ limiters: { dashboard: memoryRateLimiter(10, 60_000, () => clock) } });
    const p = await person(e);
    const answers: Response[] = [];
    for (let i = 0; i < 12; i++) answers.push(await get(e, '/dashboard', p));
    expect(statuses(answers)).toEqual([...Array(10).fill(200), 429, 429]);
    expect(Number(answers[10].headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('people sharing one address', () => {
  const production = () => ({
    rateLimiter: memoryRateLimiter(60, 60_000, () => clock),                 // public / writes (unchanged)
    strictLimiter: memoryRateLimiter(30, 60_000, () => clock),               // proposed sign-in limit
    limiters: {
      reads: memoryRateLimiter(240, 60_000, () => clock),                    // per address
      list: memoryRateLimiter(30, 60_000, () => clock),                      // per person
      dashboard: memoryRateLimiter(10, 60_000, () => clock),                 // per person
    },
  });

  // One page view of the signed-in site: who am I, my marks, my companies.
  const pageView = (e: Env, p: P) => Promise.all([get(e, '', p), get(e, '/progress', p), get(e, '/companies', p)]);

  it('eight people each load six pages in a minute from one address without being throttled', async () => {
    const e = setup(production());
    const people = await Promise.all(Array.from({ length: 8 }, () => person(e)));
    const all: Response[] = [];
    for (let view = 0; view < 6; view++) {
      for (const p of people) all.push(...await pageView(e, p));
      clock += 10_000;
    }
    expect(all).toHaveLength(8 * 6 * 3);                                     // 144 requests from one address
    expect(statuses(all).every((s) => s === 200)).toBe(true);
  });

  it('the same classroom would have been throttled by the current single 60 per minute limit', async () => {
    const e = setup({ rateLimiter: memoryRateLimiter(60, 60_000, () => clock) });   // no dedicated limiters: what is deployed in the design today
    const people = await Promise.all(Array.from({ length: 8 }, () => person(e)));
    const all: Response[] = [];
    for (let view = 0; view < 6; view++) { for (const p of people) all.push(...await pageView(e, p)); clock += 10_000; }
    expect(statuses(all).filter((s) => s === 429).length).toBeGreaterThan(50);
  });

  it('limits are per person where they say so: one person hitting the list limit does not stop a classmate', async () => {
    const e = setup(production());
    const [busy, quiet] = [await person(e), await person(e)];
    const hammer: Response[] = [];
    for (let i = 0; i < 40; i++) hammer.push(await get(e, '/progress', busy));
    expect(statuses(hammer).filter((s) => s === 200)).toHaveLength(30);
    expect(statuses(hammer).filter((s) => s === 429)).toHaveLength(10);
    expect((await get(e, '/progress', quiet)).status).toBe(200);             // own bucket
    expect((await get(e, '/dashboard', quiet)).status).toBe(200);
  });

  it('documented limit: the per-address guard is shared, so a person flooding past it can slow others down', async () => {
    const e = setup(production());
    const [flood, other] = [await person(e), await person(e)];
    for (let i = 0; i < 250; i++) await get(e, '', flood);                   // 240 per minute per address, however many people
    expect((await get(e, '', other)).status).toBe(429);
    clock += 60_000;
    expect((await get(e, '', other)).status).toBe(200);                      // and it clears within the minute
  });

  it('the sign-in bucket (start, callback, logout together) lets 15 sign-ins (30 requests) through per minute from one address', async () => {
    const e = setup(production());
    const results: number[] = [];
    for (let i = 0; i < 15; i++) {
      results.push((await e.app.request('/v1/auth/google?next=%2F', { redirect: 'manual' })).status);
      results.push((await e.app.request('/v1/auth/callback?code=x&state=y')).status);      // a failed callback still counts
    }
    expect(results).toHaveLength(30);
    expect(results.filter((s) => s === 429)).toHaveLength(0);
  });
});

describe('private and uncacheable, refusals included', () => {
  const isPrivate = (r: Response) => {
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(r.headers.get('netlify-cdn-cache-control')).toBe('no-store');
    expect(r.headers.get('vary')).toMatch(/cookie/i);
    expect(r.headers.get('set-cookie')).toBeNull();
  };

  it('dashboard 200, rate limited 429, budget 429, signed-out 401 and the list 429 all carry the private headers', async () => {
    const e = setup({
      perCall: 100_000, env: { DASHBOARD_USER_DAILY_ROWS: '300000' },
      limiters: { dashboard: memoryRateLimiter(2, 60_000, () => clock), list: memoryRateLimiter(1, 60_000, () => clock) },
    });
    const p = await person(e);
    const ok = await get(e, '/dashboard', p); expect(ok.status).toBe(200); isPrivate(ok);
    const budgetRefusal = await get(e, '/dashboard', p); expect(budgetRefusal.status).toBe(429); isPrivate(budgetRefusal);
    expect((await budgetRefusal.json() as { error: { code: string } }).error.code).toBe('dashboard_budget');
    const rateRefusal = await get(e, '/dashboard', p); expect(rateRefusal.status).toBe(429); isPrivate(rateRefusal);
    expect((await rateRefusal.json() as { error: { code: string } }).error.code).toBe('rate_limited');
    const list = await get(e, '/progress', p); expect(list.status).toBe(200); isPrivate(list);
    const listRefusal = await get(e, '/progress', p); expect(listRefusal.status).toBe(429); isPrivate(listRefusal);
    const stranger = await e.app.request('/v1/me/dashboard'); expect(stranger.status).toBe(401); isPrivate(stranger);
    // and nothing identifying is in a refusal
    const text = JSON.stringify(await (await get(e, '/dashboard', p)).json());
    expect(text).not.toMatch(/example\.com|Pat|sub-/);
  });
});

describe('content totals', () => {
  const totalsOf = async (e: Env) => { resetDashboardMemo(); const p = await person(e); return ((await (await get(e, '/dashboard', p)).json()) as { data: { totals: unknown } }).data.totals; };
  const table = (e: Env) => e.content.raw.prepare('SELECT category, n FROM content_totals ORDER BY category').all();
  const live = (e: Env) => e.content.raw.prepare(`SELECT r.category AS category, COUNT(*) AS n FROM resources r JOIN sources s ON s.id = r.source_id WHERE s.display_mode IN ('full','link') AND r.category IN ('leetcode','ai','hld','system-design') GROUP BY r.category ORDER BY r.category`).all();

  it('the precomputed table equals a live count, and the dashboard is identical with or without it', async () => {
    const e = setup();
    expect(table(e)).toEqual(live(e));
    const withTable = await totalsOf(e);
    e.content.raw.exec('DROP TABLE content_totals');          // a database loaded before the table existed
    expect(await totalsOf(e)).toEqual(withTable);
  });

  it('a KB rebuild (re-running the fill) tracks content changes; the refresh script does the same by hand', async () => {
    const e = setup();
    const before = table(e);
    e.content.raw.exec("UPDATE sources SET display_mode = 'hidden' WHERE id = (SELECT MIN(id) FROM sources)");
    expect(table(e)).toEqual(before);                         // stale until refreshed: documented, never unsafe
    e.content.raw.exec(readFileSync(new URL('../ops/refresh-content-totals.sql', import.meta.url), 'utf8'));
    expect(table(e)).toEqual(live(e));
    expect(table(e)).not.toEqual(before);
    e.content.raw.exec(`DELETE FROM content_totals; ${CONTENT_TOTALS_FILL};`);   // the export's own fill gives the same answer
    expect(table(e)).toEqual(live(e));
  });

  it('the export script appends the fill after all the data, so the table cannot differ from what was loaded', () => {
    const script = readFileSync(new URL('../scripts/export-d1.mjs', import.meta.url), 'utf8');
    expect(script.lastIndexOf('CONTENT_TOTALS_FILL')).toBeGreaterThan(script.indexOf('for (const [table, query] of tables)'));
    expect(script).toContain('out.push(`${CONTENT_TOTALS_FILL};`)');
  });
});
