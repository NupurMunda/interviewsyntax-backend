// Starts the real Worker on local D1 (migrations applied, fixture content loaded) for the browser tests in
// roundwise-frontend, and stops it, workerd included, when this process is stopped.
// Usage: node scripts/e2e-real-backend.mjs [port]        (stop it with Ctrl+C or by killing this process)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWrangler, startWrangler, stopTree } from './lib/wrangler.mjs';

const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const config = join(root, 'tests/e2e-real/wrangler.toml');
const port = Number(process.argv[2] ?? 8811);
const state = mkdtempSync(join(tmpdir(), 'iw-e2e-'));
const run = (...a) => runWrangler([...a, '--config', config, '--local', '--persist-to', state], { cwd: root });

run('d1', 'execute', 'USERS_DB', '--file', 'migrations/users/0001_users.sql');
run('d1', 'execute', 'DB', '--file', 'migrations/content/0001_deletion_ledger.sql');
const contentSql = join(state, 'content.sql');
execFileSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/export-d1.mjs'), contentSql], { cwd: root, env: { ...process.env, KB_DB_PATH: join(root, 'fixtures/sample.db') }, stdio: 'ignore' });
run('d1', 'execute', 'DB', '--file', contentSql);

const server = startWrangler(['dev', '--config', config, '--local', '--persist-to', state, '--port', String(port), '--test-scheduled'], { cwd: root });
let stopping = false;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  await stopTree(server);
  await new Promise((r) => setTimeout(r, 1500));
  try { rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* temp dir */ }
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => stop(0));
process.on('exit', () => { try { if (!stopping && server.pid) execFileSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ } });
server.on('exit', () => stop(1));
console.log(`real Worker on ${port}`);
setInterval(() => {}, 1 << 30);
