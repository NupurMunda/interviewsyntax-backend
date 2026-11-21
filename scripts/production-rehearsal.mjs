// Rehearses the content migrations 0001 to 0005 on a throwaway local D1 loaded from a REAL production export, in the order they
// would run in production. Nothing remote is touched.
//
//   node --import tsx scripts/production-rehearsal.mjs <production-export.sql> [--keep]
//
// It proves, on the production content itself:
//   1. every existing content table is byte-for-byte unchanged by the migrations (a hash of every row, before and after);
//   2. every migrated table equals the one the original definitions build (the same SELECTs the export uses, which
//      tests/catalog.test.ts compares with the original live queries; run that with CATALOG_EQ_DB=<printed sqlite path>);
//   3. the down scripts remove exactly what was added, and the content is unchanged again;
//   4. running a migration twice rebuilds the table (no error, no duplicate rows), and an interrupted run leaves nothing half-built
//      that the Worker would trust (a table without rows is ignored);
//   5. what each step cost in rows read and written (the Free plan allows 5M read and 100k written per day for the account).
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { needsLedgerMigration } from './lib/rehearsal.mjs';
import { runWrangler } from './lib/wrangler.mjs';
import { DERIVED_TABLES_SQL } from '../src/store/queries.ts';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const exportFile = process.argv[2];
if (!exportFile) { console.error('usage: production-rehearsal.mjs <production-export.sql>'); process.exit(2); }
const dir = mkdtempSync(join(tmpdir(), 'iw-rehearsal-'));
const state = join(dir, 'state');
writeFileSync(join(dir, 'wrangler.toml'), `name = "rehearsal"\nmain = "x.js"\ncompatibility_date = "2025-01-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "local-only"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n`);
writeFileSync(join(dir, 'x.js'), 'export default {}');
const UP = ['0002_company_counts', '0003_resource_companies', '0004_company_prep_questions', '0005_content_blobs'];
for (const n of ['0001_deletion_ledger', ...UP]) copyFileSync(join(root, `migrations/content/${n}.sql`), join(dir, `${n}.sql`));
for (const n of UP) copyFileSync(join(root, `migrations/down/content/${n}.sql`), join(dir, `${n}.down.sql`));
copyFileSync(exportFile, join(dir, 'export.sql'));

const wrangler = (...args) => runWrangler(['d1', 'execute', 'DB', '--local', '--persist-to', state, ...args], { cwd: dir, maxBuffer: 1 << 30 });
// Local D1 does not report rows read or written for a file, so the cost is derived below from what was built (D1 counts a row written
// for every row inserted and for every entry in each index on that table).
const apply = (file) => { wrangler('--file', file); };
const sqliteFile = () => {
  const base = join(state, 'v3/d1/miniflare-D1DatabaseObject');
  const f = readdirSync(base).find((n) => n.endsWith('.sqlite') && !n.includes('metadata'));
  return join(base, f);
};
const NEW = ['company_dsa_counts', 'resource_companies', 'company_prep_questions', 'content_blobs'];
const readDb = () => new DatabaseSync(sqliteFile(), { readOnly: true });
function fingerprintAll() {
  const db = readDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%' ORDER BY name").all().map((r) => r.name).filter((n) => !NEW.includes(n));
  const out = {};
  for (const t of tables) {
    const h = createHash('sha256');
    let n = 0;
    const order = db.prepare(`PRAGMA table_info("${t}")`).all().map((c, i) => i + 1).join(', '); // every column, so WITHOUT ROWID tables order too
    for (const row of db.prepare(`SELECT * FROM "${t}" ORDER BY ${order}`).iterate()) { h.update(JSON.stringify(row)); n++; }
    out[t] = `${n}:${h.digest('hex').slice(0, 16)}`;
  }
  db.close();
  return out;
}
const present = () => { const db = readDb(); const r = NEW.filter((t) => db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(t).n); db.close(); return r; };
const countOf = (t) => { const db = readDb(); const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; db.close(); return n; };

let failed = false;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); failed ||= !ok; };
const costs = {};

console.log(`# Rehearsal on ${exportFile}\n`);
apply('export.sql');
// 0001 is already live in production. An export taken before it went live lacks deletion_ledger and gets it here; one taken afterwards has it.
{
  const db = readDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  db.close();
  if (needsLedgerMigration(tables)) { apply('0001_deletion_ledger.sql'); console.log('     the export predates migration 0001: applied it first'); }
  else console.log('     the export already contains deletion_ledger: migration 0001 not applied again');
}
const before = fingerprintAll();
check('the export loaded', Object.keys(before).length >= 10, `${Object.keys(before).length} content tables, ${Object.values(before).reduce((a, v) => a + Number(v.split(':')[0]), 0).toLocaleString()} rows`);
check('none of the new tables exist yet (as in production today)', present().length === 0);

for (const n of UP) apply(`${n}.sql`);
check('all four tables exist after 0002 to 0005 in order', present().length === 4, present().join(', '));
const after = fingerprintAll();
check('every existing content table is unchanged (row counts and a hash of every row)', JSON.stringify(before) === JSON.stringify(after));

// The migrated tables against the ones the original definitions build (temp tables shadow the real ones by name, so read main.* explicitly).
{
  const db = new DatabaseSync(sqliteFile());
  db.exec(DERIVED_TABLES_SQL);
  for (const t of NEW) {
    const a = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT * FROM main.${t} EXCEPT SELECT * FROM temp.${t})`).get().n;
    const b = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT * FROM temp.${t} EXCEPT SELECT * FROM main.${t})`).get().n;
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM main.${t}`).get().n;
    check(`${t}: migrated table equals the original definition`, a === 0 && b === 0 && rows > 0, `${rows} rows`);
  }
  check('the ordering index exists', db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_cr_company_window_freq'").get().n === 1);
  db.close();
}
console.log(`     sqlite file for CATALOG_EQ_DB: ${sqliteFile()}`);
{
  const idx = countOf('company_resources'); // idx_cr_company_window_freq has one entry per link
  const rows = Object.fromEntries(NEW.map((t) => [t, countOf(t)]));
  costs.rowsWritten = { '0002': rows.company_dsa_counts + idx, '0003': rows.resource_companies, '0004': rows.company_prep_questions, '0005': rows.content_blobs };
  costs.rowsWrittenTotal = Object.values(costs.rowsWritten).reduce((a, b) => a + b, 0);
  console.log(`     rows written (rows + index entries): ${JSON.stringify(costs.rowsWritten)} = ${costs.rowsWrittenTotal.toLocaleString()} of the 100,000 a day`);
  check('the whole sequence writes under 60,000 rows (so a day with 40,000 already used still fits)', costs.rowsWrittenTotal < 60_000);
}

// A repeat of the whole sequence rebuilds the same tables.
const sizes = Object.fromEntries(NEW.map((t) => [t, countOf(t)]));
for (const n of UP) apply(`${n}.sql`);
check('running 0002 to 0005 a second time succeeds and rebuilds identical tables (no duplicates)', JSON.stringify(sizes) === JSON.stringify(Object.fromEntries(NEW.map((t) => [t, countOf(t)]))) && JSON.stringify(fingerprintAll()) === JSON.stringify(before));

// An interrupted run: a copy of 0004 whose INSERT fails. It must fail loudly, and what it leaves must be ignorable and repairable.
{
  const broken = readFileSync(join(dir, '0004_company_prep_questions.sql'), 'utf8').replace(/INSERT INTO company_prep_questions \(company_id, type_code, resource_id\)\s*SELECT DISTINCT/, 'INSERT INTO company_prep_questions (company_id, type_code, resource_id)\nSELECT DISTINCT no_such_column, ');
  writeFileSync(join(dir, 'broken.sql'), broken);
  let threw = false;
  try { apply('broken.sql'); } catch { threw = true; }
  check('an interrupted/failed migration reports an error', threw);
  const leftover = present().includes('company_prep_questions') ? countOf('company_prep_questions') : 0;
  // The file is applied as one transaction here, so a failure leaves the previous table whole. Production may apply it in batches; the
  // only states that could then remain are no table, an empty table (ignored by the Worker) or the full table, because each table is filled by a single INSERT.
  check('it leaves nothing half-built: the previous table whole (or, in the worst case, none or an empty one)', leftover === 0 || leftover === sizes.company_prep_questions, `${leftover} rows`);
  apply('0004_company_prep_questions.sql');
  check('re-running the real 0004 afterwards repairs it', countOf('company_prep_questions') === sizes.company_prep_questions);
}

// Rollback, newest first.
for (const n of [...UP].reverse()) apply(`${n}.down.sql`);
check('the down scripts remove every new table and index', present().length === 0);
{
  const db = readDb();
  check('and the ordering index', db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_cr_company_window_freq'").get().n === 0);
  db.close();
}
check('content is identical to before the migrations after the rollback', JSON.stringify(fingerprintAll()) === JSON.stringify(before));
for (const n of [...UP].reverse()) apply(`${n}.down.sql`);
check('running the down scripts again is harmless', present().length === 0);
for (const n of UP) apply(`${n}.sql`);
check('the migrations apply again after a rollback', present().length === 4 && JSON.stringify(fingerprintAll()) === JSON.stringify(before));

mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/production-rehearsal.json'), JSON.stringify({ at: new Date().toISOString(), export: exportFile, costs, newRows: sizes, passed: !failed }, null, 1));
console.log(failed ? '\nFAILED' : '\nAll rehearsal checks passed.');
process.exit(failed ? 1 : 0);
