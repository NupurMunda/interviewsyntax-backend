import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authConfigFromEnv } from '../src/auth/config';
import { createAuthApp } from '../src/auth/routes';
import { createSession } from '../src/auth/session';
import { createApp } from '../src/app';
import { sqliteDb } from '../src/db-sqlite';
import type { Db } from '../src/db';
import { memoryRateLimiter, type RateLimiter } from '../src/rate-limit';
import { DERIVED_TABLES_SQL } from '../src/store/queries';
import { sqliteStore } from '../src/store/sqlite';
import { StoreUnavailableError } from '../src/store/types';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL, FULL_BREAKDOWN_MARKS, pruneTombstones, resetDashboardMemo, TOMBSTONE_MS } from '../src/user/queries';
import { DELETE_PHRASE } from '../src/user/routes';

const sql = (p: string) => readFileSync(new URL(`../migrations/${p}`, import.meta.url), 'utf8');
const fixture = new URL('../fixtures/sample.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const ORIGIN = 'https://interviewsyntax.example';
const ENV = { GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: ORIGIN };
const KEY = 'k'.repeat(40);
const DAY = 86_400_000;
let clock = 1_800_000_000_000;
let n = 0;

beforeEach(() => resetDashboardMemo());
afterEach(() => vi.restoreAllMocks());

interface Counted extends Db { calls: number; log: { sql: string; params: unknown[] }[] }
const counted = (db: ReturnType<typeof sqliteDb>): Counted & { raw: any } => {
  const c: any = { raw: db.raw, calls: 0, log: [] };
  c.run = (s: string, p?: unknown[]) => { c.calls++; c.log.push({ sql: s, params: p ?? [] }); return db.run(s, p); };
  c.batch = (st: { sql: string; params?: unknown[] }[]) => { c.calls++; st.forEach((x) => c.log.push({ sql: x.sql, params: x.params ?? [] })); return db.batch(st); };
  return c;
};

function setup(o: { content?: string; env?: Record<string, string>; limiter?: RateLimiter } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'iw-prog-'));
  const contentFile = join(d, 'c.db');
  if (o.content) copyFileSync(o.content, contentFile); else copyFileSync(fixture, contentFile);
  const content = counted(sqliteDb(contentFile));
  content.raw.exec(sql('content/0001_deletion_ledger.sql'));
  content.raw.exec(DERIVED_TABLES_SQL); // company_stats is a per-connection temp table, as in the local adapter
  content.raw.exec(`${CONTENT_TOTALS_DDL}; ${CONTENT_TOTALS_FILL};`); // a loaded database has the precomputed totals (the export adds them)
  const users = counted(sqliteDb(join(d, 'u.db')));
  users.raw.exec(sql('users/0001_users.sql'));
  const cfg = authConfigFromEnv({ ...ENV, ...o.env });
  const app = createAuthApp({
    users, content, keys: { current: 1, keys: { 1: KEY } }, cfg, rateLimiter: o.limiter ?? memoryRateLimiter(1_000_000),
    clientIp: () => '203.0.113.9', google: { fetch: (async () => { throw new Error('no google here'); }) as typeof fetch, now: () => clock }, now: () => clock,
  });
  return { app, users, content, cfg, contentFile };
}
type Env = ReturnType<typeof setup>;

async function person(e: Env, sub = `sub-${++n}`) {
  e.users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${sub}`, sub, clock);
  const id = Number(e.users.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub).id);
  const token = await createSession(e.users, e.cfg, clock, id, 'Pat', 'pat@example.com');
  return { id, sub, cookie: `__Host-sid=${token}` };
}
type P = Awaited<ReturnType<typeof person>>;

const call = (e: Env, method: string, path: string, p?: { cookie: string } | null, body?: unknown, h: Record<string, string> = {}) =>
  e.app.request(`/v1/me${path}`, {
    method,
    headers: { ...(p ? { cookie: p.cookie } : {}), ...(method !== 'GET' ? { origin: ORIGIN, 'content-type': 'application/json' } : {}), ...h },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
const opid = () => `op-${++n}-${Math.random().toString(36).slice(2, 10)}`;
const put = (e: Env, p: P, id: number, status: string, baseRev: number, o: { type?: string; op?: string } = {}) =>
  call(e, 'PUT', '/progress', p, { type: o.type ?? (id <= 2 ? 'ai' : id >= 11 ? 'system_design' : 'company_dsa'), id, status, baseRev, opId: o.op ?? opid() });
const putCompany = (e: Env, p: P, slug: string, tracked: boolean, baseRev: number, op = opid()) => call(e, 'PUT', `/companies/${slug}`, p, { tracked, baseRev, opId: op });
const rows = (e: Env, q: string, ...a: unknown[]) => e.users.raw.prepare(q).all(...a) as any[];

describe('access and input validation', () => {
  it('needs a session for every route', async () => {
    const e = setup();
    for (const [m, path] of [['GET', '/progress'], ['GET', '/companies'], ['GET', '/dashboard'], ['PUT', '/progress'], ['PUT', '/companies/acme'], ['DELETE', '']] as const) {
      const res = await call(e, m, path, null, m === 'GET' ? undefined : {});
      expect(res.status, `${m} ${path}`).toBe(401);
    }
    const bad = await call(e, 'GET', '/progress', { cookie: '__Host-sid=nonsense' });
    expect(bad.status).toBe(401);
    expect(bad.headers.getSetCookie().join()).toMatch(/__Host-sid=;/);
  });

  it('refuses cross-origin writes, non-JSON bodies, oversized and malformed bodies', async () => {
    const e = setup(); const p = await person(e);
    const good = { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: 'op-12345678' };
    expect((await call(e, 'PUT', '/progress', p, good, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await e.app.request('/v1/me/progress', { method: 'PUT', headers: { cookie: p.cookie, 'content-type': 'application/json' }, body: JSON.stringify(good) })).status).toBe(403);
    expect((await call(e, 'PUT', '/progress', p, JSON.stringify(good), { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await call(e, 'PUT', '/progress', p, 'not json')).status).toBe(400);
    expect((await call(e, 'PUT', '/progress', p, { ...good, pad: 'x'.repeat(3000) })).status).toBe(413);
    expect(rows(e, 'SELECT * FROM user_progress')).toEqual([]);
  });

  it('rejects every malformed field, including extra ones', async () => {
    const e = setup(); const p = await person(e);
    const good = { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: 'op-12345678' };
    for (const patch of [{ type: 'behavioral' }, { id: 0 }, { id: -1 }, { id: 1.5 }, { id: '1' }, { id: 2 ** 40 }, { status: 'finished' }, { status: null },
      { baseRev: -1 }, { baseRev: 1.5 }, { baseRev: '0' }, { opId: 'short' }, { opId: 'has spaces in it!' }, { extra: true }, { userId: 2 }]) {
      expect((await call(e, 'PUT', '/progress', p, { ...good, ...patch })).status, JSON.stringify(patch)).toBe(400);
    }
    expect((await call(e, 'PUT', '/companies/acme', p, { tracked: 'yes', baseRev: 0, opId: 'op-12345678' })).status).toBe(400);
    expect((await call(e, 'PUT', '/companies/Bad_Slug!', p, { tracked: true, baseRev: 0, opId: 'op-12345678' })).status).toBe(400);
    expect(rows(e, 'SELECT * FROM user_progress')).toEqual([]);
  });

  it('only accepts real, visible questions of the matching kind, and real companies', async () => {
    const e = setup(); const p = await person(e);
    expect((await put(e, p, 999, 'done', 0, { type: 'ai' })).status).toBe(404); // does not exist
    expect((await put(e, p, 13, 'done', 0, { type: 'ai' })).status).toBe(404);  // readme row: not a question
    expect((await put(e, p, 14, 'done', 0, { type: 'company_dsa' })).status).toBe(404); // hidden source
    expect((await put(e, p, 3, 'done', 0, { type: 'ai' })).status).toBe(404);   // a DSA question is not an AI question
    expect((await put(e, p, 11, 'done', 0, { type: 'system_design' })).status).toBe(200);
    expect((await put(e, p, 12, 'done', 0, { type: 'system_design' })).status).toBe(200); // system-design category counts too
    expect((await putCompany(e, p, 'no-such-company', true, 0)).status).toBe(404);
    expect(rows(e, 'SELECT question_id FROM user_progress ORDER BY 1').map((r) => r.question_id)).toEqual([11, 12]);
  });
});

describe('revision rule (compare and swap)', () => {
  it('first write creates revision 1; an update names the revision it saw', async () => {
    const e = setup(); const p = await person(e);
    expect(await (await put(e, p, 3, 'done', 0)).json()).toMatchObject({ data: { id: 3, status: 'done', rev: 1, duplicate: false } });
    expect(await (await put(e, p, 3, 'revisit', 1)).json()).toMatchObject({ data: { status: 'revisit', rev: 2 } });
    expect((await (await call(e, 'GET', '/progress', p)).json() as any).data.items).toEqual([{ type: 'company_dsa', id: 3, status: 'revisit', rev: 2 }]);
  });

  it('a stale revision conflicts, reports the current state and overwrites nothing', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0);
    await put(e, p, 3, 'revisit', 1); // device A, rev 2
    const stale = await put(e, p, 3, 'none', 1); // device B still on rev 1
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'conflict' }, current: { status: 'revisit', rev: 2 } });
    expect(rows(e, 'SELECT status, rev FROM user_progress')).toEqual([{ status: 'revisit', rev: 2 }]);
    // Writing from rev 0 once a row exists is also stale.
    expect((await put(e, p, 3, 'done', 0)).status).toBe(409);
  });

  it('a retry with the same opId is a success and does not bump the revision (first write and update)', async () => {
    const e = setup(); const p = await person(e);
    const first = await put(e, p, 3, 'done', 0, { op: 'op-first-0001' });
    expect(first.status).toBe(200);
    const retryFirst = await put(e, p, 3, 'done', 0, { op: 'op-first-0001' });
    expect(await retryFirst.json()).toMatchObject({ data: { rev: 1, duplicate: true } });
    await put(e, p, 3, 'revisit', 1, { op: 'op-second-002' });
    const retrySecond = await put(e, p, 3, 'revisit', 1, { op: 'op-second-002' });
    expect(await retrySecond.json()).toMatchObject({ data: { status: 'revisit', rev: 2, duplicate: true } });
    expect(rows(e, 'SELECT rev FROM user_progress')).toEqual([{ rev: 2 }]);
  });

  it('an older opId replayed after the revision moved on is a conflict, not a silent overwrite', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0, { op: 'op-aaaaaaaa1' });
    await put(e, p, 3, 'revisit', 1, { op: 'op-bbbbbbbb2' });
    expect((await put(e, p, 3, 'done', 0, { op: 'op-aaaaaaaa1' })).status).toBe(409);
    expect(rows(e, 'SELECT status FROM user_progress')).toEqual([{ status: 'revisit' }]);
  });

  it('ignores any client clock: nothing in the request can set times or revisions', async () => {
    const e = setup(); const p = await person(e);
    expect((await call(e, 'PUT', '/progress', p, { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: 'op-12345678', updatedAt: 1, rev: 99, clientTs: 5 })).status).toBe(400);
    await put(e, p, 1, 'done', 0);
    expect(rows(e, 'SELECT rev, updated_at FROM user_progress')).toEqual([{ rev: 1, updated_at: clock }]);
  });

  it('a reset keeps the revision moving as a "none" row', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0); await put(e, p, 3, 'none', 1);
    expect(rows(e, 'SELECT status, rev FROM user_progress')).toEqual([{ status: 'none', rev: 2 }]);
    expect((await put(e, p, 3, 'done', 1)).status).toBe(409); // stale
    expect((await put(e, p, 3, 'done', 2)).status).toBe(200);
  });

  it('REGRESSION: after a "none" tombstone is pruned, a stale device with a non-zero revision gets 409 and NO row is recreated (progress)', async () => {
    const e = setup(); let p = await person(e);
    await put(e, p, 3, 'done', 0);       // rev 1 (device A and B both saw this)
    await put(e, p, 3, 'none', 1);       // rev 2: reset on device A
    clock += TOMBSTONE_MS + DAY;
    expect(await pruneTombstones(e.users, clock)).toBe(1);
    const old = p;
    p = { ...p, cookie: `__Host-sid=${await createSession(e.users, e.cfg, clock, p.id, 'Pat', 'pat@example.com')}` }; // the old session idled out meanwhile
    void old;
    expect(rows(e, 'SELECT * FROM user_progress')).toEqual([]);
    for (const staleRev of [1, 2, 7]) {
      const res = await put(e, p, 3, 'done', staleRev);
      expect(res.status, `baseRev ${staleRev}`).toBe(409);
      expect(await res.json()).toMatchObject({ current: { status: 'none', rev: 0 } }); // a missing row reads as revision 0
    }
    expect(rows(e, 'SELECT * FROM user_progress')).toEqual([]); // still nothing was created
    expect((await put(e, p, 3, 'done', 0)).status).toBe(200);     // the client adopts revision 0 and may write
    expect(rows(e, 'SELECT rev FROM user_progress')).toEqual([{ rev: 1 }]);
  });

  it('REGRESSION: the same holds for tracked companies (missing row is revision 0; baseRev > 0 never inserts)', async () => {
    const e = setup(); const p = await person(e);
    for (const staleRev of [1, 3]) {
      const res = await putCompany(e, p, 'acme', true, staleRev);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ current: { tracked: false, rev: 0 } });
    }
    expect(rows(e, 'SELECT * FROM user_companies')).toEqual([]);
    expect(await (await putCompany(e, p, 'acme', true, 0)).json()).toMatchObject({ data: { slug: 'acme', tracked: true, rev: 1 } });
    expect((await putCompany(e, p, 'acme', false, 1)).status).toBe(200);
    expect((await putCompany(e, p, 'acme', true, 1)).status).toBe(409);
    expect(rows(e, 'SELECT tracked, rev FROM user_companies')).toEqual([{ tracked: 0, rev: 2 }]);
  });

  it('pruning is bounded, only touches old reset rows, and uses its index', async () => {
    const e = setup(); const p = await person(e);
    const ins = e.users.raw.prepare(`INSERT INTO user_progress VALUES (?, 'ai', ?, ?, 2, 'o', ?)`);
    e.users.raw.exec('BEGIN');
    for (let i = 1; i <= 700; i++) ins.run(p.id, i, 'none', clock - TOMBSTONE_MS - DAY);
    e.users.raw.exec('COMMIT');
    ins.run(p.id, 5000, 'none', clock - DAY);       // recent reset: kept
    ins.run(p.id, 5001, 'done', clock - 90 * DAY);  // old but real progress: kept
    expect(await pruneTombstones(e.users, clock)).toBe(500);
    expect(await pruneTombstones(e.users, clock)).toBe(200);
    expect(rows(e, 'SELECT question_id FROM user_progress ORDER BY 1').map((r) => r.question_id)).toEqual([5000, 5001]);
    const plan = rows(e, `EXPLAIN QUERY PLAN SELECT user_id FROM user_progress WHERE status = 'none' AND updated_at < 1`).map((r) => r.detail).join(' ');
    expect(plan).toMatch(/idx_progress_tombstones/);
  });
});

describe('concurrency', () => {
  it('50 devices racing on one question with the same revision: exactly one wins', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0);
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => put(e, p, 3, i % 2 ? 'revisit' : 'none', 1)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(49);
    expect(rows(e, 'SELECT rev FROM user_progress')).toEqual([{ rev: 2 }]);
  });

  it('racing first writes: one creates the row, the rest conflict', async () => {
    const e = setup(); const p = await person(e);
    const results = await Promise.all(Array.from({ length: 30 }, () => put(e, p, 4, 'done', 0)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rows(e, 'SELECT COUNT(*) n FROM user_progress')).toEqual([{ n: 1 }]);
  });

  it('the same write sent ten times at once is applied once and the rest are duplicates', async () => {
    const e = setup(); const p = await person(e);
    const results = await Promise.all(Array.from({ length: 10 }, () => put(e, p, 5, 'done', 0, { op: 'op-same-000001' })));
    const bodies = await Promise.all(results.map((r) => r.json() as Promise<any>));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(bodies.filter((b) => !b.data.duplicate)).toHaveLength(1);
    expect(rows(e, 'SELECT rev FROM user_progress')).toEqual([{ rev: 1 }]);
  });

  it('many questions written in parallel all succeed independently', async () => {
    const e = setup(); const p = await person(e);
    const ids = [3, 4, 5, 6, 7, 8, 9, 10];
    expect((await Promise.all(ids.map((id) => put(e, p, id, 'done', 0)))).every((r) => r.status === 200)).toBe(true);
    expect(rows(e, 'SELECT COUNT(*) n FROM user_progress')).toEqual([{ n: 8 }]);
  });
});

describe('isolation between people', () => {
  it('never shows, changes or counts another person\'s data', async () => {
    const e = setup(); const a = await person(e); const b = await person(e);
    await put(e, a, 3, 'done', 0); await put(e, a, 1, 'done', 0); await putCompany(e, a, 'acme', true, 0);
    const bProgress = await (await call(e, 'GET', '/progress', b)).json() as any;
    expect(bProgress.data.items).toEqual([]);
    expect((await (await call(e, 'GET', '/companies', b)).json() as any).data.items).toEqual([]);
    const bDash = await (await call(e, 'GET', '/dashboard', b)).json() as any;
    expect(bDash.data.companies).toEqual([]);
    expect(bDash.data.totals.company_dsa.done).toBe(0);
    // B writes the same question from revision 0: independent of A's row.
    expect((await put(e, b, 3, 'revisit', 0)).status).toBe(200);
    expect(await (await put(e, a, 3, 'revisit', 1)).json()).toMatchObject({ data: { rev: 2 } });
    expect(rows(e, 'SELECT user_id, status, rev FROM user_progress WHERE question_id = 3 ORDER BY user_id')).toEqual([
      { user_id: a.id, status: 'revisit', rev: 2 }, { user_id: b.id, status: 'revisit', rev: 1 }]);
  });
});

describe('dashboard', () => {
  const dash = async (e: Env, p: P) => (await (await call(e, 'GET', '/dashboard', p)).json() as any).data;
  const stat = (e: Env, slug: string) => e.content.raw.prepare('SELECT st.dsa, st.hld, st.ai FROM company_stats st JOIN companies c ON c.id = st.company_id WHERE c.slug = ?').get(slug);

  it('counts done and revisit against public totals, per type and per company', async () => {
    const e = setup(); const p = await person(e);
    for (const [id, s] of [[3, 'done'], [4, 'done'], [5, 'done'], [6, 'revisit'], [1, 'done'], [11, 'done'], [12, 'revisit']] as const) await put(e, p, id, s, 0);
    expect((await dash(e, p)).companies).toEqual([]); // progress alone adds no company: only tracked companies are listed
    await putCompany(e, p, 'acme', true, 0); await putCompany(e, p, 'globex', true, 0);
    const d = await dash(e, p);
    expect(d.totals).toEqual({ company_dsa: { done: 3, revisit: 1, total: 8 }, ai: { done: 1, revisit: 0, total: 2 }, system_design: { done: 1, revisit: 1, total: 2 } });
    const acme = d.companies.find((c: any) => c.slug === 'acme');
    expect(acme).toMatchObject({ name: expect.any(String), tracked: true, dsa: { done: 3, revisit: 1, total: stat(e, 'acme').dsa } });
    expect(acme.ai.done).toBe(1);
    expect(acme.hld).toEqual({ done: 1, revisit: 1, total: stat(e, 'acme').hld });
    expect(d.companies.map((c: any) => c.slug)).toEqual(['acme', 'globex']); // the tracked ones; initech is not tracked
  });

  it('company totals match the public API (so the type-to-category mapping cannot drift)', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0); await putCompany(e, p, 'acme', true, 0);
    const publicApp = createApp(sqliteStore(fixture), { allowedOrigin: 'http://x', rateLimiter: memoryRateLimiter(1_000_000), clientIp: () => '1.1.1.1' });
    const list = await (await publicApp.request('/v1/companies')).json() as any;
    const d = await dash(e, p);
    expect(d.companies.length).toBeGreaterThan(0);
    for (const c of d.companies) {
      const pub = list.data.find((x: any) => x.slug === c.slug);
      expect([c.dsa.total, c.hld.total, c.ai.total]).toEqual([pub.counts.dsa, pub.counts.hld, pub.counts.ai]);
    }
  });

  it('does not count none rows, hidden or unknown ids, or ids of the wrong kind (orphans stay stored)', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0);
    const ins = e.users.raw.prepare(`INSERT INTO user_progress VALUES (?, ?, ?, ?, 1, 'o', ?)`);
    ins.run(p.id, 'company_dsa', 14, 'done', clock);   // hidden source
    ins.run(p.id, 'company_dsa', 777, 'done', clock);  // removed question
    ins.run(p.id, 'ai', 3, 'done', clock);             // wrong kind
    ins.run(p.id, 'company_dsa', 4, 'none', clock);    // reset
    const d = await dash(e, p);
    expect(d.totals.company_dsa.done).toBe(1);
    expect(d.totals.ai.done).toBe(0);
    expect(rows(e, 'SELECT COUNT(*) n FROM user_progress')).toEqual([{ n: 5 }]); // nothing was deleted
  });

  it('lists only tracked companies, with or without progress; untracking removes one', async () => {
    const e = setup(); const p = await person(e);
    await putCompany(e, p, 'initech', true, 0);
    expect((await dash(e, p)).companies.map((c: any) => [c.slug, c.tracked, c.dsa.done])).toEqual([['initech', true, 0]]);
    await put(e, p, 3, 'done', 0); // acme and globex now have progress, but are not tracked
    const marked = await dash(e, p);
    expect(marked.companies.map((c: any) => c.slug)).toEqual(['initech']);
    expect(marked.totals.company_dsa.done).toBe(1); // the mark still counts in the totals
    await putCompany(e, p, 'acme', true, 0);
    expect((await dash(e, p)).companies.map((c: any) => [c.slug, c.dsa.done])).toEqual([['acme', 1], ['initech', 0]]);
    clock += 1000; await putCompany(e, p, 'acme', false, 1);
    expect((await dash(e, p)).companies.map((c: any) => c.slug)).toEqual(['initech']);
    clock += 1000; await put(e, p, 4, 'done', 0); // new progress does not bring an untracked company back
    expect((await dash(e, p)).companies.map((c: any) => c.slug)).toEqual(['initech']);
  });

  it('counts a question once per company even when it is linked in several time windows', async () => {
    const e = setup(); const p = await person(e);
    e.content.raw.exec(`INSERT INTO company_resources (company_id, resource_id, "window", frequency) SELECT DISTINCT company_id, resource_id, 'extra-window', 1 FROM company_resources WHERE resource_id = 3`);
    await put(e, p, 3, 'done', 0); await putCompany(e, p, 'acme', true, 0);
    const acme = (await dash(e, p)).companies.find((c: any) => c.slug === 'acme');
    expect(acme.dsa.done).toBe(1);
  });

  it('stays within a fixed query budget and answers a signed-out stranger 401', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0);
    e.users.calls = 0; e.content.calls = 0; await call(e, 'GET', '/dashboard', p);
    expect([e.users.calls <= 5, e.content.calls <= 6]).toEqual([true, true]); // users: session lookup, one batch, two budget reservations, one analytics counter; content: the marked-question rows plus first-time probes and memory fills (table check, totals, company names); first-time totals
    e.users.calls = 0; e.content.calls = 0; await call(e, 'GET', '/dashboard', p);
    expect(e.content.calls).toBeLessThanOrEqual(1); // totals, company names and the table check now come from memory: one read of the marked questions
  });
});

describe('large dashboards', () => {
  // A content database at full production size: 4,076 questions, 400 companies, ~12k company links over several windows.
  function bigContent() {
    const d = mkdtempSync(join(tmpdir(), 'iw-big-'));
    const file = join(d, 'big.db');
    const db = sqliteDb(file);
    const src = sqliteDb(fixture);
    for (const r of src.raw.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND tbl_name IN ('sources','resources','companies','company_resources','company_values','company_profiles','question_answers')`).all() as any[]) db.raw.exec(r.sql);
    db.raw.exec(`INSERT INTO sources (id, name, repo_url, commit_sha, license, display_mode) VALUES (1, 'a', 'u', 'c', 'MIT', 'link'), (2, 'b', 'u', 'c', 'MIT', 'full'), (3, 'h', 'u', 'c', 'MIT', 'hidden')`);
    const cats = [['leetcode', 1500, 1], ['ai', 1300, 2], ['hld', 700, 1], ['system-design', 576, 1]] as const;
    const ins = db.raw.prepare(`INSERT INTO resources (id, source_id, slug, title, category, url, content_md, file_path) VALUES (?, ?, ?, ?, ?, 'u', '', 'f')`);
    let id = 0; const cat: Record<number, string> = {};
    db.raw.exec('BEGIN');
    for (const [c, count, source] of cats) for (let i = 0; i < count; i++) { id++; ins.run(id, source, `s${id}`, `t${id}`, c); cat[id] = c; }
    for (let c = 1; c <= 400; c++) db.raw.prepare(`INSERT INTO companies (id, name, slug) VALUES (?, ?, ?)`).run(c, `Company ${String(c).padStart(3, '0')}`, `co-${c}`);
    const link = db.raw.prepare(`INSERT OR IGNORE INTO company_resources (company_id, resource_id, "window", frequency) VALUES (?, ?, ?, 1)`);
    const links = new Map<number, Set<number>>();
    for (let r = 1; r <= id; r++) for (let k = 0; k < 3; k++) { const c = ((r * 7 + k * 131) % 400) + 1; link.run(c, r, ['30d', '3m', '6m'][k % 3]); (links.get(r) ?? links.set(r, new Set()).get(r)!).add(c); }
    db.raw.exec('COMMIT');
    return { file, cat, links, count: id };
  }

  it('is correct at the worst case (every question done or to-revisit) and stays within limits', async () => {
    const big = bigContent();
    const e = setup({ content: big.file }); const p = await person(e);
    const type = (c: string) => (c === 'leetcode' ? 'company_dsa' : c === 'ai' ? 'ai' : 'system_design');
    const ins = e.users.raw.prepare(`INSERT INTO user_progress VALUES (?, ?, ?, ?, 1, 'o', ?)`);
    const expectType: Record<string, { done: number; revisit: number }> = { company_dsa: { done: 0, revisit: 0 }, ai: { done: 0, revisit: 0 }, system_design: { done: 0, revisit: 0 } };
    const expectCo = new Map<number, { dsa: number; hld: number; ai: number }>();
    const marks: { r: number; status: string; c: string }[] = [];
    e.users.raw.exec('BEGIN');
    for (let r = 1; r <= big.count; r++) {
      if (r % 17 === 0) continue; // not every question
      const status = r % 3 === 0 ? 'revisit' : 'done';
      const c = big.cat[r];
      ins.run(p.id, type(c), r, status, clock);
      expectType[type(c)][status as 'done' | 'revisit']++;
      marks.push({ r, status, c });
    }
    // More marks than FULL_BREAKDOWN_MARKS: the totals count all of them, the company breakdown the most recent ones (all share one
    // timestamp here, so the tie-break, the highest question id first, decides which).
    expect(marks.length).toBeGreaterThan(FULL_BREAKDOWN_MARKS);
    for (const { r, status, c } of [...marks].sort((a, b) => b.r - a.r).slice(0, FULL_BREAKDOWN_MARKS)) {
      for (const co of big.links.get(r)!) {
        const x = expectCo.get(co) ?? expectCo.set(co, { dsa: 0, hld: 0, ai: 0 }).get(co)!;
        if (status === 'done') x[c === 'leetcode' ? 'dsa' : c === 'ai' ? 'ai' : 'hld']++;
      }
    }
    const track = e.users.raw.prepare(`INSERT INTO user_companies (user_id, company_slug, tracked, rev, last_op, updated_at) VALUES (?, ?, 1, 1, 'o', ?)`);
    for (let c = 1; c <= 400; c++) track.run(p.id, `co-${c}`, clock); // tracks every company, so the whole breakdown is compared
    e.users.raw.exec('COMMIT');
    e.users.calls = 0; e.content.calls = 0; e.content.log.length = 0;
    const t0 = performance.now();
    const res = await call(e, 'GET', '/dashboard', p);
    const ms = performance.now() - t0;
    const d = (await res.json() as any).data;
    expect(res.status).toBe(200);
    for (const t of Object.keys(expectType)) expect(d.totals[t]).toMatchObject(expectType[t]);
    expect(d.totals.company_dsa.total + d.totals.ai.total + d.totals.system_design.total).toBe(big.count);
    expect(d.partial).toBe(true);
    expect(d.breakdownMarks).toBe(FULL_BREAKDOWN_MARKS);
    expect(d.companies.length).toBeGreaterThan(0);
    for (const c of d.companies) { const x = expectCo.get(Number(c.slug.slice(3)))!; expect([c.dsa.done, c.hld.done, c.ai.done]).toEqual([x.dsa, x.hld, x.ai]); }
    // Limits: calls to each database, bound parameters per statement (D1 allows 100) and parameter size (D1 allows 2 MB).
    expect(e.users.calls).toBeLessThanOrEqual(6); // session lookup, one batch (plus one more, because this account is over the breakdown cap), two budget reservations, one analytics counter
    expect(e.content.calls).toBeLessThanOrEqual(6);
    // Fast path: one row per marked question from resource_companies, and no join through the company link table.
    expect(e.content.log.some((s) => /FROM it JOIN resource_companies/.test(s.sql))).toBe(true);
    expect(e.content.log.some((s) => /JOIN company_resources/.test(s.sql))).toBe(false);
    for (const s of e.content.log) {
      expect(s.params.length).toBeLessThanOrEqual(100);
      expect(s.params.every((p: unknown) => typeof p !== 'string' || p.length < 1_000_000)).toBe(true);
      expect(s.sql.length).toBeLessThan(100_000);
    }
    expect(ms).toBeLessThan(3000);
    // A database loaded before resource_companies existed must give the identical answer through the original joins,
    // and the per-company join there must use the resource index, not scan the link table.
    e.content.raw.exec('DROP TABLE temp.resource_companies');
    resetDashboardMemo();
    e.content.log.length = 0;
    const legacy = await call(e, 'GET', '/dashboard', p);
    expect(legacy.status).toBe(200);
    expect((await legacy.json() as any).data).toEqual(d);
    const heavy = e.content.log.find((s) => /JOIN company_resources/.test(s.sql) && /COUNT\(DISTINCT/.test(s.sql))!;
    const plan = e.content.raw.prepare(`EXPLAIN QUERY PLAN ${heavy.sql}`).all(...heavy.params).map((r: any) => r.detail).join(' | ');
    expect(plan).toMatch(/SEARCH cr USING (COVERING )?INDEX idx_cr_resource/);
    expect(plan).not.toMatch(/SCAN (cr|company_resources)/);
  });
});

describe('failures, expiry and limits', () => {
  it('expired and deleting sessions are rejected on every data route', async () => {
    const e = setup(); const p = await person(e);
    clock += 15 * DAY;
    for (const path of ['/progress', '/companies', '/dashboard']) expect((await call(e, 'GET', path, p)).status).toBe(401);
    expect((await put(e, p, 3, 'done', 0)).status).toBe(401);
    clock -= 15 * DAY;
    const q = await person(e);
    e.users.raw.exec(`UPDATE users SET deleting_at = 1 WHERE id = ${q.id}`);
    expect((await call(e, 'GET', '/progress', q)).status).toBe(401);
  });

  it('a database outage is a 503 that keeps the session cookie, for reads and writes', async () => {
    const e = setup(); const p = await person(e);
    const realRun = e.users.run;
    for (const make of [() => call(e, 'GET', '/dashboard', p), () => put(e, p, 3, 'done', 0)]) {
      e.users.run = async (s: string, params?: unknown[]) => { if (/FROM sessions/.test(s)) return realRun(s, params); throw new StoreUnavailableError('down'); };
      e.users.batch = async () => { throw new StoreUnavailableError('down'); };
      const res = await make();
      expect(res.status).toBe(503);
      expect(res.headers.getSetCookie().filter((c) => c.startsWith('__Host-sid'))).toEqual([]);
    }
    e.users.run = realRun;
  });

  it('a content-database outage is a 503, not a wrong answer', async () => {
    const e = setup(); const p = await person(e);
    e.content.run = async () => { throw new StoreUnavailableError('down'); };
    expect((await put(e, p, 3, 'done', 0)).status).toBe(503);
    expect(rows(e, 'SELECT * FROM user_progress')).toEqual([]);
  });

  it('limits changes per person, with Retry-After, without affecting other people', async () => {
    let calls = 0;
    const limiter: RateLimiter = { check: async (k) => (k.startsWith('u:') && ++calls > 3 ? { allowed: false, retryAfter: 42 } : { allowed: true, retryAfter: 1 }) };
    const e = setup({ limiter }); const p = await person(e);
    const statuses: number[] = [];
    for (let i = 3; i < 8; i++) statuses.push((await put(e, p, i, 'done', 0)).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    const limited = await put(e, p, 9, 'done', 0);
    expect(limited.headers.get('retry-after')).toBe('42');
  });

  it('every response is private and uncacheable', async () => {
    const e = setup(); const p = await person(e);
    for (const res of [await call(e, 'GET', '/progress', p), await call(e, 'GET', '/dashboard', p), await put(e, p, 3, 'done', 0), await put(e, p, 3, 'done', 0), await call(e, 'GET', '/progress', null)]) {
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('netlify-cdn-cache-control')).toBe('no-store');
      expect(res.headers.get('vary')).toMatch(/Cookie/);
    }
  });
});

describe('account deletion (DELETE /v1/me)', () => {
  const del = (e: Env, p: P, body: unknown = { confirm: DELETE_PHRASE }) => call(e, 'DELETE', '', p, body);
  const everything = (e: Env) => ['users', 'sessions', 'oauth_attempts', 'user_progress', 'user_companies'].map((t) => rows(e, `SELECT COUNT(*) n FROM ${t}`)[0].n);

  it('is unavailable by default, even with the right words and a fresh sign-in', async () => {
    const e = setup(); const p = await person(e);
    e.users.raw.exec(`UPDATE sessions SET reauth_at = ${clock}`);
    await put(e, p, 3, 'done', 0);
    const res = await del(e, p);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'deletion_unavailable' } });
    expect(everything(e)).toEqual([1, 1, 0, 1, 0]);
    expect((await (await call(e, 'GET', '', p)).json() as any).canDelete).toBe(false);
  });

  describe('when enabled', () => {
    const enabled = () => setup({ env: { SELF_SERVICE_DELETE: 'true' } });
    const fresh = (e: Env, ageMs = 0) => e.users.raw.exec(`UPDATE sessions SET reauth_at = ${clock - ageMs}`);

    it('needs our origin, the typed phrase and a recent sign-in', async () => {
      const e = enabled(); const p = await person(e);
      await put(e, p, 3, 'done', 0);
      expect((await call(e, 'DELETE', '', p, { confirm: DELETE_PHRASE }, { origin: 'https://evil.example' })).status).toBe(403);
      expect((await del(e, p, { confirm: 'yes' })).status).toBe(400);
      expect((await del(e, p, {})).status).toBe(400);
      expect((await del(e, p)).status).toBe(403); // right words, no recent sign-in
      expect(await (await del(e, p)).json()).toMatchObject({ error: { code: 'reauth_required' } });
      fresh(e, 11 * 60_000);
      expect((await del(e, p)).status).toBe(403); // sign-in too old
      expect(everything(e)).toEqual([1, 1, 0, 1, 0]);
      expect((await (await call(e, 'GET', '', p)).json() as any).canDelete).toBe(true);
    });

    it('removes the profile, progress, companies and every session, and keeps only the keyed ledger entry in both databases', async () => {
      const e = enabled(); const p = await person(e); const other = await person(e);
      await put(e, p, 3, 'done', 0); await putCompany(e, p, 'acme', true, 0); await put(e, other, 3, 'done', 0);
      const second = await createSession(e.users, e.cfg, clock, p.id, 'Pat', 'pat@example.com'); // a second device
      fresh(e);
      e.users.raw.prepare('INSERT INTO oauth_attempts VALUES (?,?,?,?,?,?,?,?)').run('h1', 'n', 'v', '/', 'reauth', e.users.raw.prepare('SELECT id_hash h FROM sessions WHERE user_id = ? LIMIT 1').get(p.id).h, clock, clock + 1000);
      const res = await del(e, p);
      expect(await res.json()).toEqual({ data: { state: 'complete', clearLocalData: true } });
      expect(res.headers.getSetCookie().join()).toMatch(/__Host-sid=;/);
      expect(rows(e, 'SELECT COUNT(*) n FROM users WHERE id = ?', p.id)[0].n).toBe(0);
      for (const t of ['user_progress', 'user_companies', 'sessions']) expect(rows(e, `SELECT COUNT(*) n FROM ${t} WHERE user_id = ?`, p.id)[0].n, t).toBe(0);
      expect(rows(e, 'SELECT COUNT(*) n FROM oauth_attempts')[0].n).toBe(0);
      expect((await call(e, 'GET', '/progress', p)).status).toBe(401);
      expect((await call(e, 'GET', '/progress', { cookie: `__Host-sid=${second}` })).status).toBe(401); // the other device too
      expect(e.content.raw.prepare('SELECT COUNT(*) n FROM deletion_ledger').get().n).toBe(1);
      expect(rows(e, 'SELECT COUNT(*) n FROM deletion_ledger')[0].n).toBe(1);
      expect(JSON.stringify([e.content.raw.prepare('SELECT * FROM deletion_ledger').all(), rows(e, 'SELECT * FROM deletion_ledger')])).not.toMatch(new RegExp(`${p.sub}|pat@example`));
      // Another person is untouched.
      expect((await (await call(e, 'GET', '/progress', other)).json() as any).data.items).toHaveLength(1);
    });

    it('is a 202 that finishes later when a step fails, and cannot be resumed into a sign-in', async () => {
      const e = enabled(); const p = await person(e);
      await put(e, p, 3, 'done', 0); fresh(e);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      e.content.batch = async () => { throw new Error('content down'); };
      const res = await del(e, p);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ data: { state: 'in_progress', clearLocalData: true } });
      expect((await call(e, 'GET', '/progress', p)).status).toBe(401); // already unusable
      expect(rows(e, 'SELECT deleting_at FROM users')[0].deleting_at).not.toBeNull();
    });
  });
});

describe('marked questions (GET /v1/me/marks)', () => {
  const marks = async (e: Env, p: P | null, query: string) => { const r = await call(e, 'GET', `/marks?${query}`, p); return { status: r.status, body: await r.json() as any }; };
  const title = (e: Env, id: number) => String((e.content.raw.prepare('SELECT title FROM resources WHERE id = ?').get(id) as any).title);

  it('lists one kind, newest first, with its status, a way to open it, and can filter by status', async () => {
    const e = setup(); const p = await person(e);
    await put(e, p, 3, 'done', 0); clock += 1000; await put(e, p, 4, 'revisit', 0); clock += 1000; await put(e, p, 5, 'done', 0); clock += 1000; await put(e, p, 1, 'done', 0);
    const all = await marks(e, p, 'type=company_dsa');
    expect(all.status).toBe(200);
    expect(all.body.data).toMatchObject({ type: 'company_dsa', status: 'all', page: 1, hasMore: false });
    expect(all.body.data.items.map((i: any) => [i.id, i.status])).toEqual([[5, 'done'], [4, 'revisit'], [3, 'done']]);
    expect(all.body.data.items[0]).toMatchObject({ title: title(e, 5), page: null });
    expect(all.body.data.items[0].url === null || /^https?:/.test(all.body.data.items[0].url)).toBe(true);
    expect((await marks(e, p, 'type=company_dsa&status=revisit')).body.data.items.map((i: any) => i.id)).toEqual([4]);
    expect((await marks(e, p, 'type=company_dsa&status=done')).body.data.items.map((i: any) => i.id)).toEqual([5, 3]);
    const ai = (await marks(e, p, 'type=ai')).body.data.items;
    expect(ai).toEqual([expect.objectContaining({ id: 1, status: 'done', title: title(e, 1), url: null, page: '/q/1' })]);
  });

  it('pages 25 at a time and says whether there is more', async () => {
    const e = setup(); const p = await person(e);
    e.content.raw.exec('BEGIN');
    const ins = e.content.raw.prepare("INSERT INTO resources (id, source_id, slug, title, category, url, content_md, file_path) VALUES (?, (SELECT MIN(id) FROM sources WHERE display_mode = 'link'), ?, ?, 'leetcode', 'u', '', 'f')");
    for (let i = 0; i < 30; i++) ins.run(1000 + i, `bulk-${i}`, `Bulk ${i}`);
    e.content.raw.exec('COMMIT');
    const mark = e.users.raw.prepare("INSERT INTO user_progress VALUES (?, 'company_dsa', ?, 'done', 1, ?, ?)");
    for (let i = 0; i < 30; i++) mark.run(p.id, 1000 + i, `o${i}`, clock + i);
    const first = (await marks(e, p, 'type=company_dsa')).body.data;
    expect([first.items.length, first.hasMore, first.items[0].id]).toEqual([25, true, 1029]);
    const second = (await marks(e, p, 'type=company_dsa&page=2')).body.data;
    expect([second.items.length, second.hasMore, second.items.at(-1).id]).toEqual([5, false, 1000]);
    expect((await marks(e, p, 'type=company_dsa&page=3')).body.data).toMatchObject({ items: [], hasMore: false });
  });

  it("never shows another person's marks, and leaves out hidden, removed and wrong-kind questions", async () => {
    const e = setup(); const a = await person(e); const b = await person(e);
    await put(e, a, 3, 'done', 0); await put(e, b, 4, 'done', 0);
    const ins = e.users.raw.prepare("INSERT INTO user_progress VALUES (?, ?, ?, ?, 1, 'o', ?)");
    ins.run(a.id, 'company_dsa', 14, 'done', clock);  // hidden source
    ins.run(a.id, 'company_dsa', 777, 'done', clock); // removed question
    ins.run(a.id, 'company_dsa', 1, 'done', clock);   // an AI question filed under the wrong kind
    ins.run(a.id, 'company_dsa', 5, 'none', clock);   // reset
    expect((await marks(e, a, 'type=company_dsa')).body.data.items.map((i: any) => i.id)).toEqual([3]);
    expect((await marks(e, b, 'type=company_dsa')).body.data.items.map((i: any) => i.id)).toEqual([4]);
  });

  it('needs a session and refuses bad input', async () => {
    const e = setup(); const p = await person(e);
    expect((await marks(e, null, 'type=ai')).status).toBe(401);
    for (const q of ['', 'type=hld', 'type=ai&status=none', 'type=ai&page=0', 'type=ai&page=401', 'type=ai&page=x', 'type=ai&extra=1']) expect((await marks(e, p, q)).status, q).toBe(400);
  });
});
