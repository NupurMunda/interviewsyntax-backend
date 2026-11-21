// Proves migrations/content/0002_company_counts.sql and 0003_resource_companies.sql on the real local D1 engine (throwaway directory, nothing remote):
// load content exactly as an old database had it (no counts table, no ordering index), apply the migration, and check that
// the table it builds is identical to the one the export builds, that the index exists, and that the down script undoes it.
// Usage: npm run test:content-migration   (optionally KB_DB_PATH=<kb.db> to use real content instead of the fixture)
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWrangler } from './lib/wrangler.mjs';

const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const dir = mkdtempSync(join(tmpdir(), 'iw-cmig-'));
const state = join(dir, 'state');
const wrangler = (...args) => runWrangler(['d1', 'execute', 'DB', '--local', '--persist-to', state, ...args], { cwd: dir });
const one = (sql) => JSON.parse(wrangler('--json', '--command', sql))[0].results[0];

writeFileSync(join(dir, 'wrangler.toml'), `name = "cmig"\nmain = "x.js"\ncompatibility_date = "2025-01-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "local-only"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n`);
writeFileSync(join(dir, 'x.js'), 'export default {}');
for (const f of ['migrations/content/0002_company_counts.sql', 'migrations/down/content/0002_company_counts.sql', 'migrations/content/0003_resource_companies.sql', 'migrations/down/content/0003_resource_companies.sql', 'migrations/content/0004_company_prep_questions.sql', 'migrations/down/content/0004_company_prep_questions.sql', 'migrations/content/0005_content_blobs.sql', 'migrations/down/content/0005_content_blobs.sql']) copyFileSync(join(root, f), join(dir, f.split('/').pop().replace('.sql', f.includes('down') ? '.down.sql' : '.sql')));

let failed = false;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); failed ||= !ok; };
const fingerprint = "SELECT COUNT(*) AS rows, COALESCE(SUM(n), 0) AS total, COALESCE(SUM(company_id * 31 + n * 7 + LENGTH(level) + LENGTH(\"window\")), 0) AS mix FROM company_dsa_counts";
const hasIndex = () => one("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_cr_company_window_freq'").n;
try {
  execFileSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/export-d1.mjs'), join(dir, 'content.sql')], { cwd: root, env: { ...process.env, KB_DB_PATH: process.env.KB_DB_PATH ?? join(root, 'fixtures/sample.db') }, stdio: 'ignore' });
  wrangler('--file', 'content.sql');
  const fromExport = one(fingerprint);
  check('the export builds the counts table and the index', fromExport.rows > 0 && hasIndex() === 1, `${fromExport.rows} rows`);

  // Back to an old database: no table, no index.
  wrangler('--command', 'DROP INDEX idx_cr_company_window_freq; DROP TABLE company_dsa_counts;');
  check('an old database has neither', hasIndex() === 0);

  wrangler('--file', '0002_company_counts.sql');
  const fromMigration = one(fingerprint);
  check('the migration builds the identical counts table', JSON.stringify(fromMigration) === JSON.stringify(fromExport), JSON.stringify(fromMigration));
  check('the migration creates the ordering index', hasIndex() === 1);
  const touched = one('SELECT (SELECT COUNT(*) FROM companies) c, (SELECT COUNT(*) FROM resources) r, (SELECT COUNT(*) FROM company_resources) cr');
  check('content tables are untouched', touched.c > 0 && touched.r > 0 && touched.cr > 0, JSON.stringify(touched));

  wrangler('--file', '0002_company_counts.down.sql');
  check('the down script removes both', hasIndex() === 0 && one("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'company_dsa_counts'").n === 0);
  const after = one('SELECT COUNT(*) AS cr FROM company_resources');
  check('and still leaves content untouched', after.cr === touched.cr);

  // 0003: the dashboard's one-row-per-question table.
  const rc = "SELECT COUNT(*) AS rows, group_concat(resource_id || ':' || type_code || ':' || company_ids, '|') AS body FROM (SELECT * FROM resource_companies ORDER BY resource_id)";
  const rcFromExport = one(rc);
  check('the export builds resource_companies', rcFromExport.rows > 0, `${rcFromExport.rows} rows`);
  wrangler('--command', 'DROP TABLE resource_companies;');
  wrangler('--file', '0003_resource_companies.sql');
  const rcFromMigration = one(rc);
  check('migration 0003 builds the identical table', rcFromMigration.rows === rcFromExport.rows && rcFromMigration.body === rcFromExport.body);
  wrangler('--file', '0003_resource_companies.down.sql');
  check('the 0003 down script removes it and leaves content untouched', one("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'resource_companies'").n === 0 && one('SELECT COUNT(*) AS cr FROM company_resources').cr === touched.cr);

  // 0004: the AI and system design questions per company.
  const cp = "SELECT COUNT(*) AS rows, group_concat(company_id || ':' || type_code || ':' || resource_id, '|') AS body FROM (SELECT * FROM company_prep_questions ORDER BY company_id, type_code, resource_id)";
  const cpFromExport = one(cp);
  check('the export builds company_prep_questions', cpFromExport.rows > 0, `${cpFromExport.rows} rows`);
  wrangler('--command', 'DROP TABLE company_prep_questions;');
  wrangler('--file', '0004_company_prep_questions.sql');
  const cpFromMigration = one(cp);
  check('migration 0004 builds the identical table', cpFromMigration.rows === cpFromExport.rows && cpFromMigration.body === cpFromExport.body);
  wrangler('--file', '0004_company_prep_questions.down.sql');
  check('the 0004 down script removes it and leaves content untouched', one("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'company_prep_questions'").n === 0 && one('SELECT COUNT(*) AS cr FROM company_resources').cr === touched.cr);

  // 0005: the catalog and prep filters as one row each.
  const cb = 'SELECT COUNT(*) AS rows, group_concat(name || json) AS body FROM (SELECT * FROM content_blobs ORDER BY name)';
  const cbFromExport = one(cb);
  check('the export builds content_blobs', cbFromExport.rows === 3, `${cbFromExport.rows} rows`);
  wrangler('--command', 'DROP TABLE content_blobs;');
  wrangler('--file', '0005_content_blobs.sql');
  const cbFromMigration = one(cb);
  check('migration 0005 builds the identical table', cbFromMigration.rows === cbFromExport.rows && cbFromMigration.body === cbFromExport.body);
  wrangler('--file', '0005_content_blobs.down.sql');
  check('the 0005 down script removes it and leaves content untouched', one("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'content_blobs'").n === 0 && one('SELECT COUNT(*) AS cr FROM company_resources').cr === touched.cr);

  // A content reload (the export applied over a database that already has the tables, as in production) must refresh the 0005 snapshot
  // together with the content it describes: change a company name in a copy of the knowledge base, reload, and the stored catalog follows.
  {
    const kb2 = join(dir, 'kb2.db');
    copyFileSync(process.env.KB_DB_PATH ?? join(root, 'fixtures/sample.db'), kb2);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const k = new DatabaseSync(kb2);
    const target = k.prepare('SELECT id, name FROM companies ORDER BY id LIMIT 1').get();
    const renamed = `${target.name} RELOADED`;
    k.prepare('UPDATE companies SET name = ? WHERE id = ?').run(renamed, target.id);
    k.close();
    wrangler('--file', 'content.sql'); // the earlier steps ended with the down scripts; a reload of the original export restores the full set
    const stale = one("SELECT json FROM content_blobs WHERE name = 'catalog'").json;
    check('before the reload the stored catalog still has the old name', stale.includes(JSON.stringify(target.name).slice(1, -1)) && !stale.includes('RELOADED'));
    wrangler('--file', '0005_content_blobs.sql'); // applying the migration again changes nothing: it is a snapshot of the content as it is
    execFileSync(process.execPath, ['--import', 'tsx', join(root, 'scripts/export-d1.mjs'), join(dir, 'content2.sql')], { cwd: root, env: { ...process.env, KB_DB_PATH: kb2 }, stdio: 'ignore' });
    wrangler('--file', 'content2.sql');
    const fresh = one("SELECT json FROM content_blobs WHERE name = 'catalog'").json;
    check('after the reload the stored catalog and prep filters carry the new content', fresh.includes('RELOADED') && one('SELECT COUNT(*) AS n FROM content_blobs').n === 3);
    check('and the other derived tables were rebuilt by the same reload', one('SELECT COUNT(*) AS n FROM company_dsa_counts').n > 0 && one('SELECT COUNT(*) AS n FROM resource_companies').n > 0);

    // The answers workflow loads a delta, not a full export, so the snapshot must be refreshed after it: the freshness query says when.
    copyFileSync(join(root, 'scripts/sql/check_0005_fresh.sql'), join(dir, 'check_0005_fresh.sql'));
    const staleCount = () => { const r = JSON.parse(wrangler('--json', '--file', 'check_0005_fresh.sql')); return r.at(-1).results[0].stale_blobs; };
    check('the freshness query reports 0 right after a reload', staleCount() === 0);
    wrangler('--command', 'DELETE FROM question_answers WHERE resource_id = (SELECT MIN(resource_id) FROM question_answers);'); // stands in for any delta load
    const changed = one('SELECT COUNT(*) AS n FROM question_answers').n;
    check('after a delta that changes the answers, it reports the snapshot as stale', staleCount() > 0, `${changed} answers left`);
    wrangler('--file', '0005_content_blobs.sql');
    check('and re-running 0005 makes it fresh again', staleCount() === 0);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
