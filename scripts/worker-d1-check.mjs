// Actual Worker integration test: runs src/db.ts (d1Db), src/deletion.ts and src/cron.ts inside workerd, against
// real local D1 bindings, through `wrangler dev --local`. Throwaway state, no network, no Cloudflare account.
// Usage: npm run test:worker-d1
import { execFileSync } from 'node:child_process';
import { runWrangler, startWrangler, stopTree } from './lib/wrangler.mjs';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const config = join(root, 'tests/worker-d1/wrangler.toml');
const state = mkdtempSync(join(tmpdir(), 'iw-w-'));
const port = 8799;
const run = (...a) => runWrangler([...a, '--config', config, '--local', '--persist-to', state], { cwd: root });

let failed = false;
const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); failed ||= !ok; };
// What the dev server prints is kept, so a failure on another machine (CI) can be diagnosed.
const devLog = join(state, 'dev.log');
const logFd = openSync(devLog, 'w');
let server;
let ready = false;
try {
  run('d1', 'execute', 'USERS_DB', '--file', 'migrations/users/0001_users.sql');
  run('d1', 'execute', 'USERS_DB', '--file', 'migrations/users/0002_user_lessons.sql');
  run('d1', 'execute', 'DB', '--file', 'migrations/content/0001_deletion_ledger.sql');
  // Public content for the dashboard check: the test fixture, exported the same way production content is.
  const contentSql = join(state, 'content.sql');
  execFileSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/export-d1.mjs'), contentSql], { cwd: root, env: { ...process.env, KB_DB_PATH: join(root, 'fixtures/sample.db') }, stdio: ['ignore', 'ignore', 'inherit'] });
  run('d1', 'execute', 'DB', '--file', contentSql);
  server = startWrangler(['dev', '--config', config, '--local', '--persist-to', state, '--port', String(port)], { cwd: root, stdio: ['ignore', logFd, logFd] });
  const get = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
  for (let i = 0; i < 60 && !ready; i++) { try { await fetch(`http://127.0.0.1:${port}/x`); ready = true; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
  check('worker starts', ready);

  const a = await get('/adapter');
  check('d1Db.batch commits a batch through the real D1 binding', a.batchResults === 2);
  check('a failing batch (foreign key) rolls back as a whole', a.failed === true && a.usersAfter === 2);
  check('d1Db.run returns rows', a.rows.length === 1);

  const d = await get('/deletion');
  check('deleteAccount completes across both real databases', d.result.state === 'complete' && d.ledgerUsers === 1 && d.ledgerContent === 1 && d.progress === 0);
  check('a restored account is removed at sign-in', d.admission.admit === 'new');

  const k = await get('/cas');
  check('first write inserts at revision 1, a retry is a duplicate, an update bumps it (RETURNING works on D1)', k.first.outcome === 'applied' && k.first.rev === 1 && k.retry.outcome === 'duplicate' && k.update.rev === 2);
  check('a stale revision conflicts on D1 and overwrites nothing', k.stale.outcome === 'conflict' && k.stale.value === 'revisit' && k.stale.rev === 2);
  check('20 concurrent first writes: exactly one wins on D1', k.winners === 1);
  check('company write works on D1', k.company.outcome === 'applied' && k.company.value === 1);
  check('tombstone pruning works on D1 and a stale non-zero revision cannot recreate the row', k.pruned === 1 && k.staleAfterPrune.outcome === 'conflict' && k.rowsAfter === 0);

  const dash = await get('/dashboard');
  check('dashboard (json_each across both D1 databases) counts correctly and ignores hidden ids', dash.totals.company_dsa.done === 2 && dash.totals.company_dsa.revisit === 1 && dash.totals.ai.done === 1 && dash.totals.company_dsa.total === 8);
  check('dashboard lists companies with progress', dash.companies.map((c) => c.slug).join() === 'acme,globex');

  const c = await get('/cron');
  check('scheduled() resumes an incomplete deletion', c.usersLeft === 4 && c.ledgerContent === 2);
  const an = await get('/analytics');
  check('registration counted once on D1 even when created twice (changes() inside a batch works)', an.registrations === 1 && an.total === 1);
  check('activity counters add up on D1, one row per person per day', an.counters.marks_done === 3 && an.counters.marks_revisit === 1 && an.counters.companies_tracked === 1 && an.counters.dashboard_opens === 1 && an.dauToday === 1);
  check('the report queries (strftime, EXISTS, joins) run on D1', an.weekly >= 1 && an.monthly >= 1 && typeof an.d1 === 'number');
  check('days older than 13 months are folded into anonymous totals on D1 and their per-person rows deleted', an.folded === 1 && an.old.active_users === 1 && an.old.marks_done === 4 && an.oldLeft === 0);
  check('account deletion removes the activity rows on D1 (foreign key cascade)', an.deleted === 'complete' && an.afterDelete === 0);
} catch (error) {
  console.log(`FAIL unexpected error: ${error.stack ?? error}`);
  failed = true;
} finally {
  await stopTree(server);
  closeSync(logFd);
  if (failed) console.log(['--- dev server output (last 40 lines) ---', ...readFileSync(devLog, 'utf8').split('\n').slice(-40), '---'].join('\n'));
  await new Promise((r) => setTimeout(r, 2000));
  try { rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* temp dir; the OS cleans it */ }
}
// The cleanup itself is under test: nothing may still answer on the port.
const stillUp = await fetch(`http://127.0.0.1:${port}/x`).then(() => true, () => false);
console.log(`${stillUp ? 'FAIL' : 'ok  '} worker and workerd are stopped`);
process.exit(failed || stillUp ? 1 : 0);
