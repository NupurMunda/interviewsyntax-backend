// Local load test of the signed-in API against the REAL Worker on local D1 (workerd), with realistic content.
// Nothing remote: the content is read from the local KB file, every database and the Worker run on this machine.
//
//   node scripts/load-test.mjs [--kb <path to kb.db>] [--out <markdown file>]
//
// Run 1 (relaxed rate limits): concurrent progress writes, same-question 409 conflicts, retries with one opId, dashboard
//   and progress reads for light and heavy accounts, with D1 queries / rows read / rows written per request.
// Run 2 (production rate limits 60/min and 10/min): the limits actually stop callers, per user and per address.
// Local numbers show relative cost and correctness under concurrency, not Cloudflare latency.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { stopTree } from './lib/wrangler.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
// Default: the most recently built knowledge base (kb.db itself is an old build that lacks newer tables).
function newestKb() {
  const dir = 'C:\\Project\\kb\\data';
  const builds = readdirSync(dir).filter((n) => /^kb(-new\d*)?\.db$/.test(n)).map((n) => ({ n, t: statSync(`${dir}\\${n}`).mtimeMs }));
  return `${dir}\\${builds.sort((a, b) => b.t - a.t)[0].n}`;
}
const KB = arg('--kb', newestKb());
const OUT = arg('--out');
const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const PORT = 8821;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = 'http://127.0.0.1:8812';
const KEY = 'e2e-real-proxy-key';
const lines = [];
const say = (text = '') => { console.log(text); lines.push(text); };

async function launch(env) {
  const child = spawn(process.execPath, ['scripts/e2e-real-backend.mjs', String(PORT)], { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'ignore' });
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
async function seedUsers(count, prefix) {
  const now = Date.now();
  const users = Array.from({ length: count }, (_, i) => ({ ref: `${prefix}-${i}`, token: `tok-${prefix}-${i}-${'x'.repeat(24)}` }));
  await sql('users', `INSERT INTO users (public_ref, google_sub, created_at) SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), ? FROM json_each(?)`, [now, JSON.stringify(users.map((u) => [u.ref, `sub-${u.ref}`]))]);
  const ids = await sql('users', `SELECT id, public_ref FROM users WHERE public_ref LIKE ?`, [`${prefix}-%`]);
  const idOf = new Map(ids.map((r) => [r.public_ref, Number(r.id)]));
  await sql('users', `INSERT INTO sessions (id_hash, user_id, name, email, created_at, last_seen_at, expires_at) SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), 'Load', 'load@example.com', ?, ?, ? FROM json_each(?)`,
    [now, now, now + 14 * 86_400_000, JSON.stringify(users.map((u) => [hash(u.token), idOf.get(u.ref)]))]);
  // Each person comes from their own address, as real visitors do (the proxy forwards it as x-client-ip).
  return users.map((u, i) => ({ ...u, id: idOf.get(u.ref), ip: `10.${prefix.length}.${Math.floor(i / 250)}.${(i % 250) + 1}` }));
}

const call = async (user, method, path, body, ip = user.ip) => {
  const started = performance.now();
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'x-api-key': KEY, 'x-client-ip': ip, cookie: `sid=${user.token}`, origin: ORIGIN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await response.text();
  return { status: response.status, ms: performance.now() - started, json: text.startsWith('{') ? JSON.parse(text) : null, headers: response.headers, bytes: text.length };
};

async function pool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => { while (next < tasks.length) { const i = next++; results[i] = await tasks[i](); } }));
  return results;
}
const pct = (values, p) => { const s = [...values].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0; };
const tally = (rs) => Object.entries(rs.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {})).map(([s, n]) => `${s}×${n}`).join(' ');
const f = (n, d = 1) => Number(n).toFixed(d);

async function measure(label, tasks, concurrency, { perRequest = true } = {}) {
  await costs(true);
  const started = performance.now();
  const results = await pool(tasks, concurrency);
  const seconds = (performance.now() - started) / 1000;
  const c = await costs();
  const ms = results.map((r) => r.ms);
  const n = results.length;
  say(`| ${label} | ${n} @${concurrency} | ${tally(results)} | ${f(n / seconds, 0)}/s | ${f(pct(ms, 50))} / ${f(pct(ms, 95))} / ${f(pct(ms, 99))} ms | ${perRequest ? `${f(c.queries / n, 2)} q, ${f(c.rowsRead / n, 1)} read, ${f(c.rowsWritten / n, 1)} written` : '-'} |`);
  return { results, c };
}

const failures = [];
const check = (ok, what) => { say(`- ${ok ? 'PASS' : 'FAIL'}: ${what}`); if (!ok) failures.push(what); };

// ---------------------------------------------------------------------------------------------------------------------
async function run1() {
  say('## Run 1 — relaxed rate limits (throughput and correctness)');
  const questions = {
    company_dsa: await sql('content', `SELECT r.id FROM resources r JOIN sources s ON s.id=r.source_id WHERE s.display_mode IN ('full','link') AND r.category='leetcode' ORDER BY r.id`),
    ai: await sql('content', `SELECT r.id FROM resources r JOIN sources s ON s.id=r.source_id WHERE s.display_mode IN ('full','link') AND r.category='ai' ORDER BY r.id`),
    system_design: await sql('content', `SELECT r.id FROM resources r JOIN sources s ON s.id=r.source_id WHERE s.display_mode IN ('full','link') AND r.category IN ('hld','system-design') ORDER BY r.id`),
  };
  const all = Object.entries(questions).flatMap(([type, rows]) => rows.map((r) => ({ type, id: Number(r.id) })));
  const [companies, [{ n: companyLinks }]] = [await sql('content', 'SELECT slug FROM companies ORDER BY id'), await sql('content', 'SELECT COUNT(*) AS n FROM company_resources')];
  say(`Content: ${all.length} questions (${Object.entries(questions).map(([t, r]) => `${t} ${r.length}`).join(', ')}), ${companies.length} companies, ${companyLinks} company links.`);
  say();
  say('| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |');
  say('|---|---|---|---|---|---|');

  // 1. Concurrent progress writes: 40 people, 25 questions each, 40 requests in flight.
  const people = await seedUsers(40, 'w');
  const writes = people.flatMap((u, ui) => Array.from({ length: 25 }, (_, k) => {
    const q = all[(ui * 25 + k) % all.length];
    return () => call(u, 'PUT', '/v1/me/progress', { type: q.type, id: q.id, status: k % 3 === 0 ? 'revisit' : 'done', baseRev: 0, opId: `op-w-${ui}-${k}` });
  }));
  const w = await measure('progress writes (distinct people)', writes, 40);
  check(w.results.every((r) => r.status === 200), 'all 1000 concurrent writes by different people succeed');
  const stored = Number((await sql('users', `SELECT COUNT(*) AS n FROM user_progress WHERE user_id IN (SELECT id FROM users WHERE public_ref LIKE 'w-%')`))[0].n);
  check(stored === 1000, `all 1000 writes are stored (found ${stored})`);

  // 2. Conflicts: 40 devices of ONE person write the same question from revision 0 at the same moment.
  const [solo] = await seedUsers(1, 'c');
  const q0 = all[0];
  const race = Array.from({ length: 40 }, (_, i) => () => call(solo, 'PUT', '/v1/me/progress', { type: q0.type, id: q0.id, status: i % 2 ? 'done' : 'revisit', baseRev: 0, opId: `op-race-${i}` }));
  const r1 = await measure('same question, 40 devices at rev 0', race, 40);
  const won = r1.results.filter((r) => r.status === 200).length;
  const lost = r1.results.filter((r) => r.status === 409);
  check(won === 1 && lost.length === 39, `exactly one device wins, 39 get 409 (won ${won}, 409 ${lost.length})`);
  check(lost.every((r) => r.json?.error?.current?.rev === 1 || r.json?.current?.rev === 1 || JSON.stringify(r.json).includes('"rev":1')), 'every 409 reports the current revision (1)');
  const rev1 = (await sql('users', `SELECT rev FROM user_progress WHERE user_id = ${solo.id}`)).map((r) => Number(r.rev));
  check(rev1.length === 1 && rev1[0] === 1, `one row at revision 1 (no lost or doubled write): ${JSON.stringify(rev1)}`);

  const q1 = all[1];
  const retry = Array.from({ length: 20 }, () => () => call(solo, 'PUT', '/v1/me/progress', { type: q1.type, id: q1.id, status: 'done', baseRev: 0, opId: 'op-same-retry' }));
  const r2 = await measure('same write retried 20×, one opId', retry, 20);
  check(r2.results.every((r) => r.status === 200), 'a retried write with the same opId never conflicts with itself');
  check(r2.results.filter((r) => r.json?.data?.duplicate === false).length === 1, 'exactly one is applied, the rest are reported as duplicates');
  const racing = Array.from({ length: 30 }, (_, i) => () => call(solo, 'PUT', '/v1/me/progress', { type: q0.type, id: q0.id, status: i % 2 ? 'done' : 'none', baseRev: 1, opId: `op-race2-${i}` }));
  const r3 = await measure('same question, 30 devices at rev 1', racing, 30);
  check(r3.results.filter((r) => r.status === 200).length === 1 && r3.results.filter((r) => r.status === 409).length === 29, 'second round: one winner, 29 conflicts');

  // 3. Reads. A light account (25 rows) and a heavy one (every question marked: the worst case for the JSON join).
  const [heavy] = await seedUsers(1, 'h');
  await sql('users', `INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at)
    SELECT ?, json_extract(value,'$[0]'), json_extract(value,'$[1]'), CASE WHEN json_extract(value,'$[1]') % 5 = 0 THEN 'revisit' ELSE 'done' END, 1, 'seed', ? FROM json_each(?)`,
    [heavy.id, Date.now(), JSON.stringify(all.map((q) => [q.type, q.id]))]);
  const tracked = companies.slice(0, 60).map((c) => c.slug);
  await sql('users', `INSERT INTO user_companies (user_id, company_slug, tracked, rev, last_op, updated_at) SELECT ?, value, 1, 1, 'seed', ? FROM json_each(?)`, [heavy.id, Date.now(), JSON.stringify(tracked)]);
  const light = people[0];
  say('');
  say('| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |');
  say('|---|---|---|---|---|---|');
  const rows = [
    ['dashboard, light account (25 rows)', light, '/v1/me/dashboard'],
    ['dashboard, heavy account (all questions, 60 tracked companies)', heavy, '/v1/me/dashboard'],
    ['progress list, light account', light, '/v1/me/progress'],
    ['progress list, heavy account', heavy, '/v1/me/progress'],
  ];
  const sizes = {};
  for (const [label, user, path] of rows) {
    await call(user, 'GET', path); // warm the isolate and the totals memo; the measured requests are the steady state
    const m = await measure(label, Array.from({ length: 100 }, () => () => call(user, 'GET', path)), 20);
    sizes[label] = m.results[0].bytes;
    if (label.startsWith('dashboard, heavy')) {
      const d = m.results[0].json.data;
      const sum = (t) => d.totals[t].done + d.totals[t].revisit;
      const expected = { done: all.filter((q) => q.id % 5 !== 0).length, revisit: all.filter((q) => q.id % 5 === 0).length };
      const got = { done: Object.values(d.totals).reduce((n, t) => n + t.done, 0), revisit: Object.values(d.totals).reduce((n, t) => n + t.revisit, 0) };
      check(got.done === expected.done && got.revisit === expected.revisit, `heavy dashboard counts match the seeded data (done ${got.done}/${expected.done}, revisit ${got.revisit}/${expected.revisit})`);
      void sum;
    }
  }
  say('');
  say(`Response sizes (bytes): ${Object.entries(sizes).map(([k, v]) => `${k} ${v}`).join('; ')}`);

  // 4. A mixed minute of use: 80% reads, 20% writes, 60 people-worth of concurrency.
  const mixedUsers = people.slice(0, 20);
  const mixed = Array.from({ length: 600 }, (_, i) => {
    const u = mixedUsers[i % mixedUsers.length];
    if (i % 5 === 0) return () => call(u, 'PUT', '/v1/me/progress', { type: all[i % all.length].type, id: all[i % all.length].id, status: 'done', baseRev: 0, opId: `op-mixed-${i}` });
    return () => call(u, 'GET', i % 2 ? '/v1/me/dashboard' : '/v1/me/progress');
  });
  say('');
  say('| Scenario | Requests @concurrency | Statuses | Throughput | Latency p50 / p95 / p99 | D1 cost per request |');
  say('|---|---|---|---|---|---|');
  const mx = await measure('mixed: 20% writes, 40% dashboard, 40% progress', mixed, 30);
  check(mx.results.every((r) => r.status === 200 || r.status === 409), 'mixed load: only 200 or expected 409 (no 5xx)');
  check(!mx.results.some((r) => r.status >= 500), 'no 5xx in the whole mixed run');
}

async function run2() {
  say('');
  say('## Run 2 — production rate limits (240/min per address for /v1/me*, 30/min sign-in per address, 30/min list and 10/min dashboard per person, 60/min writes per person) and the daily dashboard budget');
  const [a, b, c] = await seedUsers(3, 'rl');
  const first = [];
  for (let i = 0; i < 40; i++) first.push(await call(a, 'GET', '/v1/me/progress'));
  const limited = first.filter((r) => r.status === 429);
  say(`- one person, 40 rapid progress-list reads: ${first.filter((r) => r.status === 200).length}×200, ${limited.length}×429`);
  check(first.filter((r) => r.status === 200).length === 30 && limited.length === 10, 'the progress list is limited to 30 per minute per person');
  check(limited.every((r) => Number(r.headers.get('retry-after')) >= 1), 'every 429 carries Retry-After');
  check((await call(b, 'GET', '/v1/me/progress')).status === 200, 'a visitor on a different address is not affected');
  const sameAddress = await call(c, 'GET', '/v1/me/progress', undefined, a.ip);
  say(`- a different person behind the SAME address while the first person is rate limited: ${sameAddress.status}`);
  check(sameAddress.status === 200, 'a per-person limit does not throttle someone else on the same address');
  const room = await seedUsers(8, 'room');
  const classroom = [];
  for (let view = 0; view < 6; view++) for (const u of room) for (const p of ['/v1/me', '/v1/me/progress', '/v1/me/companies']) classroom.push(await call(u, 'GET', p, undefined, '10.50.0.1'));
  say(`- 8 people behind ONE address, 6 page views each (${classroom.length} requests in one minute): ${tally(classroom)}`);
  check(classroom.every((r) => r.status === 200), 'eight people sharing one address can use the site without being throttled');
  const flood = [];
  for (let i = 0; i < 260; i++) flood.push(await call(room[0], 'GET', '/v1/me', undefined, '10.50.0.2'));
  say(`- one address flooding /v1/me with 260 requests: ${tally(flood)}`);
  check(flood.filter((r) => r.status === 200).length === 240, 'the per-address guard allows 240 signed-in requests per minute');
  const write = await call(a, 'PUT', '/v1/me/progress', { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: 'op-limited-1' });
  check(write.status === 200, 'writes use their own per-person limit and are not blocked by the list limit');
  check(write.headers.get('cache-control') === 'private, no-store', 'write responses are private and uncacheable');

  // The per-person write limit holds even when the person's address keeps changing (phone moving between networks).
  const [mover] = await seedUsers(1, 'mv');
  const moves = [];
  for (let i = 0; i < 70; i++) moves.push(await call(mover, 'PUT', '/v1/me/progress', { type: 'ai', id: 1, status: i % 2 ? 'done' : 'revisit', baseRev: i, opId: `op-move-${String(i).padStart(3, '0')}` }, `172.16.${i}.1`));
  say(`- one person writing from 70 different addresses: ${tally(moves)}`);
  check(moves.filter((r) => r.status === 429).length === 10 && moves.filter((r) => r.status === 200).length === 60, 'writes are limited to 60 per minute per person, whatever the address');

  // The dashboard: the per-person rate limit, then the daily read budget (the shared-D1 protection).
  const [heavyUser] = await seedUsers(1, 'hv');
  const everything = await sql('content', `SELECT category, id FROM resources WHERE category IN ('leetcode','ai','hld','system-design') AND source_id IN (SELECT id FROM sources WHERE display_mode IN ('full','link'))`);
  await sql('users', `INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at) SELECT ?, CASE json_extract(value,'$[0]') WHEN 'leetcode' THEN 'company_dsa' WHEN 'ai' THEN 'ai' ELSE 'system_design' END, json_extract(value,'$[1]'), 'done', 1, 'seed', ? FROM json_each(?)`, [heavyUser.id, Date.now(), JSON.stringify(everything.map((q) => [q.category, Number(q.id)]))]);
  await costs(true);
  const views = [];
  const burstStart = Date.now();
  for (let i = 0; i < 60; i++) views.push(await call(heavyUser, 'GET', '/v1/me/dashboard'));
  // The limit is per minute window: a burst that happens to cross a minute boundary is allowed 10 in each window it touches.
  const windows = Math.floor(Date.now() / 60_000) - Math.floor(burstStart / 60_000) + 1;
  const spent = await costs();
  const okViews = views.filter((r) => r.status === 200).length;
  const [budgetRow] = await sql('users', `SELECT rows_read FROM dashboard_budget WHERE user_id = ${heavyUser.id}`);
  say(`- one heavy account asking for the dashboard 60 times: ${tally(views)}; charged ${budgetRow?.rows_read} rows today; D1 cost counters ${JSON.stringify(spent).slice(0, 200)}`);
  check(okViews >= 1 && okViews <= 10 * windows, `a heavy account gets at most 10 dashboard views in a minute (got ${okViews} across ${windows} minute window${windows > 1 ? 's' : ''})`);
  check(views.every((r) => r.status === 200 || r.status === 429), 'refused dashboard views are 429, never 5xx');
  check(views.every((r) => r.headers.get('cache-control') === 'private, no-store' && r.headers.get('netlify-cdn-cache-control') === 'no-store'), 'every dashboard answer, refusals included, is private and uncacheable');
  check(Number(budgetRow?.rows_read ?? 0) > 0, 'the dashboard budget recorded what the views read');
  await sql('users', `UPDATE dashboard_budget SET rows_read = 499000 WHERE user_id = ${heavyUser.id}`);
  await new Promise((r) => setTimeout(r, 61_000));   // the per-minute limit starts again; the daily budget does not
  const beforeCap = await sql('users', `SELECT day, rows_read FROM dashboard_budget WHERE user_id = ${heavyUser.id}`);
  const afterCap = await call(heavyUser, 'GET', '/v1/me/dashboard');
  say(`- budget rows before: ${JSON.stringify(beforeCap)}; after: ${JSON.stringify(await sql('users', `SELECT day, rows_read FROM dashboard_budget WHERE user_id = ${heavyUser.id}`))}`);
  say(`- the same account with 499,000 of its 500,000 daily rows used: ${afterCap.status} ${afterCap.json?.error?.code ?? ''}`);
  check(afterCap.status === 429 && afterCap.json?.error?.code === 'dashboard_budget', 'once the daily budget is used up the dashboard answers 429 dashboard_budget');
  check(Number(afterCap.headers.get('retry-after')) > 0, 'the budget refusal says when to come back');
  check((await call(room[1], 'GET', '/v1/me/dashboard')).status === 200, 'another account can still open its dashboard');
  check((await call(heavyUser, 'GET', '/v1/me/progress')).status === 200, 'the progress list and syncing still work for an account whose dashboard budget is used up');

  const auth = [];
  for (let i = 0; i < 14; i++) auth.push(await fetch(`${BASE}/v1/auth/google?next=%2F`, { headers: { 'x-api-key': KEY, 'x-client-ip': '10.9.9.9' }, redirect: 'manual' }));
  const signIn = auth.filter((r) => r.status === 302).length;
  say(`- 14 sign-in starts from one address: ${signIn}×302, ${auth.filter((r) => r.status === 429).length}×429`);
  check(signIn === 14, 'a shared address can start 14 sign-ins in a minute (the limit is 30 including callbacks)');
  const more = [];
  for (let i = 0; i < 20; i++) more.push(await fetch(`${BASE}/v1/auth/google?next=%2F`, { headers: { 'x-api-key': KEY, 'x-client-ip': '10.9.9.9' }, redirect: 'manual' }));
  check(more.filter((r) => r.status === 429).length === 4, 'sign-in endpoints stop at 30 per minute per address');
  const other = await fetch(`${BASE}/v1/auth/google?next=%2F`, { headers: { 'x-api-key': KEY, 'x-client-ip': '10.9.9.10' }, redirect: 'manual' });
  check(other.status === 302, 'another address can still start sign-in');
}

// ---------------------------------------------------------------------------------------------------------------------
say(`# Local load test (${new Date().toISOString().slice(0, 10)})`);
say(`Real Worker on local D1 (workerd), content from ${KB.replace(/^.*[\\/]/, '')} (read-only), nothing remote.`);
say();
let child = await launch({ E2E_KB_DB: KB });
try { await run1(); } finally { await stopTree(child); }
await new Promise((r) => setTimeout(r, 2000));
child = await launch({ E2E_KB_DB: KB, E2E_LIMITS: 'production' });
try { await run2(); } finally { await stopTree(child); }
say();
say(failures.length ? `**${failures.length} check(s) FAILED**` : '**All checks passed.**');
if (OUT) writeFileSync(OUT, `${lines.join('\n')}\n`);
process.exit(failures.length ? 1 : 0);
