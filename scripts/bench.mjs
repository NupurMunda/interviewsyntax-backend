// Repeatable D1 cost benchmark for the endpoints that decide Free-tier capacity. LOCAL ONLY: the real Worker on local D1
// (workerd), real content from the newest knowledge base, nothing remote.
//
//   node scripts/bench.mjs --label before [--kb <kb.db>] [--out dist/bench-before.json]
//   node scripts/bench.mjs --compare dist/bench-before.json dist/bench-after.json     (prints a before/after table)
//
// What it measures: rows D1 reports as read (meta.rows_read), queries, and wall time per request, for the first call (cold:
// empty caches in the Worker) and the median of the next calls (warm). Rows read is what the Free plan limits (5,000,000 a day).
// Wall time on this machine is not Cloudflare latency or CPU; use it only to compare runs.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { stopTree } from './lib/wrangler.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };

if (process.argv.includes('--compare')) {
  const [a, b] = process.argv.slice(process.argv.indexOf('--compare') + 1).map((p) => JSON.parse(readFileSync(p, 'utf8')));
  const n = (v) => Math.round(v).toLocaleString('en-US');
  console.log(`| Scenario | ${a.label} rows read (cold / warm) | ${b.label} rows read (cold / warm) | Change (warm) |`);
  console.log('|---|---|---|---|');
  for (const s of a.scenarios) {
    const t = b.scenarios.find((x) => x.name === s.name);
    if (!t) continue;
    const change = s.warm.rowsRead === 0 ? '-' : `${((t.warm.rowsRead / s.warm.rowsRead - 1) * 100).toFixed(0)}%`;
    console.log(`| ${s.name} | ${n(s.cold.rowsRead)} / ${n(s.warm.rowsRead)} | ${n(t.cold.rowsRead)} / ${n(t.warm.rowsRead)} | ${change} |`);
  }
  process.exit(0);
}

function newestKb() {
  const dir = 'C:\\Project\\kb\\data';
  const builds = readdirSync(dir).filter((n) => /^kb(-new\d*)?\.db$/.test(n)).map((n) => ({ n, t: statSync(`${dir}\\${n}`).mtimeMs }));
  return `${dir}\\${builds.sort((a, b) => b.t - a.t)[0].n}`;
}
const LABEL = arg('--label', 'run');
const KB = arg('--kb', newestKb());
const OUT = arg('--out', `dist/bench-${LABEL}.json`);
const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const PORT = 8822;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'e2e-real-proxy-key';
const ORIGIN = 'http://127.0.0.1:8812';
const REPEATS = 5;

async function launch() {
  const child = spawn(process.execPath, ['scripts/e2e-real-backend.mjs', String(PORT)], { cwd: ROOT, env: { ...process.env, E2E_KB_DB: KB }, stdio: 'ignore' });
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(`${BASE}/v1/health`, { headers: { 'x-api-key': KEY } })).ok) return child; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  await stopTree(child);
  throw new Error('Worker did not start');
}
const sql = async (db, statement, params = []) => {
  const r = await fetch(`${BASE}/__test/sql`, { method: 'POST', body: JSON.stringify({ db, sql: statement, params }) });
  if (!r.ok) throw new Error(`sql ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return (await r.json()).rows;
};
const costs = async (reset = false) => (await fetch(`${BASE}/__test/costs`, { method: reset ? 'POST' : 'GET' })).json();
const hash = (token) => createHash('sha256').update(token).digest('hex');

async function seedUser(ref) {
  const now = Date.now();
  const token = `tok-${ref}-${'x'.repeat(24)}`;
  await sql('users', 'INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)', [ref, `sub-${ref}`, now]);
  const [{ id }] = await sql('users', 'SELECT id FROM users WHERE public_ref = ?', [ref]);
  await sql('users', `INSERT INTO sessions (id_hash, user_id, name, email, created_at, last_seen_at, expires_at) VALUES (?, ?, 'Bench', 'bench@example.com', ?, ?, ?)`,
    [hash(token), id, now, now, now + 14 * 86_400_000]);
  return { id: Number(id), token };
}

async function get(path, user) {
  const started = performance.now();
  const response = await fetch(`${BASE}${path}`, { headers: { 'x-api-key': KEY, 'x-client-ip': '10.9.9.9', origin: ORIGIN, ...(user ? { cookie: `sid=${user.token}` } : {}) } });
  const text = await response.text();
  return { status: response.status, ms: performance.now() - started, bytes: text.length };
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function main() {
  const server = await launch();
  try {
    const questions = await sql('content', `SELECT r.id, r.category FROM resources r JOIN sources s ON s.id = r.source_id WHERE s.display_mode IN ('full','link') AND r.category IN ('leetcode','ai','hld','system-design') ORDER BY r.id`);
    const typeOf = (c) => (c === 'leetcode' ? 'company_dsa' : c === 'ai' ? 'ai' : 'system_design');
    // Same order as the load test: coding questions first, so the "light" account's 25 marks are the first 25 coding questions.
    const rank = (c) => (c === 'leetcode' ? 0 : c === 'ai' ? 1 : 2);
    questions.sort((a, b) => rank(a.category) - rank(b.category) || a.id - b.id);
    const companies = await sql('content', 'SELECT slug FROM companies ORDER BY id');
    const light = await seedUser('bench-light');
    const heavy = await seedUser('bench-heavy');
    await sql('users', `INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at)
      SELECT ?, json_extract(value,'$[0]'), json_extract(value,'$[1]'), 'done', 1, 'seed', ? FROM json_each(?)`,
      [light.id, Date.now(), JSON.stringify(questions.slice(0, 25).map((q) => [typeOf(q.category), q.id]))]);
    await sql('users', `INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at)
      SELECT ?, json_extract(value,'$[0]'), json_extract(value,'$[1]'), CASE WHEN json_extract(value,'$[1]') % 5 = 0 THEN 'revisit' ELSE 'done' END, 1, 'seed', ? FROM json_each(?)`,
      [heavy.id, Date.now(), JSON.stringify(questions.map((q) => [typeOf(q.category), q.id]))]);
    await sql('users', `INSERT INTO user_companies (user_id, company_slug, tracked, rev, last_op, updated_at) SELECT ?, value, 1, 1, 'seed', ? FROM json_each(?)`,
      [heavy.id, Date.now(), JSON.stringify(companies.slice(0, 60).map((c) => c.slug))]);

    const scenarios = [
      { name: 'Company listing (page of 24)', path: '/v1/companies?limit=24' },
      { name: 'Company listing, search "go"', path: '/v1/companies?limit=24&q=go' },
      { name: 'Company question list + count (Google, coding)', path: '/v1/companies/google/dsa?limit=20' },
      { name: 'Company question list, filtered (Google, medium)', path: '/v1/companies/google/dsa?limit=20&difficulty=medium' },
      { name: 'Graph (40 companies)', path: '/v1/graph?limit=40' },
      { name: 'Company page (Google profile)', path: '/v1/companies/google' },
      { name: 'Company system design list (Google)', path: '/v1/companies/google/hld?limit=20' },
      { name: 'Company AI list (Google)', path: '/v1/companies/google/ai?limit=20' },
      { name: 'Company behavioral (Google)', path: '/v1/companies/google/behavioral' },
      { name: 'AI prep list (24)', path: '/v1/prep/ai?limit=24' },
      { name: 'System design prep list (24)', path: '/v1/prep/system-design?limit=24' },
      { name: 'One question (coding)', path: '/v1/resources/100' },
      { name: 'One question (AI, with answer)', path: '/v1/resources/3900' },
      { name: 'Sources', path: '/v1/sources' },
      { name: 'Dashboard, light account (25 marks)', path: '/v1/me/dashboard', user: light, daily: true },
      { name: 'Dashboard, heaviest account (all marked, 60 tracked)', path: '/v1/me/dashboard', user: heavy, daily: true },
    ];
    const out = [];
    for (const s of scenarios) {
      const calls = [];
      for (let i = 0; i < REPEATS; i++) {
        if (s.daily) await sql('users', 'DELETE FROM dashboard_budget'); // the daily budget is tested elsewhere; here each view is measured alone
        await costs(true);
        const r = await get(s.path, s.user);
        const c = await costs();
        calls.push({ status: r.status, ms: r.ms, bytes: r.bytes, rowsRead: c.rowsRead, queries: c.queries, byQuery: c.byQuery });
      }
      const ok = calls.every((c) => c.status === 200);
      const warm = calls.slice(1);
      out.push({
        name: s.name, path: s.path, ok,
        cold: { rowsRead: calls[0].rowsRead, queries: calls[0].queries, ms: calls[0].ms },
        warm: { rowsRead: median(warm.map((c) => c.rowsRead)), queries: median(warm.map((c) => c.queries)), ms: median(warm.map((c) => c.ms)), bytes: calls[1].bytes },
        warmQueries: Object.entries(calls[REPEATS - 1].byQuery).map(([sqlText, v]) => ({ sql: sqlText, runs: v.runs, rowsRead: v.rowsRead })).sort((x, y) => y.rowsRead - x.rowsRead),
      });
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${s.name.padEnd(56)} cold ${String(calls[0].rowsRead).padStart(7)} rows | warm ${String(out.at(-1).warm.rowsRead).padStart(7)} rows, ${out.at(-1).warm.queries} q, ${out.at(-1).warm.ms.toFixed(0)} ms`);
    }
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify({ label: LABEL, at: new Date().toISOString(), kb: KB, questions: questions.length, companies: companies.length, scenarios: out }, null, 1));
    console.log(`\nwritten ${OUT}`);
    if (!out.every((s) => s.ok)) process.exitCode = 1;
  } finally {
    await stopTree(server);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
