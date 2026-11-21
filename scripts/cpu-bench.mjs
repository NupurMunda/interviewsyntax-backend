// CPU time per request for the heaviest endpoints, measured on this machine with the real application code and the real content.
//
//   node --import tsx scripts/cpu-bench.mjs [--kb <kb.db>] [--out dist/cpu-bench.json]
//
// Why this exists: Workers Free allows 10 ms of CPU per request, and waiting for D1 does not count as CPU. So database answers are
// recorded once and replayed from memory; what is timed is only the JavaScript the Worker runs (routing, validation, session
// check, JSON work, response building). Because nothing waits for I/O once the answers are in memory, the wall time of one call is its CPU
// time (measured with a high-resolution clock; process.cpuUsage() ticks only every 15 ms on Windows, so it is used on batches of 200
// calls to cross-check the average).
// Limits of the method: it is Node on this computer, not the Workers runtime, and "cold" is the first call after the code is
// loaded (nothing optimised yet). Treat the numbers as an estimate and confirm on Cloudflare with `wrangler tail` (cpuTime) in a
// preview before enabling sign-in. Writes are timed with a real in-memory SQLite, which includes database time, so they overstate.
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createApp } from '../src/app.ts';
import { authConfigFromEnv } from '../src/auth/config.ts';
import { createAuthApp } from '../src/auth/routes.ts';
import { createSession } from '../src/auth/session.ts';
import { sqliteDb } from '../src/db-sqlite.ts';
import { memoryRateLimiter } from '../src/rate-limit.ts';
import { createStore, DERIVED_TABLES_SQL } from '../src/store/queries.ts';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL, resetDashboardMemo } from '../src/user/queries.ts';

const realLog = console.log;
console.log = () => {}; // the application logs one JSON line per request
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
function newestKb() {
  const dir = 'C:\\Project\\kb\\data';
  const builds = readdirSync(dir).filter((n) => /^kb(-new\d*)?\.db$/.test(n)).map((n) => ({ n, t: statSync(`${dir}\\${n}`).mtimeMs }));
  return `${dir}\\${builds.sort((a, b) => b.t - a.t)[0].n}`;
}
const KB = arg('--kb', newestKb());
const OUT = arg('--out', 'dist/cpu-bench.json');
const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const ORIGIN = 'https://interviewsyntax.example';
const KEY = 'k'.repeat(40);
const NOW = 1_800_000_000_000;

// Wrap a Db so every answer is remembered (record) and later returned from memory (replay).
function recorder(db) {
  const memory = new Map();
  let replay = false;
  const key = (sql, params) => JSON.stringify([sql, params ?? []]);
  return {
    raw: db.raw,
    startReplay: () => { replay = true; },
    run: async (sql, params) => {
      const k = key(sql, params);
      if (replay && memory.has(k)) return memory.get(k);
      const rows = await db.run(sql, params);
      memory.set(k, rows);
      return rows;
    },
    batch: async (statements) => {
      const k = JSON.stringify(statements.map((s) => [s.sql, s.params ?? []]));
      if (replay && memory.has(k)) return memory.get(k);
      const out = await db.batch(statements);
      memory.set(k, out);
      return out;
    },
  };
}

const copy = (src, name) => { const f = join(mkdtempSync(join(tmpdir(), 'iw-cpu-')), name); copyFileSync(src, f); return f; };
const contentDb = sqliteDb(copy(KB, 'c.db'));
contentDb.raw.exec(readFileSync(join(root, 'migrations/content/0001_deletion_ledger.sql'), 'utf8'));
contentDb.raw.exec(DERIVED_TABLES_SQL);
contentDb.raw.exec(`${CONTENT_TOTALS_DDL}; ${CONTENT_TOTALS_FILL};`);
const usersDb = sqliteDb(join(mkdtempSync(join(tmpdir(), 'iw-cpu-')), 'u.db'));
usersDb.raw.exec(readFileSync(join(root, 'migrations/users/0001_users.sql'), 'utf8'));

const content = recorder(contentDb);
const users = recorder(usersDb);
const store = createStore((sql, params) => content.run(sql, params));
const publicApp = createApp(store, { allowedOrigin: 'http://localhost:5173', rateLimiter: memoryRateLimiter(1_000_000), clientIp: () => '203.0.113.7', apiKey: KEY });
const cfg = authConfigFromEnv({ GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', PUBLIC_ORIGIN: ORIGIN });
const authApp = createAuthApp({
  users, content, keys: { current: 1, keys: { 1: KEY } }, cfg, rateLimiter: memoryRateLimiter(1_000_000), clientIp: () => '203.0.113.9',
  google: { fetch: async () => { throw new Error('no google here'); }, now: () => NOW }, now: () => NOW,
});

async function person(ref) {
  usersDb.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)').run(ref, `sub-${ref}`, NOW);
  const id = Number(usersDb.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(`sub-${ref}`).id);
  const token = await createSession(users, cfg, NOW, id, 'Pat', 'pat@example.com');
  return { id, cookie: `__Host-sid=${token}` };
}
const questions = contentDb.raw.prepare(`SELECT r.id, r.category FROM resources r JOIN sources s ON s.id = r.source_id WHERE s.display_mode IN ('full','link') AND r.category IN ('leetcode','ai','hld','system-design')`).all();
const typeOf = (c) => (c === 'leetcode' ? 'company_dsa' : c === 'ai' ? 'ai' : 'system_design');
questions.sort((a, b) => (a.category === 'leetcode' ? 0 : 1) - (b.category === 'leetcode' ? 0 : 1) || a.id - b.id);
const light = await person('cpu-light');
const heavy = await person('cpu-heavy');
const SIZES = [500, 1500, 3000];
const sized = new Map();
for (const n of SIZES) sized.set(n, await person(`cpu-${n}`));
const seed = usersDb.raw.prepare("INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at) VALUES (?, ?, ?, ?, 1, 'seed', ?)");
usersDb.raw.exec('BEGIN');
questions.slice(0, 25).forEach((q) => seed.run(light.id, typeOf(q.category), q.id, 'done', NOW - 1000));
for (const [n, who] of sized) questions.slice(0, n).forEach((q) => seed.run(who.id, typeOf(q.category), q.id, q.id % 5 === 0 ? 'revisit' : 'done', NOW - 1000));
questions.forEach((q) => seed.run(heavy.id, typeOf(q.category), q.id, q.id % 5 === 0 ? 'revisit' : 'done', NOW - 1000));
usersDb.raw.exec('COMMIT');
const trackCo = usersDb.raw.prepare("INSERT INTO user_companies (user_id, company_slug, tracked, rev, last_op, updated_at) VALUES (?, ?, 1, 1, 'seed', ?)");
for (const c of contentDb.raw.prepare('SELECT slug FROM companies ORDER BY id LIMIT 60').all()) trackCo.run(heavy.id, c.slug, NOW - 1000);

const pub = (path) => () => publicApp.request(path, { headers: { 'x-api-key': KEY } });
const me = (path, who) => () => authApp.request(`/v1/me${path}`, { headers: { cookie: who.cookie } });
let opCounter = 0;
const write = () => authApp.request('/v1/me/progress', {
  method: 'PUT', headers: { cookie: light.cookie, origin: ORIGIN, 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'ai', id: questions.find((q) => q.category === 'ai').id, status: 'done', baseRev: 0, opId: `op-cpu-${String(++opCounter).padStart(8, '0')}` }),
});

const scenarios = [
  ['Company listing (page of 24)', pub('/v1/companies?limit=24'), true],
  ['Company question list (Google, coding)', pub('/v1/companies/google/dsa?limit=20'), true],
  ['Company system design list (Google)', pub('/v1/companies/google/hld?limit=20'), true],
  ['Graph (40 companies)', pub('/v1/graph?limit=40'), true],
  ['AI prep list (24)', pub('/v1/prep/ai?limit=24'), true],
  ['Progress list, light account', me('/progress', light), true],
  ['Progress list, heaviest account (4,075 marks)', me('/progress', heavy), true],
  ['Dashboard, light account (25 marks)', me('/dashboard', light), true],
  ...SIZES.map((n) => [`Dashboard, ${n.toLocaleString('en')} marks`, me('/dashboard', sized.get(n)), true]),
  ['Dashboard, heaviest account (all marked, 60 tracked)', me('/dashboard', heavy), true],
  ['Progress write (real SQLite, includes database time)', write, false],
];

async function timed(fn) {
  const t0 = performance.now();
  const res = await fn();
  const text = await res.text();
  return { ms: performance.now() - t0, status: res.status, bytes: text.length };
}
async function batchCpuMs(fn, n = 200) {
  const before = process.cpuUsage();
  for (let i = 0; i < n; i++) await (await fn()).text();
  const after = process.cpuUsage();
  return (after.user - before.user + (after.system - before.system)) / 1000 / n;
}

const results = [];
// Record pass: the first call of each replayable scenario fills the memory (and is not timed).
for (const [, fn, replayable] of scenarios) if (replayable) { resetDashboardMemo(); await fn(); }
content.startReplay();
users.startReplay();
const only = arg('--only', '');
for (const [name, fn, replayable] of scenarios) {
  if (only && !name.includes(only)) continue;
  resetDashboardMemo();
  const cold = await timed(fn); // first timed call of this scenario: its own code paths are not yet optimised
  const samples = [];
  for (let i = 0; i < 400; i++) samples.push((await timed(fn)).ms);
  const warm = samples.slice(50).sort((a, b) => a - b);
  const pct = (p) => warm[Math.min(warm.length - 1, Math.floor((p / 100) * warm.length))];
  const row = { name, status: cold.status, responseBytes: cold.bytes, coldMs: +cold.ms.toFixed(2), medianMs: +pct(50).toFixed(2), p95Ms: +pct(95).toFixed(2), maxMs: +warm.at(-1).toFixed(2), batchCpuMeanMs: +(await batchCpuMs(fn)).toFixed(2), replayed: replayable };
  results.push(row);
  realLog(`${String(row.status).padEnd(4)} ${name.padEnd(56)} cold ${String(row.coldMs).padStart(6)} ms | median ${String(row.medianMs).padStart(6)} | p95 ${String(row.p95Ms).padStart(6)} | max ${String(row.maxMs).padStart(6)} | batch CPU mean ${String(row.batchCpuMeanMs).padStart(6)} | ${row.responseBytes} bytes`);
}
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), node: process.version, kb: KB, limitMs: 10, results }, null, 1));
realLog(`\nwritten ${OUT}; the Free plan allows 10 ms CPU per request`);
