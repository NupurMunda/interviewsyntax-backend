// Starts the real Worker on local D1 (migrations applied, fixture content loaded) for the browser tests in
// roundwise-frontend, and stops it, workerd included, when this process is stopped.
// Usage: node scripts/e2e-real-backend.mjs [port]
//   E2E_KB_DB=<path>        content to load instead of fixtures/sample.db (read-only; used by the load test)
//   E2E_LIMITS=production   use the production rate limits (see PRODUCTION below) instead of the relaxed test ones
//        (stop it with Ctrl+C or by killing this process)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWrangler, startWrangler, stopTree } from './lib/wrangler.mjs';

const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const baseConfig = join(root, 'tests/e2e-real/wrangler.toml');
const production = process.env.E2E_LIMITS === 'production';
const config = production ? join(root, 'tests/e2e-real/wrangler.production-limits.toml') : baseConfig;
// Each binding's production value (keep in step with wrangler.toml); the test file raises them for browser tests.
const PRODUCTION = { RATE_LIMITER: 60, AUTH_LIMITER: 30, ME_LIMITER: 240, LIST_LIMITER: 30, DASHBOARD_LIMITER: 10 };
if (production) writeFileSync(config, Object.entries(PRODUCTION).reduce((text, [name, limit]) => text.replace(new RegExp(String.raw`(name = "${name}"[^\[]*?limit = )\d+`), `$1${limit}`), readFileSync(baseConfig, 'utf8').replace(/^DASHBOARD_\w+_DAILY_ROWS.*\r?\n/gm, '')));
const port = Number(process.argv[2] ?? 8811);
const state = mkdtempSync(join(tmpdir(), 'iw-e2e-'));
const run = (...a) => runWrangler([...a, '--config', config, '--local', '--persist-to', state], { cwd: root });

run('d1', 'execute', 'USERS_DB', '--file', 'migrations/users/0001_users.sql');
run('d1', 'execute', 'USERS_DB', '--file', 'migrations/users/0002_user_lessons.sql');
run('d1', 'execute', 'DB', '--file', 'migrations/content/0001_deletion_ledger.sql');
const contentSql = join(state, 'content.sql');
execFileSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/export-d1.mjs'), contentSql], { cwd: root, env: { ...process.env, KB_DB_PATH: process.env.E2E_KB_DB ?? join(root, 'fixtures/sample.db') }, stdio: 'ignore' });
run('d1', 'execute', 'DB', '--file', contentSql);

const server = startWrangler(['dev', '--config', config, '--local', '--persist-to', state, '--port', String(port), '--test-scheduled'], { cwd: root });
let stopping = false;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  await stopTree(server);
  await new Promise((r) => setTimeout(r, 1500));
  if (production) try { rmSync(config, { force: true }); } catch { /* generated file */ }
  try { rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* temp dir */ }
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => stop(0));
process.on('exit', () => { try { if (!stopping && server.pid) execFileSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ } });
server.on('exit', () => stop(1));
console.log(`real Worker on ${port}`);
setInterval(() => {}, 1 << 30);
