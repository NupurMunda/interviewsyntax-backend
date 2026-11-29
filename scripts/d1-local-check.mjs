// Runs the users migration and an all-or-nothing batch against the real local D1 engine (wrangler's local mode,
// a throwaway directory, no network, no Cloudflare account). Usage: npm run test:d1-local
import { runWrangler } from './lib/wrangler.mjs';
import { mkdtempSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'iw-d1-'));
const wrangler = (...args) => runWrangler(['d1', 'execute', 'USERS_DB', '--local', '--persist-to', join(dir, 'state'), ...args], { cwd: dir });
const rows = (sql) => JSON.parse(wrangler('--json', '--command', sql))[0].results[0];

writeFileSync(join(dir, 'wrangler.toml'), `name = "d1-local-test"
main = "x.js"
compatibility_date = "2025-01-01"
[[d1_databases]]
binding = "USERS_DB"
database_name = "local-only"
database_id = "00000000-0000-0000-0000-000000000000"
`);
writeFileSync(join(dir, 'x.js'), 'export default {}');
copyFileSync(new URL('../migrations/users/0001_users.sql', import.meta.url), join(dir, '0001_users.sql'));
copyFileSync(new URL('../migrations/users/0002_user_lessons.sql', import.meta.url), join(dir, '0002_user_lessons.sql'));
writeFileSync(join(dir, 'fail.sql'), `INSERT INTO users (public_ref, google_sub, created_at) VALUES ('r','s',1);
INSERT INTO user_progress VALUES (1,'ai',1,'done',1,'o',1);
INSERT INTO user_progress VALUES (999,'ai',1,'done',1,'o',1);`);

let failed = false;
const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); failed ||= !ok; };
try {
  wrangler('--file', '0001_users.sql');
  wrangler('--file', '0002_user_lessons.sql');
  check('migration applies', rows('SELECT COUNT(*) n FROM users').n === 0);
  let rejected = false;
  try { wrangler('--file', 'fail.sql'); } catch { rejected = true; }
  check('foreign key violation is rejected', rejected);
  const left = rows('SELECT (SELECT COUNT(*) FROM users) u, (SELECT COUNT(*) FROM user_progress) p');
  check('the failed batch rolled back as a whole', left.u === 0 && left.p === 0);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
