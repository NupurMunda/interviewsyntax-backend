import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DERIVED_TABLES_SQL, DSA_COUNTS_DDL, DSA_ORDER_INDEX, COMPANY_PREP_DDL, CONTENT_BLOBS_DDL, EDGES_DDL, RESOURCE_COMPANIES_DDL, SOURCES_DDL, STATS_DDL } from '../src/store/queries.ts';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL } from '../src/user/queries.ts';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const dbPath = process.env.KB_DB_PATH ?? 'C:\\Project\\kb\\data\\kb.db';
const outFile = process.argv[2] ?? 'dist/d1-import.sql';

const db = new DatabaseSync(dbPath, { readOnly: true });
db.exec(DERIVED_TABLES_SQL);

const SERVED = "'leetcode','hld','system-design','ai'";
const OK_SOURCE = "s.display_mode IN ('full','link')";
const RESOURCE_OK = `r.category IN (${SERVED}) AND ${OK_SOURCE}`;

// Parents before children; each entry is the table and the query that selects the rows to export.
const tables = [
  ['sources', `SELECT s.id, s.name, CASE WHEN s.repo_url LIKE 'local:%' THEN 'unknown' ELSE s.repo_url END AS repo_url, s.commit_sha, s.license, s.author, s.display_mode, s.license_text, s.notice_text, s.copyright_notice, s.adapted, s.adaptation_note FROM sources s WHERE ${OK_SOURCE} ORDER BY s.id`],
  ['companies', 'SELECT * FROM companies ORDER BY id'],
  ['resources', `SELECT r.id, r.source_id, r.slug, r.title, r.category, r.topics, r.level, CASE WHEN r.url LIKE 'local:%' THEN '' ELSE r.url END AS url,
      CASE WHEN s.display_mode = 'full' THEN r.content_md END AS content_md, r.file_path
    FROM resources r JOIN sources s ON s.id = r.source_id WHERE ${RESOURCE_OK} ORDER BY r.id`],
  ['company_resources', `SELECT cr.* FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
    WHERE ${RESOURCE_OK} ORDER BY cr.company_id, cr.resource_id, cr."window"`],
  ['question_solutions', `SELECT qs.* FROM question_solutions qs JOIN sources s ON s.id = qs.source_id JOIN resources r ON r.id = qs.question_id
    JOIN sources rs ON rs.id = r.source_id WHERE qs.approved = 1 AND ${OK_SOURCE} AND r.category IN (${SERVED}) AND rs.display_mode IN ('full','link') ORDER BY qs.id`],
  ['question_answers', `SELECT qa.* FROM question_answers qa JOIN sources s ON s.id = qa.source_id JOIN resources r ON r.id = qa.resource_id
    JOIN sources rs ON rs.id = r.source_id WHERE ${OK_SOURCE} AND r.category IN (${SERVED}) AND rs.display_mode IN ('full','link') ORDER BY qa.resource_id`],
  ['question_links', `SELECT ql.* FROM question_links ql JOIN sources s ON s.id = ql.source_id JOIN resources r ON r.id = ql.resource_id
    JOIN sources rs ON rs.id = r.source_id WHERE ${OK_SOURCE} AND r.category IN (${SERVED}) AND rs.display_mode IN ('full','link') ORDER BY ql.resource_id, ql.position`],
  ['question_info', `SELECT qi.* FROM question_info qi JOIN sources s ON s.id = qi.source_id JOIN resources r ON r.id = qi.resource_id
    JOIN sources rs ON rs.id = r.source_id WHERE ${OK_SOURCE} AND r.category IN (${SERVED}) AND rs.display_mode IN ('full','link') ORDER BY qi.resource_id`],
  ['company_profiles', `SELECT t.* FROM company_profiles t JOIN sources s ON s.id = t.source_id WHERE ${OK_SOURCE} ORDER BY t.company_id`],
  ['company_values', `SELECT t.* FROM company_values t JOIN sources s ON s.id = t.source_id WHERE ${OK_SOURCE} ORDER BY t.id`],
  ['behavioral_topics', `SELECT t.* FROM behavioral_topics t JOIN sources s ON s.id = t.source_id WHERE ${OK_SOURCE} ORDER BY t.rowid`],
  ['company_stats', 'SELECT * FROM temp.company_stats ORDER BY company_id'],
  ['company_edges', 'SELECT * FROM temp.company_edges ORDER BY company_a, company_b'],
  ['company_sources', 'SELECT * FROM temp.company_sources ORDER BY company_id, source_id'],
  ['company_dsa_counts', 'SELECT * FROM temp.company_dsa_counts ORDER BY company_id, "window", level'],
  ['resource_companies', 'SELECT * FROM temp.resource_companies ORDER BY resource_id'],
  ['company_prep_questions', 'SELECT * FROM temp.company_prep_questions ORDER BY company_id, type_code, resource_id'],
  ['content_blobs', 'SELECT * FROM temp.content_blobs ORDER BY name'],
];

const literal = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' || typeof v === 'bigint' ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const MAX_ROWS = 100;
const MAX_CHARS = 60_000;

const ddl = (table) =>
  table === 'company_stats'
    ? STATS_DDL
    : table === 'company_edges'
    ? EDGES_DDL
    : table === 'company_sources'
    ? SOURCES_DDL
    : table === 'company_dsa_counts'
    ? DSA_COUNTS_DDL
    : table === 'resource_companies'
    ? RESOURCE_COMPANIES_DDL
    : table === 'company_prep_questions'
    ? COMPANY_PREP_DDL
    : table === 'content_blobs'
    ? CONTENT_BLOBS_DDL
    : db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql.replace('content_md TEXT NOT NULL', 'content_md TEXT').replace("CHECK (url <> '')", '');
const indexes = (table) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table).map((r) => r.sql);

const header = '-- generated by scripts/export-d1.mjs; hidden sources skipped, content_md kept only for display_mode = full';
const schema = [];
const out = [];
for (const [table] of [...tables].reverse()) schema.push(`DROP TABLE IF EXISTS ${table};`);
const summary = {};
for (const [table, query] of tables) {
  schema.push(`${ddl(table)};`);
  const rows = db.prepare(query).all();
  summary[table] = rows.length;
  if (!rows.length) continue;
  const cols = Object.keys(rows[0]);
  const head = `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES\n`;
  let chunk = [], size = 0;
  const flush = () => { if (chunk.length) out.push(`${head}${chunk.join(',\n')};`); chunk = []; size = 0; };
  for (const row of rows) {
    const tuple = `(${cols.map((c) => literal(row[c])).join(', ')})`;
    if (chunk.length >= MAX_ROWS || size + tuple.length > MAX_CHARS) flush();
    chunk.push(tuple);
    size += tuple.length;
  }
  flush();
}
// Counted by D1 itself from the rows just loaded, after every row is in (so it matches the content by construction).
schema.push('DROP TABLE IF EXISTS content_totals;', `${CONTENT_TOTALS_DDL};`);
out.push(`${CONTENT_TOTALS_FILL};`);
const indexSql = [...tables.flatMap(([table]) => indexes(table).map((sql) => `${sql};`)), `${DSA_ORDER_INDEX};`];

mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, `${[header, ...schema, ...out, ...indexSql].join('\n')}\n`);

const chunkDir = process.argv[3];
if (chunkDir) {
  mkdirSync(chunkDir, { recursive: true });
  const MAX_FILE = 900_000;
  const files = [['000-schema', schema]];
  let cur = [], size = 0;
  for (const stmt of out) {
    if (cur.length && size + stmt.length > MAX_FILE) { files.push([`${String(files.length).padStart(3, '0')}-data`, cur]); cur = []; size = 0; }
    cur.push(stmt);
    size += stmt.length;
  }
  if (cur.length) files.push([`${String(files.length).padStart(3, '0')}-data`, cur]);
  files.push([`${String(files.length).padStart(3, '0')}-indexes`, indexSql]);
  for (const [name, stmts] of files) writeFileSync(path.join(chunkDir, `${name}.sql`), `${stmts.join('\n')}\n`);
  console.log(`wrote ${files.length} chunk files to ${chunkDir}`);
}

const hidden = db.prepare("SELECT COUNT(*) AS n FROM sources WHERE display_mode NOT IN ('full','link')").get().n;
console.log(`wrote ${outFile} from ${dbPath}`);
console.log(`skipped ${hidden} hidden source(s); rows exported:`, summary);
console.log('next: npx wrangler d1 execute roundwise --remote --file', outFile);
