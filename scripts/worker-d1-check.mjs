// Actual Worker integration test: runs src/db.ts (d1Db), src/deletion.ts and src/cron.ts inside workerd, against
// real local D1 bindings, through `wrangler dev --local`. Throwaway state, no network, no Cloudflare account.
// Usage: npm run test:worker-d1
import { runWrangler, startWrangler, stopTree } from './lib/wrangler.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const config = join(root, 'tests/worker-d1/wrangler.toml');
const state = mkdtempSync(join(tmpdir(), 'iw-w-'));
const port = 8799;
const run = (...a) => runWrangler([...a, '--config', config, '--local', '--persist-to', state], { cwd: root });

let failed = false;
const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); failed ||= !ok; };
let server;
try {
  run('d1', 'execute', 'USERS_DB', '--file', 'migrations/users/0001_users.sql');
  run('d1', 'execute', 'DB', '--file', 'migrations/content/0001_deletion_ledger.sql');
  server = startWrangler(['dev', '--config', config, '--local', '--persist-to', state, '--port', String(port)], { cwd: root });
  const get = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) { try { await fetch(`http://127.0.0.1:${port}/x`); ready = true; } catch { await new Promise((r) => setTimeout(r, 1000)); } }
  check('worker starts', ready);

  const a = await get('/adapter');
  check('d1Db.batch commits a batch through the real D1 binding', a.batchResults === 2);
  check('a failing batch (foreign key) rolls back as a whole', a.failed === true && a.usersAfter === 2);
  check('d1Db.run returns rows', a.rows.length === 1);

  const d = await get('/deletion');
  check('deleteAccount completes across both real databases', d.result.state === 'complete' && d.ledgerUsers === 1 && d.ledgerContent === 1 && d.progress === 0);
  check('a restored account is removed at sign-in', d.admission.admit === 'new');

  const c = await get('/cron');
  check('scheduled() resumes an incomplete deletion', c.usersLeft === 2 && c.ledgerContent === 2);
} finally {
  await stopTree(server);
  await new Promise((r) => setTimeout(r, 2000));
  try { rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* temp dir; the OS cleans it */ }
}
// The cleanup itself is under test: nothing may still answer on the port.
const stillUp = await fetch(`http://127.0.0.1:${port}/x`).then(() => true, () => false);
console.log(`${stillUp ? 'FAIL' : 'ok  '} worker and workerd are stopped`);
process.exit(failed || stillUp ? 1 : 0);
