import type { Db } from '../db';
import { BLOB_TTL_MS, loadCatalogRows } from '../store/catalog';
import type { Row } from '../store/queries';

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

const LESSONS: Table = {
  name: 'user_lessons', keyWhere: 'user_id = ? AND lesson_slug = ?', value: 'status',
  insert: '(user_id, lesson_slug, status, rev, last_op, updated_at)', keyMarks: '?, ?',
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

export const writeLesson = (db: Db, userId: number, slug: string, status: Status, baseRev: number, opId: string, now: number) =>
  cas(db, LESSONS, [userId, slug], status, baseRev, opId, now);

export const writeCompany = (db: Db, userId: number, slug: string, tracked: boolean, baseRev: number, opId: string, now: number) =>
  cas(db, COMPANIES, [userId, slug], tracked ? 1 : 0, baseRev, opId, now);

// ---- reads ----

export async function listProgress(db: Db, userId: number) {
  const rows = await db.run('SELECT question_type, question_id, status, rev FROM user_progress WHERE user_id = ? ORDER BY question_type, question_id', [userId]);
  return rows.map((r) => ({ type: r.question_type as QuestionType, id: Number(r.question_id), status: r.status as Status, rev: Number(r.rev) }));
}

// The person's course progress: at most one row per lesson (77), so it is read whole.
export async function listLessons(db: Db, userId: number) {
  const rows = await db.run('SELECT lesson_slug, status, rev FROM user_lessons WHERE user_id = ? ORDER BY lesson_slug', [userId]);
  return rows.map((r) => ({ slug: String(r.lesson_slug), status: r.status as Status, rev: Number(r.rev) }));
}

export async function listCompanies(db: Db, userId: number) {
  const rows = await db.run('SELECT company_slug, tracked, rev FROM user_companies WHERE user_id = ? ORDER BY company_slug', [userId]);
  return rows.map((r) => ({ slug: String(r.company_slug), tracked: r.tracked === 1, rev: Number(r.rev) }));
}

// ---- dashboard ----

export interface Counts { done: number; revisit: number; total: number }
export interface DashboardCompany { slug: string; name: string; tracked: boolean; dsa: Counts; hld: Counts; ai: Counts }
// partial (true) and breakdownMarks are present only when the account has more marks than FULL_BREAKDOWN_MARKS: the per-company counts then
// cover the breakdownMarks most recent marks, while the totals still cover all of them.
export interface Dashboard { totals: Record<QuestionType, Counts>; companies: DashboardCompany[]; partial?: true; breakdownMarks?: number }

// Workers Free allows 10 ms of CPU per request. Measured on Cloudflare (docs/STAGING-STATUS.md) the dashboard cost grows with the marks and the
// companies they touch: about 8 ms at 100 marks and 14 ms at 2,181 on the first design (cap 2,500). Above this many marks the per-company
// breakdown uses the most recent ones, so the cost stops growing with the account, while the totals still count every mark.
export const FULL_BREAKDOWN_MARKS = 500;

// Public totals change only when content is rebuilt, so a few minutes of memory in the Worker isolate saves a table scan per view.
let totalsMemo: { at: number; value: Record<QuestionType, number> } | undefined;
const TOTALS_TTL_MS = 5 * 60_000;
export const resetDashboardMemo = () => { totalsMemo = undefined; directoryMemo = undefined; resourceCompaniesMemo = undefined; };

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
export async function dashboard(users: Db, content: Db, userId: number, now: number, beforeContent?: (marked: number) => Promise<void>, maxMarks = FULL_BREAKDOWN_MARKS): Promise<Dashboard> {
  // The marks come back from SQLite already packed as the one JSON parameter the content queries take, [[id,kind,status,when],...], and a count:
  // reading and decoding up to 500 rows and rebuilding them in JavaScript cost about 2 of the 6-8 ms of Worker CPU a dashboard took on Cloudflare
  // (docs/STAGING-STATUS.md). Every value is an integer or a fixed code, so the text needs no escaping. Row order does not matter to the counts.
  const MARKS = `FROM user_progress WHERE user_id = ? AND status IN ('done', 'revisit')`;
  const PACK = (order: string) => `SELECT COUNT(*) AS n, '[' || COALESCE(group_concat('[' || question_id || ',' || CASE question_type WHEN 'company_dsa' THEN 0 WHEN 'ai' THEN 1 ELSE 2 END
    || ',' || CASE status WHEN 'done' THEN 1 ELSE 2 END || ',' || updated_at || ']'), '') || ']' AS items
    FROM (SELECT question_type, question_id, status, updated_at ${MARKS}${order} LIMIT ?)`;
  // One more than the cap, so that going over it is noticed. Ordering is only paid for by an account that is over (it costs a row read per mark).
  const [first, companyRows] = await users.batch([
    { sql: PACK(''), params: [userId, maxMarks + 1] },
    { sql: 'SELECT company_slug, tracked, updated_at FROM user_companies WHERE user_id = ?', params: [userId] },
  ]);
  const partial = Number(first[0].n) > maxMarks;
  // Over the cap: the most recent marks (ties broken the same way every time) for the breakdown, and a small grouped query (at most six rows)
  // so the totals still count every mark.
  const [recent, kinds] = partial ? await users.batch([
    { sql: PACK(' ORDER BY updated_at DESC, question_id DESC, question_type'), params: [userId, maxMarks] },
    { sql: `SELECT question_type, status, COUNT(*) AS n FROM user_progress WHERE user_id = ? AND status IN ('done', 'revisit') GROUP BY question_type, status`, params: [userId] },
  ]) : [first, []];
  const counted = Number(recent[0].n);
  const items = String(recent[0].items);
  await beforeContent?.(partial ? kinds.reduce((sum, r) => sum + Number(r.n), 0) : counted);
  const IT = `WITH it AS (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS t, json_extract(value, '$[2]') AS s, json_extract(value, '$[3]') AS u FROM json_each(?))`;

  // Nothing marked: nothing to look up (a person who only tracks companies still gets their rows, with zero counts).
  const agg: Aggregate = !counted ? { byType: new Map(), byCompany: new Map() }
    : (await hasResourceCompanies(content, now)) ? await aggregateFast(content, IT, items) : await aggregateLegacy(content, IT, items);
  if (partial) { // the totals of ALL marks (each mark counted by its own kind and status; the breakdown below covers only the recent ones)
    agg.byType = new Map();
    for (const r of kinds) add(agg.byType, TYPE_CODE[r.question_type as QuestionType] * 10 + (r.status === 'done' ? 1 : 2), Number(r.n));
  }
  const totals = await contentTotals(content, now);

  const countOf = (byType: Map<number, number>, t: number, s: number) => byType.get(t * 10 + s) ?? 0;
  const result: Dashboard = {
    totals: Object.fromEntries(QUESTION_TYPES.map((q) => [q, { done: countOf(agg.byType, TYPE_CODE[q], 1), revisit: countOf(agg.byType, TYPE_CODE[q], 2), total: totals[q] }])) as Dashboard['totals'],
    companies: [],
    ...(partial ? { partial: true as const, breakdownMarks: maxMarks } : {}),
  };

  const explicit = new Map(companyRows.map((r) => [String(r.company_slug), { tracked: r.tracked === 1, updatedAt: Number(r.updated_at) }]));
  if (!agg.byCompany.size && !explicit.size) return result;

  const directory = await companyDirectory(content, now);
  // Only the companies the person tracks are listed. Marks in other companies still count in the totals above.
  const wanted = new Set<number>();
  for (const [slug, row] of explicit) { const c = row.tracked ? directory.bySlug.get(slug) : undefined; if (c) wanted.add(c.id); }

  for (const id of wanted) {
    const c = directory.byId.get(id);
    if (!c) continue; // a company without a statistics row is not shown anywhere
    const found = agg.byCompany.get(id);
    const per = (t: number, total: number): Counts => ({ done: found?.n.get(t * 10 + 1) ?? 0, revisit: found?.n.get(t * 10 + 2) ?? 0, total });
    result.companies.push({ slug: c.slug, name: c.name, tracked: true, dsa: per(0, c.dsa), hld: per(2, c.hld), ai: per(1, c.ai) });
  }
  result.companies.sort((a, b) => nameOrder(a.name, b.name));
  return result;
}

// The same order as String.prototype.localeCompare with no arguments, without creating a collator for every comparison.
const nameOrder = new Intl.Collator().compare;

// ---- what the dashboard needs from the content database ----
//
// Marked questions, grouped by kind and status (key: kind * 10 + status, status 1 done / 2 revisit) and, per company that
// asks any of them, the same counts plus when the person last touched one.
interface Aggregate { byType: Map<number, number>; byCompany: Map<number, { n: Map<number, number>; last: number }> }
const add = (m: Map<number, number>, key: number, by = 1) => m.set(key, (m.get(key) ?? 0) + by);

// Whether this database has resource_companies (one loaded before it existed does not: it uses the older joins below).
let resourceCompaniesMemo: { at: number; present: boolean } | undefined;
export const resetResourceCompaniesMemo = () => { resourceCompaniesMemo = undefined; };
async function hasResourceCompanies(content: Db, now: number): Promise<boolean> {
  if (resourceCompaniesMemo && now - resourceCompaniesMemo.at < TOTALS_TTL_MS) return resourceCompaniesMemo.present;
  const present = (await content.run('SELECT 1 AS x FROM resource_companies LIMIT 1', []).catch(() => [])).length > 0;
  resourceCompaniesMemo = { at: now, present };
  return present;
}

// One row read per marked question: its kind and the ids of the companies that ask it were worked out when the content was loaded.
// The counting is the hot loop of a heavy account (about 40,000 company ids for someone who marked everything), and Workers Free
// allows 10 ms of CPU per request, so it counts in flat typed arrays indexed by company id instead of allocating maps per company.
async function aggregateFast(content: Db, IT: string, items: string): Promise<Aggregate> {
  const rows = await content.run(
    `${IT} SELECT it.t AS t, it.s AS s, it.u AS u, rc.company_ids AS company_ids FROM it JOIN resource_companies rc ON rc.resource_id = it.id AND rc.type_code = it.t`, [items]);
  const agg: Aggregate = { byType: new Map(), byCompany: new Map() };
  const SLOTS = 6; // per company: kind 0..2 x status done/revisit
  let capacity = 1024;
  let counts = new Int32Array(capacity * SLOTS);
  let last = new Float64Array(capacity);
  const byType = new Int32Array(SLOTS);
  const grow = (id: number) => {
    while (capacity <= id) capacity *= 2;
    const c = new Int32Array(capacity * SLOTS); c.set(counts); counts = c;
    const l = new Float64Array(capacity); l.set(last); last = l;
  };
  let top = -1;
  // One parse for every marked question's company list (one native call instead of thousands).
  const lists = JSON.parse(`[${rows.map((r) => r.company_ids as string).join(',')}]`) as number[][];
  for (let row = 0; row < rows.length; row++) {
    const r = rows[row];
    const t = r.t as number;
    const slot = t * 2 + (r.s as number) - 1;
    const u = r.u as number;
    byType[slot]++;
    const ids = lists[row];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id >= capacity) grow(id);
      counts[id * SLOTS + slot]++;
      if (u > last[id]) last[id] = u;
      if (id > top) top = id;
    }
  }
  for (let slot = 0; slot < SLOTS; slot++) if (byType[slot]) agg.byType.set(Math.floor(slot / 2) * 10 + (slot % 2) + 1, byType[slot]);
  for (let id = 0; id <= top; id++) {
    const n = new Map<number, number>();
    for (let slot = 0; slot < SLOTS; slot++) if (counts[id * SLOTS + slot]) n.set(Math.floor(slot / 2) * 10 + (slot % 2) + 1, counts[id * SLOTS + slot]);
    if (n.size) agg.byCompany.set(id, { n, last: last[id] }); // none of the marks touched a company that has no counts
  }
  return agg;
}

// The original joins, kept for a database without resource_companies.
async function aggregateLegacy(content: Db, IT: string, items: string): Promise<Aggregate> {
  const [perType, perCompany] = await content.batch([
    { sql: `${IT} SELECT it.t AS t, it.s AS s, COUNT(*) AS n FROM it JOIN resources r ON r.id = it.id JOIN sources s ON s.id = r.source_id
            WHERE ${VISIBLE} AND ${MATCHES_TYPE} GROUP BY it.t, it.s`, params: [items] },
    { sql: `${IT} SELECT cr.company_id AS company_id, it.t AS t, it.s AS s, COUNT(DISTINCT it.id) AS n, MAX(it.u) AS last_updated
            FROM it JOIN resources r ON r.id = it.id JOIN sources s ON s.id = r.source_id JOIN company_resources cr ON cr.resource_id = r.id
            WHERE ${VISIBLE} AND ${MATCHES_TYPE} GROUP BY cr.company_id, it.t, it.s`, params: [items] },
  ]);
  const agg: Aggregate = { byType: new Map(), byCompany: new Map() };
  for (const r of perType) add(agg.byType, Number(r.t) * 10 + Number(r.s), Number(r.n));
  for (const r of perCompany) {
    const entry = agg.byCompany.get(Number(r.company_id)) ?? { n: new Map<number, number>(), last: 0 };
    add(entry.n, Number(r.t) * 10 + Number(r.s), Number(r.n));
    entry.last = Math.max(entry.last, Number(r.last_updated));
    agg.byCompany.set(Number(r.company_id), entry);
  }
  return agg;
}

// Company names and totals, for labelling dashboard rows. They change only when content is rebuilt, so they are kept in the
// Worker's memory (about 920 rows read once an hour, instead of up to 1,200 on every dashboard view). If a refresh fails the
// last good copy is used.
interface DirectoryCompany { id: number; slug: string; name: string; dsa: number; hld: number; ai: number }
let directoryMemo: { at: number; ttl: number; byId: Map<number, DirectoryCompany>; bySlug: Map<string, DirectoryCompany> } | undefined;
export const resetDirectoryMemo = () => { directoryMemo = undefined; };
async function companyDirectory(content: Db, now: number) {
  if (directoryMemo && now - directoryMemo.at < directoryMemo.ttl) return directoryMemo;
  try {
    const { companies: rows, fromBlob } = await loadCatalogRows((sql, params) => content.run(sql, params));
    const list = rows.map((r) => ({ id: Number(r.id), slug: String(r.slug), name: String(r.name), dsa: Number(r.dsa), hld: Number(r.hld), ai: Number(r.ai) }));
    directoryMemo = { at: now, ttl: fromBlob ? BLOB_TTL_MS : DIRECTORY_TTL_MS, byId: new Map(list.map((c) => [c.id, c])), bySlug: new Map(list.map((c) => [c.slug, c])) };
  } catch (error) {
    if (!directoryMemo) throw error;
  }
  return directoryMemo;
}
const DIRECTORY_TTL_MS = 60 * 60_000;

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

// ---- the person's marked questions, by kind (the dashboard's question lists) ----

export const MARKS_PAGE_SIZE = 25;
export type MarksFilter = 'all' | 'done' | 'revisit';
export interface MarkedQuestion { type: QuestionType; id: number; title: string; status: 'done' | 'revisit'; updatedAt: number; url: string | null; page: string | null }

// One page of what this person marked, newest first. The users database gives the page (the person's own rows of one kind, one extra row to
// learn whether there is a next page); the content database gives the titles of just those questions. A mark whose question has since been
// hidden or removed is left out. Cost: the person's rows of that kind (at most the question count of the kind) plus one lookup of at most
// 25 questions, and the listing has its own per-person rate limit.
export async function listMarks(users: Db, content: Db, userId: number, type: QuestionType, filter: MarksFilter, page: number): Promise<{ items: MarkedQuestion[]; hasMore: boolean }> {
  const where = filter === 'all' ? "status <> 'none'" : filter === 'done' ? "status = 'done'" : "status = 'revisit'";
  const rows = await users.run(
    `SELECT question_id, status, updated_at FROM user_progress WHERE user_id = ? AND question_type = ? AND ${where} ORDER BY updated_at DESC, question_id DESC LIMIT ? OFFSET ?`,
    [userId, type, MARKS_PAGE_SIZE + 1, (page - 1) * MARKS_PAGE_SIZE]);
  const hasMore = rows.length > MARKS_PAGE_SIZE;
  const slice = rows.slice(0, MARKS_PAGE_SIZE);
  if (!slice.length) return { items: [], hasMore: false };
  const ids = slice.map((r) => Number(r.question_id));
  const found = await content.run(
    `SELECT r.id, r.title, r.url FROM resources r JOIN sources s ON s.id = r.source_id WHERE r.id IN (${ids.map(() => '?').join(',')}) AND ${VISIBLE} AND r.category IN (${list(TYPE_CATEGORIES[type])})`, ids);
  const byId = new Map(found.map((r) => [Number(r.id), r]));
  const items: MarkedQuestion[] = [];
  for (const r of slice) {
    const q = byId.get(Number(r.question_id));
    if (!q) continue;
    const url = typeof q.url === 'string' && q.url !== '' && !q.url.startsWith('local:') ? q.url : null;
    items.push({
      type, id: Number(r.question_id), title: String(q.title), status: r.status === 'done' ? 'done' : 'revisit', updatedAt: Number(r.updated_at),
      // Coding problems open the original problem; AI and system design questions open their answer page.
      url: type === 'company_dsa' ? url : null, page: type === 'company_dsa' ? null : `/q/${Number(r.question_id)}`,
    });
  }
  return { items, hasMore };
}
