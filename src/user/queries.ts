import type { Db } from '../db';

// All SQL for signed-in data lives here as plain functions. The rules that matter are written as SQL, not hidden in
// layers: docs/PROGRESS-SYNC.md explains the revision rule.

export const QUESTION_TYPES = ['company_dsa', 'ai', 'system_design'] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];
export type Status = 'done' | 'revisit' | 'none';

const VISIBLE = "s.display_mode IN ('full','link')";
// Which content categories each question type covers. Mirrors CATEGORIES in src/store/queries.ts (a test keeps them in step).
const TYPE_CATEGORIES: Record<QuestionType, string[]> = { company_dsa: ['leetcode'], ai: ['ai'], system_design: ['hld', 'system-design'] };
const TYPE_CODE: Record<QuestionType, number> = { company_dsa: 0, ai: 1, system_design: 2 };
const list = (values: string[]) => values.map((v) => `'${v}'`).join(',');
// "it" is the user's progress as (id, type code, status code, updated_at); "r" is the resource it points at.
const MATCHES_TYPE = `((it.t = 0 AND r.category IN (${list(TYPE_CATEGORIES.company_dsa)}))
  OR (it.t = 1 AND r.category IN (${list(TYPE_CATEGORIES.ai)}))
  OR (it.t = 2 AND r.category IN (${list(TYPE_CATEGORIES.system_design)})))`;

// ---- existence checks against the content database (so we never store progress for ids that never existed) ----

export async function questionExists(content: Db, type: QuestionType, id: number): Promise<boolean> {
  const rows = await content.run(
    `SELECT 1 FROM resources r JOIN sources s ON s.id = r.source_id WHERE r.id = ? AND ${VISIBLE} AND r.category IN (${list(TYPE_CATEGORIES[type])})`, [id]);
  return rows.length > 0;
}

export async function companyExists(content: Db, slug: string): Promise<boolean> {
  return (await content.run('SELECT 1 FROM companies WHERE slug = ?', [slug])).length > 0;
}

// ---- compare-and-swap writes ----
//
// A missing row is revision 0. A write names the revision it saw (baseRev) and applies only if that is still current,
// in one statement, so there is no read-then-write gap. First writes (baseRev 0) insert; later writes update. We never
// insert for baseRev > 0: that is what keeps a stale device from recreating a pruned row.

interface Table { name: string; keyWhere: string; insert: string; keyMarks: string; value: string }
const PROGRESS: Table = {
  name: 'user_progress', keyWhere: 'user_id = ? AND question_type = ? AND question_id = ?', value: 'status',
  insert: '(user_id, question_type, question_id, status, rev, last_op, updated_at)', keyMarks: '?, ?, ?',
};
const COMPANIES: Table = {
  name: 'user_companies', keyWhere: 'user_id = ? AND company_slug = ?', value: 'tracked',
  insert: '(user_id, company_slug, tracked, rev, last_op, updated_at)', keyMarks: '?, ?',
};

export type WriteResult =
  | { outcome: 'applied' | 'duplicate'; value: string | number; rev: number }
  | { outcome: 'conflict'; value: string | number | null; rev: number };

async function cas(db: Db, t: Table, key: unknown[], value: string | number, baseRev: number, opId: string, now: number): Promise<WriteResult> {
  const returning = `RETURNING ${t.value} AS value, rev`;
  const written = baseRev === 0
    ? await db.run(`INSERT INTO ${t.name} ${t.insert} VALUES (${t.keyMarks}, ?, 1, ?, ?) ON CONFLICT DO NOTHING ${returning}`, [...key, value, opId, now])
    : await db.run(`UPDATE ${t.name} SET ${t.value} = ?, rev = rev + 1, last_op = ?, updated_at = ? WHERE ${t.keyWhere} AND rev = ? ${returning}`, [value, opId, now, ...key, baseRev]);
  if (written[0]) return { outcome: 'applied', value: written[0].value as string | number, rev: Number(written[0].rev) };

  // Not applied. Either this exact write already happened (a retry), or the world moved on.
  const current = (await db.run(`SELECT ${t.value} AS value, rev, last_op FROM ${t.name} WHERE ${t.keyWhere}`, key))[0];
  if (current && current.last_op === opId) return { outcome: 'duplicate', value: current.value as string | number, rev: Number(current.rev) };
  return { outcome: 'conflict', value: current ? (current.value as string | number) : null, rev: current ? Number(current.rev) : 0 };
}

export const writeProgress = (db: Db, userId: number, type: QuestionType, id: number, status: Status, baseRev: number, opId: string, now: number) =>
  cas(db, PROGRESS, [userId, type, id], status, baseRev, opId, now);

export const writeCompany = (db: Db, userId: number, slug: string, tracked: boolean, baseRev: number, opId: string, now: number) =>
  cas(db, COMPANIES, [userId, slug], tracked ? 1 : 0, baseRev, opId, now);

// ---- reads ----

export async function listProgress(db: Db, userId: number) {
  const rows = await db.run('SELECT question_type, question_id, status, rev FROM user_progress WHERE user_id = ? ORDER BY question_type, question_id', [userId]);
  return rows.map((r) => ({ type: r.question_type as QuestionType, id: Number(r.question_id), status: r.status as Status, rev: Number(r.rev) }));
}

export async function listCompanies(db: Db, userId: number) {
  const rows = await db.run('SELECT company_slug, tracked, rev FROM user_companies WHERE user_id = ? ORDER BY company_slug', [userId]);
  return rows.map((r) => ({ slug: String(r.company_slug), tracked: r.tracked === 1, rev: Number(r.rev) }));
}

// ---- dashboard ----

export interface Counts { done: number; revisit: number; total: number }
export interface DashboardCompany { slug: string; name: string; tracked: boolean; dsa: Counts; hld: Counts; ai: Counts }
export interface Dashboard { totals: Record<QuestionType, Counts>; companies: DashboardCompany[] }

// Public totals change only when content is rebuilt, so a few minutes of memory in the Worker isolate saves a table scan per view.
let totalsMemo: { at: number; value: Record<QuestionType, number> } | undefined;
const TOTALS_TTL_MS = 5 * 60_000;
export const resetDashboardMemo = () => { totalsMemo = undefined; };

// The number of visible questions per category, counted ONCE when the content is loaded (scripts/export-d1.mjs appends
// CONTENT_TOTALS_FILL to the import, so D1 counts the rows it has just been given and the totals cannot differ from them).
// Reading them is four rows instead of a scan of every question. A database loaded before this existed has no such table:
// then the same count is made live, exactly as before. ops/refresh-content-totals.sql redoes the count after any hand edit.
export const CONTENT_TOTALS_DDL = 'CREATE TABLE content_totals (category TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID';
const COUNT_VISIBLE = `SELECT r.category AS category, COUNT(*) AS n FROM resources r JOIN sources s ON s.id = r.source_id
     WHERE ${VISIBLE} AND r.category IN (${list(Object.values(TYPE_CATEGORIES).flat())}) GROUP BY r.category`;
export const CONTENT_TOTALS_FILL = `INSERT INTO content_totals (category, n) ${COUNT_VISIBLE}`;
export const CONTENT_TOTALS_REFRESH = `DELETE FROM content_totals;
${CONTENT_TOTALS_FILL};`;

async function contentTotals(content: Db, now: number): Promise<Record<QuestionType, number>> {
  if (totalsMemo && now - totalsMemo.at < TOTALS_TTL_MS) return totalsMemo.value;
  let rows = await content.run('SELECT category, n FROM content_totals', []).catch(() => []);
  if (!rows.length) rows = await content.run(COUNT_VISIBLE, []);
  const by = Object.fromEntries(rows.map((r) => [String(r.category), Number(r.n)]));
  const sum = (cats: string[]) => cats.reduce((a, c) => a + (by[c] ?? 0), 0);
  const value = { company_dsa: sum(TYPE_CATEGORIES.company_dsa), ai: sum(TYPE_CATEGORIES.ai), system_design: sum(TYPE_CATEGORIES.system_design) };
  totalsMemo = { at: now, value };
  return value;
}

// The signed-in person's progress is read from the users database, then joined to the content database by passing the
// ids as ONE JSON parameter (D1 allows 100 bound parameters, not thousands). Orphans (ids that no longer resolve to a
// visible question of the right kind) are kept in storage but never counted.
// `beforeContent` runs once the person's own rows are known and before the expensive content queries (it may throw to stop).
export async function dashboard(users: Db, content: Db, userId: number, now: number, beforeContent?: (marked: number) => Promise<void>): Promise<Dashboard> {
  const [progressRows, companyRows] = await users.batch([
    { sql: `SELECT question_type, question_id, status, updated_at FROM user_progress WHERE user_id = ? AND status IN ('done', 'revisit')`, params: [userId] },
    { sql: 'SELECT company_slug, tracked, updated_at FROM user_companies WHERE user_id = ?', params: [userId] },
  ]);
  await beforeContent?.(progressRows.length);
  const items = JSON.stringify(progressRows.map((r) => [Number(r.question_id), TYPE_CODE[r.question_type as QuestionType], r.status === 'done' ? 1 : 2, Number(r.updated_at)]));
  const IT = `WITH it AS (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS t, json_extract(value, '$[2]') AS s, json_extract(value, '$[3]') AS u FROM json_each(?))`;

  const [perType, perCompany] = await content.batch([
    { sql: `${IT} SELECT it.t AS t, it.s AS s, COUNT(*) AS n FROM it JOIN resources r ON r.id = it.id JOIN sources s ON s.id = r.source_id
            WHERE ${VISIBLE} AND ${MATCHES_TYPE} GROUP BY it.t, it.s`, params: [items] },
    { sql: `${IT} SELECT cr.company_id AS company_id, it.t AS t, it.s AS s, COUNT(DISTINCT it.id) AS n, MAX(it.u) AS last_updated
            FROM it JOIN resources r ON r.id = it.id JOIN sources s ON s.id = r.source_id JOIN company_resources cr ON cr.resource_id = r.id
            WHERE ${VISIBLE} AND ${MATCHES_TYPE} GROUP BY cr.company_id, it.t, it.s`, params: [items] },
  ]);
  const totals = await contentTotals(content, now);

  const counts = (t: number, s: number, rows: typeof perType) => Number(rows.find((r) => r.t === t && r.s === s)?.n ?? 0);
  const result: Dashboard = {
    totals: Object.fromEntries(QUESTION_TYPES.map((q) => [q, { done: counts(TYPE_CODE[q], 1, perType), revisit: counts(TYPE_CODE[q], 2, perType), total: totals[q] }])) as Dashboard['totals'],
    companies: [],
  };

  const lastByCompany = new Map<number, number>();
  for (const r of perCompany) lastByCompany.set(Number(r.company_id), Math.max(lastByCompany.get(Number(r.company_id)) ?? 0, Number(r.last_updated)));
  const explicit = new Map(companyRows.map((r) => [String(r.company_slug), { tracked: r.tracked === 1, updatedAt: Number(r.updated_at) }]));
  if (!lastByCompany.size && !explicit.size) return result;

  const info = await content.run(
    `SELECT c.id AS id, c.slug AS slug, c.name AS name, st.dsa AS dsa, st.hld AS hld, st.ai AS ai FROM companies c JOIN company_stats st ON st.company_id = c.id
     WHERE c.id IN (SELECT value FROM json_each(?)) OR c.slug IN (SELECT value FROM json_each(?))`,
    [JSON.stringify([...lastByCompany.keys()]), JSON.stringify([...explicit.keys()])]);

  for (const c of info) {
    const id = Number(c.id);
    const slug = String(c.slug);
    const row = explicit.get(slug);
    const last = lastByCompany.get(id);
    // On the dashboard if tracked, or if there is progress the person has not explicitly hidden since.
    const visible = row ? row.tracked || (last !== undefined && last > row.updatedAt) : last !== undefined;
    if (!visible) continue;
    const per = (t: number, total: unknown): Counts => ({ done: Number(perCompany.find((r) => r.company_id === id && r.t === t && r.s === 1)?.n ?? 0), revisit: Number(perCompany.find((r) => r.company_id === id && r.t === t && r.s === 2)?.n ?? 0), total: Number(total) });
    result.companies.push({ slug, name: String(c.name), tracked: !!row?.tracked, dsa: per(0, c.dsa), hld: per(2, c.hld), ai: per(1, c.ai) });
  }
  result.companies.sort((a, b) => a.name.localeCompare(b.name));
  return result;
}

// ---- maintenance ----

export const TOMBSTONE_MS = 35 * 86_400_000;

// Reset ("none") rows only exist to keep revisions moving; once old enough they go, in small batches. A device that
// still holds a revision for a pruned row gets a conflict, never a silent re-create (see cas above).
export async function pruneTombstones(db: Db, now: number): Promise<number> {
  const gone = await db.run(
    `DELETE FROM user_progress WHERE (user_id, question_type, question_id) IN
       (SELECT user_id, question_type, question_id FROM user_progress WHERE status = 'none' AND updated_at < ? LIMIT 500) RETURNING 1 AS x`,
    [now - TOMBSTONE_MS]);
  return gone.length;
}
