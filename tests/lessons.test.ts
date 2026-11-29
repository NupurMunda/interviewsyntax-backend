import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authConfigFromEnv } from '../src/auth/config';
import { createAuthApp } from '../src/auth/routes';
import { createSession } from '../src/auth/session';
import { sqliteDb } from '../src/db-sqlite';
import { memoryRateLimiter } from '../src/rate-limit';
import { DERIVED_TABLES_SQL } from '../src/store/queries';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL, resetDashboardMemo } from '../src/user/queries';
import { LESSON_SLUGS } from '../src/user/lesson-slugs';

// Course progress (System Design Foundations): PUT/GET /v1/me/lessons. Same harness as progress.test.ts.
const sql = (p: string) => readFileSync(new URL(`../migrations/${p}`, import.meta.url), 'utf8');
const fixture = new URL('../fixtures/sample.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const ORIGIN = 'https://interviewsyntax.example';
const ENV = { GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: ORIGIN };
const KEY = 'k'.repeat(40);
const clock = 1_800_000_000_000;
let n = 0;

beforeEach(() => resetDashboardMemo());
afterEach(() => vi.restoreAllMocks());

function setup() {
  const d = mkdtempSync(join(tmpdir(), 'iw-lessons-'));
  const contentFile = join(d, 'c.db');
  copyFileSync(fixture, contentFile);
  const content = sqliteDb(contentFile);
  content.raw.exec(sql('content/0001_deletion_ledger.sql'));
  content.raw.exec(DERIVED_TABLES_SQL);
  content.raw.exec(`${CONTENT_TOTALS_DDL}; ${CONTENT_TOTALS_FILL};`);
  const users = sqliteDb(join(d, 'u.db'));
  users.raw.exec(sql('users/0001_users.sql'));
  users.raw.exec(sql('users/0002_user_lessons.sql'));
  const cfg = authConfigFromEnv(ENV);
  const app = createAuthApp({
    users, content, keys: { current: 1, keys: { 1: KEY } }, cfg, rateLimiter: memoryRateLimiter(1_000_000),
    clientIp: () => '203.0.113.9', google: { fetch: (async () => { throw new Error('no google here'); }) as typeof fetch, now: () => clock }, now: () => clock,
  });
  return { app, users, cfg };
}
type Env = ReturnType<typeof setup>;

async function person(e: Env) {
  const sub = `sub-${++n}`;
  e.users.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(`ref-${sub}`, sub, clock);
  const id = Number(e.users.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub)?.id);
  const token = await createSession(e.users, e.cfg, clock, id, 'Pat', 'pat@example.com');
  return { id, cookie: `__Host-sid=${token}` };
}
type P = Awaited<ReturnType<typeof person>>;

const call = (e: Env, method: string, path: string, p?: { cookie: string } | null, body?: unknown, h: Record<string, string> = {}) =>
  e.app.request(`/v1/me${path}`, {
    method,
    headers: { ...(p ? { cookie: p.cookie } : {}), ...(method !== 'GET' ? { origin: ORIGIN, 'content-type': 'application/json' } : {}), ...h },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
const opid = () => `op-${++n}-${Math.random().toString(36).slice(2, 10)}`;
const rows = (e: Env, q: string, ...a: (string | number)[]) => e.users.raw.prepare(q).all(...a) as Record<string, unknown>[];
const lesson = (e: Env, p: P, slug: string, status: string, baseRev: number, op = opid()) => call(e, 'PUT', `/lessons/${slug}`, p, { status, baseRev, opId: op });
const json = async (res: Response) => (await res.json()) as { data: any; current?: any };
const A = LESSON_SLUGS[0];
const B = LESSON_SLUGS[1];

describe('course progress: access and input', () => {
  it('needs a session', async () => {
    const e = setup();
    expect((await call(e, 'GET', '/lessons', null)).status).toBe(401);
    expect((await call(e, 'PUT', `/lessons/${A}`, null, { status: 'done', baseRev: 0, opId: opid() })).status).toBe(401);
  });

  it('knows exactly the 77 lessons of the course and nothing else', async () => {
    const e = setup(); const p = await person(e);
    expect(LESSON_SLUGS).toHaveLength(77);
    expect(new Set(LESSON_SLUGS).size).toBe(77);
    for (const slug of ['not-a-lesson', 'Caching', 'a'.repeat(90)]) expect((await lesson(e, p, slug, 'done', 0)).status, slug).toBe(404);
    expect(rows(e, 'SELECT * FROM user_lessons')).toEqual([]);
  });

  it('rejects malformed and extra fields, cross-origin writes and non-JSON bodies', async () => {
    const e = setup(); const p = await person(e);
    const bad = [
      { status: 'finished', baseRev: 0, opId: opid() }, { status: 'done', baseRev: -1, opId: opid() }, { status: 'done', baseRev: 0, opId: 'x' },
      { status: 'done', baseRev: 0, opId: opid(), rev: 9 }, { baseRev: 0, opId: opid() },
    ];
    for (const body of bad) expect((await call(e, 'PUT', `/lessons/${A}`, p, body)).status, JSON.stringify(body)).toBe(400);
    const ok = { status: 'done', baseRev: 0, opId: opid() };
    expect((await call(e, 'PUT', `/lessons/${A}`, p, ok, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(e, 'PUT', `/lessons/${A}`, p, '{}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect(rows(e, 'SELECT * FROM user_lessons')).toEqual([]);
  });
});

describe('course progress: the revision rule', () => {
  it('first write is revision 1, a named revision updates, and the list shows it', async () => {
    const e = setup(); const p = await person(e);
    expect((await json(await lesson(e, p, A, 'done', 0))).data).toMatchObject({ slug: A, status: 'done', rev: 1, duplicate: false });
    expect((await json(await lesson(e, p, A, 'revisit', 1))).data).toMatchObject({ status: 'revisit', rev: 2 });
    expect((await json(await call(e, 'GET', '/lessons', p))).data.items).toEqual([{ slug: A, status: 'revisit', rev: 2 }]);
  });

  it('a stale revision conflicts and reports the current state; a retry of the same op is a duplicate', async () => {
    const e = setup(); const p = await person(e);
    const op = opid();
    await lesson(e, p, A, 'done', 0, op);
    expect((await json(await lesson(e, p, A, 'done', 0, op))).data).toMatchObject({ duplicate: true, rev: 1 });
    const stale = await lesson(e, p, A, 'revisit', 0);
    expect(stale.status).toBe(409);
    expect((await json(stale)).current).toEqual({ status: 'done', rev: 1 });
    expect(rows(e, 'SELECT status, rev FROM user_lessons')).toEqual([{ status: 'done', rev: 1 }]);
  });

  it('a reset to not started keeps its revision as a none row', async () => {
    const e = setup(); const p = await person(e);
    await lesson(e, p, A, 'done', 0);
    expect((await json(await lesson(e, p, A, 'none', 1))).data).toMatchObject({ status: 'none', rev: 2 });
    expect((await lesson(e, p, A, 'done', 1)).status).toBe(409);
  });

  it('50 devices racing with the same revision: exactly one wins', async () => {
    const e = setup(); const p = await person(e);
    const results = await Promise.all(Array.from({ length: 50 }, () => lesson(e, p, A, 'done', 0)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(49);
  });
});

describe('course progress: people and accounts', () => {
  it("never shows or changes another person's lessons, and is separate from question progress", async () => {
    const e = setup(); const ada = await person(e); const bo = await person(e);
    await lesson(e, ada, A, 'done', 0);
    await lesson(e, bo, B, 'revisit', 0);
    expect((await json(await call(e, 'GET', '/lessons', ada))).data.items.map((i: any) => i.slug)).toEqual([A]);
    expect((await json(await call(e, 'GET', '/lessons', bo))).data.items.map((i: any) => i.slug)).toEqual([B]);
    expect((await json(await call(e, 'GET', '/progress', ada))).data.items).toEqual([]);
    expect((await lesson(e, bo, A, 'done', 0)).status).toBe(200); // bo has no row for A, so revision 0 is right for them
  });

  it('goes with the account, and the existing dashboard is unchanged by it', async () => {
    const e = setup(); const p = await person(e);
    await lesson(e, p, A, 'done', 0);
    const dash = await json(await call(e, 'GET', '/dashboard', p));
    expect(Object.keys(dash.data.totals).sort()).toEqual(['ai', 'company_dsa', 'system_design']);
    e.users.raw.exec('PRAGMA foreign_keys = ON');
    e.users.raw.prepare('DELETE FROM users WHERE id = ?').run(p.id);
    expect(rows(e, 'SELECT * FROM user_lessons')).toEqual([]);
  });

  it('counts a Done or Revisit in the same anonymous activity totals as a question', async () => {
    const e = setup(); const p = await person(e);
    await lesson(e, p, A, 'done', 0);
    await lesson(e, p, B, 'revisit', 0);
    expect(rows(e, 'SELECT marks_done, marks_revisit FROM user_activity WHERE user_id = ?', p.id)).toEqual([{ marks_done: 1, marks_revisit: 1 }]);
  });
});
