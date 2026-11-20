// Real Worker on local D1 (workerd): what happens when the dashboard budget table is unavailable. Expected: the dashboard answers
// 503 (it is never served unmetered), every other signed-in route keeps working, and the dashboard recovers when the table is back.
// Isolated temp databases, nothing remote. Usage: node scripts/budget-failure-check.mjs   (about a minute)
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stopTree } from './lib/wrangler.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const PORT = 8823;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = 'http://127.0.0.1:8812';
const KEY = 'e2e-real-proxy-key';
const failures = [];
const check = (ok, what, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${ok ? '' : `   <- ${detail}`}`); if (!ok) failures.push(what); };

const child = spawn(process.execPath, ['scripts/e2e-real-backend.mjs', String(PORT)], { cwd: ROOT, env: process.env, stdio: 'ignore' });
try {
  let up = false;
  for (let i = 0; i < 240 && !up; i++) {
    try { up = (await fetch(`${BASE}/v1/health`, { headers: { 'x-api-key': KEY } })).ok; } catch { /* not up yet */ }
    if (!up) await new Promise((r) => setTimeout(r, 1000));
  }
  check(up, 'the real Worker starts on local D1');
  if (!up) throw new Error('Worker did not start');

  const sql = async (statement, params = []) => {
    const r = await fetch(`${BASE}/__test/sql`, { method: 'POST', body: JSON.stringify({ db: 'users', sql: statement, params }) });
    if (!r.ok) throw new Error(`sql ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return (await r.json()).rows;
  };
  const now = Date.now();
  const token = `tok-budget-${'x'.repeat(24)}`;
  await sql(`INSERT INTO users (public_ref, google_sub, created_at) VALUES ('budget-ref', 'budget-sub', ?)`, [now]);
  const [{ id }] = await sql(`SELECT id FROM users WHERE public_ref = 'budget-ref'`);
  await sql(`INSERT INTO sessions (id_hash, user_id, name, email, created_at, last_seen_at, expires_at) VALUES (?, ?, 'Budget', 'budget@example.com', ?, ?, ?)`,
    [createHash('sha256').update(token).digest('hex'), id, now, now, now + 14 * 86_400_000]);

  const call = (method, path, body) => fetch(`${BASE}${path}`, {
    method, redirect: 'manual',
    headers: { 'x-api-key': KEY, 'x-client-ip': '10.77.0.1', cookie: `sid=${token}`, origin: ORIGIN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const write = (n) => call('PUT', '/v1/me/progress', { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: `budget-op-${n}0000` });

  check((await call('GET', '/v1/me/dashboard')).status === 200, 'baseline: the dashboard works and is charged');
  check(Number((await sql('SELECT COUNT(*) AS n FROM dashboard_budget'))[0].n) === 2, 'baseline: a person row and the service row exist');

  await sql('DROP TABLE dashboard_budget');
  const broken = await call('GET', '/v1/me/dashboard');
  check(broken.status === 503, 'table missing: the dashboard answers 503 (not 200, not served unmetered)', `status ${broken.status}`);
  check(broken.headers.get('cache-control') === 'private, no-store' && broken.headers.get('netlify-cdn-cache-control') === 'no-store', 'the failure answer is private and uncacheable');
  const w = await write(1);
  check(w.status === 200, 'table missing: a progress write still works', `status ${w.status}`);
  check((await call('GET', '/v1/me/progress')).status === 200, 'table missing: the progress list still works');
  check((await call('GET', '/v1/me/companies')).status === 200, 'table missing: the companies list still works');
  const me = await call('GET', '/v1/me');
  check(me.status === 200 && (await me.json()).data?.signedIn !== false, 'table missing: /v1/me still works');
  check((await fetch(`${BASE}/v1/health`, { headers: { 'x-api-key': KEY } })).status === 200, 'table missing: the public API is untouched');

  await sql(`CREATE TABLE dashboard_budget (day INTEGER NOT NULL, user_id INTEGER NOT NULL, rows_read INTEGER NOT NULL CHECK (rows_read >= 0), PRIMARY KEY (day, user_id)) WITHOUT ROWID`);
  check((await call('GET', '/v1/me/dashboard')).status === 200, 'table back: the dashboard recovers without a restart');

  await sql('DROP TABLE dashboard_budget');
  const out = await call('POST', '/v1/auth/logout');
  check(out.status === 200, 'table missing: logout still works', `status ${out.status}`);
  check(Number((await sql('SELECT COUNT(*) AS n FROM sessions'))[0].n) === 0, 'table missing: logout really removed the session');
} finally {
  await stopTree(child);
}
console.log(failures.length ? `\n${failures.length} check(s) FAILED` : '\nAll checks passed.');
process.exit(failures.length ? 1 : 0);
