import type {
  Answer, AiItem, ApiCategory, CompanyDetail, CompanyRef, Counts, DataStore, DsaItem, Graph, HldItem, ListItem, PrepKind, Profile, ResourceDetail, Solution, Topic, Value,
} from './types';

import { BLOB_TTL_MS, CATALOG_TTL_MS, createCatalog } from './catalog';

export type Row = Record<string, unknown>;
export type Run = (sql: string, params: unknown[]) => Promise<Row[]>;
interface PrepFacets { questions: number; topics: { name: string; answered: number; total: number }[]; companies: { slug: string; name: string; total: number }[] }

const VISIBLE = "s.display_mode IN ('full','link')";

const CATEGORIES: Record<Exclude<ApiCategory, 'behavioral'>, string[]> = {
  dsa: ['leetcode'],
  hld: ['hld', 'system-design'],
  ai: ['ai'],
};
const PREP_CATEGORY: Record<PrepKind, string> = { ai: 'ai', 'system-design': 'hld' };
const inList = (values: string[]) => values.map((v) => `'${v}'`).join(',');
const SERVED_CATEGORIES = inList(Object.values(CATEGORIES).flat());

const apiCategory = (db: string): ApiCategory =>
  (Object.entries(CATEGORIES).find(([, dbCats]) => dbCats.includes(db))?.[0] ?? 'ai') as ApiCategory;

// One row per company; the only place visibility is turned into counts.
export const STATS_SELECT = `
WITH vr AS (
  SELECT r.id, r.category FROM resources r JOIN sources s ON s.id = r.source_id
  WHERE ${VISIBLE} AND r.category IN (${SERVED_CATEGORIES})
)
SELECT c.id AS company_id,
  COUNT(DISTINCT CASE WHEN vr.category IN (${inList(CATEGORIES.dsa)}) THEN vr.id END) AS dsa,
  COUNT(DISTINCT CASE WHEN vr.category IN (${inList(CATEGORIES.hld)}) THEN vr.id END) AS hld,
  COUNT(DISTINCT CASE WHEN vr.category IN (${inList(CATEGORIES.ai)}) THEN vr.id END) AS ai,
  (SELECT COUNT(*) FROM company_values cv JOIN sources s ON s.id = cv.source_id WHERE cv.company_id = c.id AND ${VISIBLE}) AS behavioral,
  EXISTS (SELECT 1 FROM company_profiles cp JOIN sources s ON s.id = cp.source_id WHERE cp.company_id = c.id AND ${VISIBLE}) AS has_profile
FROM companies c
LEFT JOIN company_resources cr ON cr.company_id = c.id
LEFT JOIN vr ON vr.id = cr.resource_id
GROUP BY c.id`;

export const STATS_DDL = `CREATE TABLE company_stats (
  company_id INTEGER PRIMARY KEY REFERENCES companies(id),
  dsa INTEGER NOT NULL, hld INTEGER NOT NULL, ai INTEGER NOT NULL, behavioral INTEGER NOT NULL, has_profile INTEGER NOT NULL
)`;

// Pairs of companies that share a visible HLD question, a < b.
export const EDGES_SELECT = `
WITH hq AS (
  SELECT DISTINCT cr.company_id, cr.resource_id FROM company_resources cr
  JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
  WHERE ${VISIBLE} AND r.category IN (${inList(CATEGORIES.hld)})
)
SELECT a.company_id AS company_a, b.company_id AS company_b, COUNT(*) AS weight
FROM hq a JOIN hq b ON b.resource_id = a.resource_id AND a.company_id < b.company_id
GROUP BY a.company_id, b.company_id`;

export const EDGES_DDL = `CREATE TABLE company_edges (
  company_a INTEGER NOT NULL REFERENCES companies(id),
  company_b INTEGER NOT NULL REFERENCES companies(id),
  weight INTEGER NOT NULL,
  PRIMARY KEY (company_a, company_b)
)`;

// Visible sources behind each company's resources, profile and values, so a company page needs no scan.
export const SOURCES_SELECT = `
SELECT x.company_id, x.source_id FROM (
  SELECT cr.company_id, r.source_id FROM company_resources cr JOIN resources r ON r.id = cr.resource_id
  WHERE r.category IN (${SERVED_CATEGORIES})
  UNION SELECT company_id, source_id FROM company_profiles
  UNION SELECT company_id, source_id FROM company_values
) x JOIN sources s ON s.id = x.source_id WHERE ${VISIBLE}`;

export const SOURCES_DDL = `CREATE TABLE company_sources (
  company_id INTEGER NOT NULL REFERENCES companies(id),
  source_id INTEGER NOT NULL REFERENCES sources(id),
  PRIMARY KEY (company_id, source_id)
)`;

// How many visible coding questions each company has, per time window and difficulty ('*' = any difficulty). Counted once when
// the content is loaded, so a company page reads one row for its total instead of walking every question the company has
// (about 7,000 rows read for Google). Only the unfiltered-by-topic case uses it; a topic filter still counts live.
export const DSA_COUNTS_DDL = `CREATE TABLE company_dsa_counts (
  company_id INTEGER NOT NULL REFERENCES companies(id),
  "window" TEXT NOT NULL,
  level TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (company_id, "window", level)
) WITHOUT ROWID`;

const DSA_ROWS = `FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
  WHERE r.category IN (${inList(CATEGORIES.dsa)}) AND ${VISIBLE}`;
export const DSA_COUNTS_SELECT = `
SELECT cr.company_id AS company_id, cr."window" AS "window", '*' AS level, COUNT(*) AS n ${DSA_ROWS} GROUP BY cr.company_id, cr."window"
UNION ALL
SELECT cr.company_id, cr."window", r.level, COUNT(*) ${DSA_ROWS} AND r.level IS NOT NULL GROUP BY cr.company_id, cr."window", r.level`;

// For the signed-in dashboard: one row per visible question with its kind (0 coding, 1 AI, 2 system design: the codes in
// src/user/queries.ts) and the ids of every company that asks it. The dashboard used to join each marked question to each of
// those companies, row by row (a person who marked 25 popular coding questions read about 5,400 rows, one who marked all
// 4,075 about 113,000). With the companies in one row per question it reads one row per marked question.
export const RESOURCE_COMPANIES_DDL = `CREATE TABLE resource_companies (
  resource_id INTEGER PRIMARY KEY REFERENCES resources(id),
  type_code INTEGER NOT NULL,
  company_ids TEXT NOT NULL
)`;
export const RESOURCE_COMPANIES_SELECT = `
SELECT r.id AS resource_id,
  CASE WHEN r.category IN (${inList(CATEGORIES.dsa)}) THEN 0 WHEN r.category IN (${inList(CATEGORIES.ai)}) THEN 1 ELSE 2 END AS type_code,
  COALESCE((SELECT json_group_array(company_id) FROM (SELECT DISTINCT cr.company_id AS company_id FROM company_resources cr WHERE cr.resource_id = r.id ORDER BY cr.company_id)), '[]') AS company_ids
FROM resources r JOIN sources s ON s.id = r.source_id
WHERE ${VISIBLE} AND r.category IN (${SERVED_CATEGORIES})`;

// The system design and AI questions each company asks, one row per company and question (the coding list keeps its time windows
// and has its own counts above). A company page used to walk every link the company has, coding questions included, to find
// these (about 11,000 rows for Google, twice: once for the list and once for the count); with this table it reads one page.
// type_code: 1 AI, 2 system design (the same codes as resource_companies).
export const COMPANY_PREP_DDL = `CREATE TABLE company_prep_questions (
  company_id INTEGER NOT NULL REFERENCES companies(id),
  type_code INTEGER NOT NULL,
  resource_id INTEGER NOT NULL REFERENCES resources(id),
  PRIMARY KEY (company_id, type_code, resource_id)
) WITHOUT ROWID`;
export const COMPANY_PREP_SELECT = `
SELECT DISTINCT cr.company_id AS company_id,
  CASE WHEN r.category IN (${inList(CATEGORIES.ai)}) THEN 1 ELSE 2 END AS type_code, r.id AS resource_id
FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
WHERE r.category IN (${inList([...CATEGORIES.ai, ...CATEGORIES.hld])}) AND ${VISIBLE}`;

// The same prep-page filters as the live queries in createStore, with the category given as a placeholder (live) or a literal (blob).
const facetTopicsSql = (cat: string) => `SELECT j.value AS name, COUNT(*) AS total, COUNT(qa.resource_id) AS answered
  FROM resources r JOIN sources s ON s.id = r.source_id JOIN json_each(r.topics) j
  LEFT JOIN question_answers qa ON qa.resource_id = r.id
  WHERE r.category = ${cat} AND ${VISIBLE} GROUP BY j.value ORDER BY total DESC, name`;
// Companies that have at least one listed question (answered ones for AI prep), for the company filter.
const facetCompaniesSql = (cat: string, listAll: boolean) => `SELECT c.slug AS slug, c.name AS name, COUNT(DISTINCT r.id) AS total
  FROM company_resources cr JOIN companies c ON c.id = cr.company_id JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
  ${listAll ? '' : 'JOIN question_answers qa ON qa.resource_id = r.id '}WHERE r.category = ${cat} AND ${VISIBLE} GROUP BY c.id ORDER BY total DESC, c.name`;
const facetQuestionsSql = (cat: string) => `SELECT COUNT(*) AS n FROM resources r JOIN sources s ON s.id = r.source_id WHERE r.category = ${cat} AND ${VISIBLE}`;
const facetBlobSql = (name: string, cat: string, listAll: boolean) => `SELECT '${name}' AS name, json_object(
  'questions', (${facetQuestionsSql(`'${cat}'`)}),
  'topics', json((SELECT COALESCE(json_group_array(json_object('name', name, 'answered', answered, 'total', total)), '[]') FROM (${facetTopicsSql(`'${cat}'`)}))),
  'companies', json((SELECT COALESCE(json_group_array(json_object('slug', slug, 'name', name, 'total', total)), '[]') FROM (${facetCompaniesSql(`'${cat}'`, listAll)})))
) AS json`;

// Things every page needs, stored as ONE row each, so a Worker that starts (or whose copy expires) reads 1 row instead of the
// 1,100 (catalog) or 7,500 (AI prep filters) it took to build them. D1's free allowance counts rows, not bytes.
//   catalog              every company with its question counts, and the "asked together" edges
//   prep_facets:ai|hld   topic and company filters and the question total of each prep page
// Built when content is loaded (export and migration 0005), and compared with the live queries by tests/catalog.test.ts.
export const CONTENT_BLOBS_DDL = `CREATE TABLE content_blobs (
  name TEXT PRIMARY KEY,
  json TEXT NOT NULL
) WITHOUT ROWID`;
export const CONTENT_BLOBS_SELECT = `
SELECT 'catalog' AS name, json_object(
  'companies', json((SELECT COALESCE(json_group_array(json_object('id', id, 'name', name, 'slug', slug, 'dsa', dsa, 'hld', hld, 'ai', ai, 'behavioral', behavioral, 'has_profile', has_profile)), '[]')
    FROM (SELECT c.id AS id, c.name AS name, c.slug AS slug, st.dsa AS dsa, st.hld AS hld, st.ai AS ai, st.behavioral AS behavioral, st.has_profile AS has_profile
          FROM companies c JOIN company_stats st ON st.company_id = c.id ORDER BY c.id))),
  'edges', json((SELECT COALESCE(json_group_array(json_array(company_a, company_b, weight)), '[]') FROM (SELECT company_a, company_b, weight FROM company_edges ORDER BY company_a, company_b)))
) AS json
UNION ALL ${facetBlobSql('prep_facets:ai', 'ai', false)}
UNION ALL ${facetBlobSql('prep_facets:hld', 'hld', true)}`;

// A company's question list is ordered by how often it was asked; this index lets D1 read it in that order and stop after one
// page instead of reading and sorting every question the company has.
export const DSA_ORDER_INDEX = 'CREATE INDEX idx_cr_company_window_freq ON company_resources(company_id, "window", frequency DESC, resource_id)';

// Local copy of the exported tables, built from the same DDL so primary keys (and query plans) match D1.
const tempTable = (ddl: string, name: string, select: string) =>
  `${ddl.replace('CREATE TABLE', 'CREATE TEMP TABLE').replace(/ REFERENCES \w+\(\w+\)/g, '')}; INSERT INTO ${name} SELECT * FROM (${select});`;

export const DERIVED_TABLES_SQL = [
  tempTable(STATS_DDL, 'company_stats', STATS_SELECT),
  tempTable(EDGES_DDL, 'company_edges', EDGES_SELECT),
  tempTable(SOURCES_DDL, 'company_sources', SOURCES_SELECT),
  tempTable(DSA_COUNTS_DDL, 'company_dsa_counts', DSA_COUNTS_SELECT),
  tempTable(RESOURCE_COMPANIES_DDL, 'resource_companies', RESOURCE_COMPANIES_SELECT),
  tempTable(COMPANY_PREP_DDL, 'company_prep_questions', COMPANY_PREP_SELECT),
  tempTable(CONTENT_BLOBS_DDL, 'content_blobs', CONTENT_BLOBS_SELECT),
].join('\n');

const COMPANY_COLUMNS = 'c.id, c.name, c.slug, st.dsa, st.hld, st.ai, st.behavioral';
const COMPANY_FROM = 'FROM companies c JOIN company_stats st ON st.company_id = c.id';
const COMPANY_SHOWN = '(st.dsa + st.hld + st.ai > 0 OR st.has_profile = 1)';

const num = (v: unknown) => Number(v ?? 0);
const str = (v: unknown) => (v == null ? null : String(v));
const topics = (v: unknown): string[] => JSON.parse(String(v ?? '[]'));
const counts = (r: Row): Counts => ({ dsa: num(r.dsa), hld: num(r.hld), ai: num(r.ai), behavioral: num(r.behavioral) });

const publicUrl = (v: unknown) => (typeof v === 'string' && v !== '' && !v.startsWith('local:') ? v : null);
const publicRepoUrl = (v: unknown) => publicUrl(v) ?? 'unknown';

const listItem = (r: Row): ListItem => ({
  id: num(r.id), title: String(r.title), url: publicUrl(r.url), difficulty: str(r.difficulty), topics: topics(r.topics),
});
const solution = (r: Row): Solution => ({ title: String(r.title), url: String(r.url), confidence: String(r.confidence), source: String(r.source) });

export function createStore(run: Run, now: () => number = Date.now): DataStore {
  const catalog = createCatalog(run, now);

  // Whether this database has the precomputed coding-question counts (one that was loaded before they existed does not;
  // it then counts live, exactly as before). Remembered for an hour, like the catalog.
  const presence = new Map<string, { at: number; present: boolean }>();
  const hasTable = async (table: string) => {
    const seen = presence.get(table);
    if (seen && now() - seen.at < CATALOG_TTL_MS) return seen.present;
    const present = (await run(`SELECT 1 AS x FROM ${table} LIMIT 1`, []).catch(() => [])).length > 0;
    presence.set(table, { at: now(), present });
    return present;
  };
  const hasDsaCounts = () => hasTable('company_dsa_counts');

  // The topic and company filters of a prep page (and its question total) do not depend on the page or the filter chosen, and
  // change only when content is rebuilt: about 7,500 rows read for the AI page each time a different page or topic missed the
  // CDN. They are kept in memory for an hour per kind (the last good copy is used if a refresh fails).
  const facetMemo = new Map<string, { at: number; value: PrepFacets; ttl: number }>();
  async function facets(category: string, listAll: boolean): Promise<PrepFacets> {
    const hit = facetMemo.get(category);
    if (hit && now() - hit.at < hit.ttl) return hit.value;
    try {
      // One stored row when the database has it (a copy may then be refreshed every 10 minutes at almost no cost) ...
      const blob = await run('SELECT json FROM content_blobs WHERE name = ?', [`prep_facets:${category}`]).catch(() => []);
      if (blob.length) {
        const value = JSON.parse(String(blob[0].json)) as PrepFacets;
        facetMemo.set(category, { at: now(), value, ttl: BLOB_TTL_MS });
        return value;
      }
      // ... otherwise the live queries (about 7,500 rows for the AI page), so a copy is kept for an hour.
      const [perTopic, perCompany, questions] = await Promise.all([
        run(facetTopicsSql('?'), [category]),
        run(facetCompaniesSql('?', listAll), [category]),
        total(facetQuestionsSql('?'), [category]),
      ]);
      const value: PrepFacets = {
        questions,
        topics: perTopic.map((r) => ({ name: String(r.name), answered: num(r.answered), total: num(r.total) })),
        companies: perCompany.map((r) => ({ slug: String(r.slug), name: String(r.name), total: num(r.total) })),
      };
      facetMemo.set(category, { at: now(), value, ttl: CATALOG_TTL_MS });
      return value;
    } catch (error) {
      if (hit) return hit.value;
      throw error;
    }
  }
  const one = async (sql: string, params: unknown[] = []) => (await run(sql, params))[0];
  const total = async (sql: string, params: unknown[]) => num((await one(sql, params))?.n);

  const values = async (companyId: number): Promise<Value[]> =>
    (await run(
      `SELECT cv.name, cv.my_blurb AS blurb, cv.official_source_url FROM company_values cv JOIN sources s ON s.id = cv.source_id
       WHERE cv.company_id = ? AND ${VISIBLE} ORDER BY cv.id`, [companyId],
    )).map((r) => ({ name: String(r.name), blurb: str(r.blurb), official_source_url: str(r.official_source_url) }));

  const categoryPage = async (companyId: number, category: ApiCategory, limit: number, offset: number) => {
    if (await hasTable('company_prep_questions')) {
      const code = category === 'ai' ? 1 : 2;
      const rows = await run(
        `SELECT r.id, r.title, r.url, r.level AS difficulty, r.topics FROM company_prep_questions q JOIN resources r ON r.id = q.resource_id
         WHERE q.company_id = ? AND q.type_code = ? ORDER BY q.resource_id LIMIT ? OFFSET ?`, [companyId, code, limit, offset]);
      return { items: rows.map(listItem), total: await total('SELECT COUNT(*) AS n FROM company_prep_questions WHERE company_id = ? AND type_code = ?', [companyId, code]) };
    }
    const where = `FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
      WHERE cr.company_id = ? AND r.category IN (${inList(CATEGORIES[category as keyof typeof CATEGORIES])}) AND ${VISIBLE}`;
    const rows = await run(
      `SELECT r.id, r.title, r.url, r.level AS difficulty, r.topics ${where} GROUP BY r.id ORDER BY r.id LIMIT ? OFFSET ?`,
      [companyId, limit, offset],
    );
    return { items: rows.map(listItem), total: await total(`SELECT COUNT(DISTINCT r.id) AS n ${where}`, [companyId]) };
  };

  return {
    // Answered from the in-memory catalog (src/store/catalog.ts): no database read for a page, a search or a total.
    listCompanies: (q, { limit, offset }) => catalog.list(q, limit, offset),

    async findCompany(slug) {
      const r = await one(`SELECT ${COMPANY_COLUMNS} ${COMPANY_FROM} WHERE c.slug = ? AND ${COMPANY_SHOWN}`, [slug]);
      return r ? { id: num(r.id), name: String(r.name), slug: String(r.slug), counts: counts(r) } : null;
    },

    async getCompany(company: CompanyRef): Promise<CompanyDetail> {
      const p = await one(
        `SELECT cp.summary, cp.rounds_json, cp.source_urls, cp.confidence, cp.level, cp.notes, cp.last_reviewed
         FROM company_profiles cp JOIN sources s ON s.id = cp.source_id WHERE cp.company_id = ? AND ${VISIBLE}`, [company.id],
      );
      let profile: Profile | null = null;
      if (p) {
        const rounds = JSON.parse(String(p.rounds_json));
        profile = {
          summary: String(p.summary), rounds: rounds.rounds ?? [], other_steps: rounds.other_steps ?? [],
          confidence: p.confidence as Profile['confidence'], level: str(p.level), notes: str(p.notes),
          source_urls: JSON.parse(String(p.source_urls)), last_reviewed: String(p.last_reviewed),
        };
      }
      const sources = await run(
        `SELECT s.name, s.repo_url, s.license FROM company_sources cs JOIN sources s ON s.id = cs.source_id
         WHERE cs.company_id = ? ORDER BY s.id`, [company.id],
      );
      return {
        name: company.name, slug: company.slug, profile, categories: company.counts, values: await values(company.id),
        sources: sources.map((s) => ({ name: String(s.name), repo_url: publicRepoUrl(s.repo_url), license: String(s.license) })),
      };
    },

    async listDsa(companyId, { timeWindow, difficulty, topic, limit, offset }) {
      const where = `FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
        WHERE cr.company_id = ? AND cr."window" = ? AND r.category IN (${inList(CATEGORIES.dsa)}) AND ${VISIBLE}
          AND (? IS NULL OR r.level = ?)
          AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(r.topics) j WHERE j.value = ?))`;
      const params = [companyId, timeWindow, difficulty ?? null, difficulty ?? null, topic ?? null, topic ?? null];
      const rows = await run(
        `SELECT r.id, r.title, r.url, r.level AS difficulty, r.topics, cr.frequency ${where}
         ORDER BY cr.frequency DESC, r.id LIMIT ? OFFSET ?`, [...params, limit, offset],
      );
      return {
        items: rows.map((r): DsaItem => ({ ...listItem(r), difficulty: listItem(r).difficulty as DsaItem['difficulty'], frequency: r.frequency == null ? null : num(r.frequency) })),
        total: topic === undefined && await hasDsaCounts()
          ? num((await one('SELECT n FROM company_dsa_counts WHERE company_id = ? AND "window" = ? AND level = ?', [companyId, timeWindow, difficulty ?? '*']))?.n)
          : await total(`SELECT COUNT(*) AS n ${where}`, params),
      };
    },

    async listHld(companyId, { limit, offset }) {
      const page = await categoryPage(companyId, 'hld', limit, offset);
      const rows = await run(
        `SELECT qs.question_id, qs.title, qs.url, qs.confidence, s.name AS source FROM question_solutions qs JOIN sources s ON s.id = qs.source_id
         WHERE qs.approved = 1 AND ${VISIBLE}
           AND EXISTS (SELECT 1 FROM company_resources cr WHERE cr.company_id = ? AND cr.resource_id = qs.question_id)
         ORDER BY qs.id`, [companyId],
      );
      const byQuestion = new Map<number, Solution[]>();
      for (const r of rows) byQuestion.set(num(r.question_id), [...(byQuestion.get(num(r.question_id)) ?? []), solution(r)]);
      // Our own collected links and summary come first; the matcher's solutions stay as a fallback.
      const ids = page.items.map((i) => i.id);
      const linkRows = ids.length
        ? await run(
          `SELECT ql.resource_id, ql.label, ql.url FROM question_links ql JOIN sources s ON s.id = ql.source_id
           WHERE ql.resource_id IN (${ids.join(',')}) AND ${VISIBLE} ORDER BY ql.resource_id, ql.position`, [],
        )
        : [];
      const infoRows = ids.length
        ? await run(
          `SELECT qi.resource_id, qi.summary FROM question_info qi JOIN sources s ON s.id = qi.source_id
           WHERE qi.resource_id IN (${ids.join(',')}) AND ${VISIBLE}`, [],
        )
        : [];
      return {
        total: page.total,
        items: page.items.map((i): HldItem => ({
          ...i, url: null, solutions: byQuestion.get(i.id) ?? [],
          summary: str(infoRows.find((r) => num(r.resource_id) === i.id)?.summary),
          links: linkRows.filter((r) => num(r.resource_id) === i.id).map((r) => ({ label: String(r.label), url: String(r.url) })),
        })),
      };
    },

    async listAi(companyId, { limit, offset }) {
      const page = await categoryPage(companyId, 'ai', limit, offset);
      const ids = page.items.map((i) => i.id);
      const answered = new Set(
        ids.length
          ? (await run(
            `SELECT qa.resource_id FROM question_answers qa JOIN sources s ON s.id = qa.source_id
             WHERE qa.resource_id IN (${ids.join(',')}) AND ${VISIBLE}`, [],
          )).map((r) => num(r.resource_id))
          : [],
      );
      return { total: page.total, items: page.items.map((i): AiItem => ({ ...i, has_answer: answered.has(i.id) })) };
    },

    async getBehavioral(companyId) {
      const topicRows = await run(
        `SELECT bt.slug, bt.name, bt.question_types, bt.typical_round FROM behavioral_topics bt JOIN sources s ON s.id = bt.source_id
         WHERE ${VISIBLE} ORDER BY bt.rowid`, [],
      );
      const topics: Topic[] = topicRows.map((r) => ({
        slug: String(r.slug), name: String(r.name), question_types: str(r.question_types), typical_round: str(r.typical_round),
      }));
      return { values: await values(companyId), topics };
    },

    async listPrep(kind, { topic, company }, { limit, offset }) {
      const category = PREP_CATEGORY[kind];
      // AI prep lists the questions that have a written answer; system design lists every question with its collected links.
      const listAll = kind === 'system-design';
      const where = `FROM ${listAll ? '' : 'question_answers qa JOIN '}resources r ${listAll ? '' : 'ON r.id = qa.resource_id '}JOIN sources s ON s.id = r.source_id
        WHERE r.category = ? AND ${VISIBLE} AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(r.topics) j WHERE j.value = ?))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM company_resources cr JOIN companies c ON c.id = cr.company_id WHERE cr.resource_id = r.id AND c.slug = ?))`;
      const params = [category, topic ?? null, topic ?? null, company ?? null, company ?? null];
      const rows = await run(`SELECT r.id, r.title, r.topics, ${listAll ? 'NULL' : 'qa.written'} AS written ${where} ORDER BY ${listAll ? '' : 'qa.written DESC, '}r.id LIMIT ? OFFSET ?`, [...params, limit, offset]);
      const ids = rows.map((r) => num(r.id));
      const linkRows = listAll && ids.length
        ? await run(
          `SELECT ql.resource_id, ql.label, ql.url FROM question_links ql JOIN sources s ON s.id = ql.source_id
           WHERE ql.resource_id IN (${ids.join(',')}) AND ${VISIBLE} ORDER BY ql.resource_id, ql.position`, [],
        )
        : [];
      const infoRows = listAll && ids.length
        ? await run(
          `SELECT qi.resource_id, qi.summary, qi.concepts_json FROM question_info qi JOIN sources s ON s.id = qi.source_id
           WHERE qi.resource_id IN (${ids.join(',')}) AND ${VISIBLE}`, [],
        )
        : [];
      const facet = await facets(category, listAll);
      return {
        items: rows.map((r) => ({
          id: num(r.id), title: String(r.title), topics: topics(r.topics), written: str(r.written),
          summary: str(infoRows.find((i) => num(i.resource_id) === num(r.id))?.summary),
          concepts: topics(infoRows.find((i) => num(i.resource_id) === num(r.id))?.concepts_json),
          links: linkRows.filter((l) => num(l.resource_id) === num(r.id)).map((l) => ({ label: String(l.label), url: String(l.url) })),
        })),
        total: await total(`SELECT COUNT(*) AS n ${where}`, params),
        questions: facet.questions,
        topics: facet.topics,
        companies: facet.companies,
      };
    },

    async getResource(id) {
      const r = await one(
        `SELECT r.id, r.title, r.category, r.url, r.level AS difficulty, r.topics, s.name AS source, s.license,
                CASE WHEN s.display_mode = 'full' THEN r.content_md END AS content_md
         FROM resources r JOIN sources s ON s.id = r.source_id
         WHERE r.id = ? AND r.category IN (${SERVED_CATEGORIES}) AND ${VISIBLE}`, [id],
      );
      if (!r) return null;
      const companies = await run(
        `SELECT DISTINCT c.name, c.slug FROM company_resources cr JOIN companies c ON c.id = cr.company_id WHERE cr.resource_id = ? ORDER BY c.name`, [id],
      );
      const solutions = await run(
        `SELECT qs.title, qs.url, qs.confidence, s.name AS source FROM question_solutions qs JOIN sources s ON s.id = qs.source_id
         WHERE qs.question_id = ? AND qs.approved = 1 AND ${VISIBLE} ORDER BY qs.id`, [id],
      );
      const a = await one(
        `SELECT qa.answer_json, qa.written FROM question_answers qa JOIN sources s ON s.id = qa.source_id
         WHERE qa.resource_id = ? AND ${VISIBLE}`, [id],
      );
      const answer: Answer | null = a ? { ...JSON.parse(String(a.answer_json)), written: String(a.written) } : null;
      return {
        ...listItem(r), category: apiCategory(String(r.category)), answer, content_md: str(r.content_md),
        source: { name: String(r.source), license: String(r.license) },
        companies: companies.map((c) => ({ name: String(c.name), slug: String(c.slug) })),
        solutions: solutions.map(solution),
      } satisfies ResourceDetail;
    },

    getGraph: (limit): Promise<Graph> => catalog.graph(limit),

    async listSources() {
      const rows = await run(
        `SELECT s.name, s.repo_url, s.license, s.author, s.license_text, s.notice_text, s.adapted, s.adaptation_note
         FROM sources s WHERE ${VISIBLE} ORDER BY s.id`, [],
      );
      return rows.map((r) => ({
        name: String(r.name), repo_url: publicRepoUrl(r.repo_url), license: String(r.license), author: str(r.author),
        license_text: str(r.license_text), notice_text: str(r.notice_text), adapted: num(r.adapted) === 1, adaptation_note: str(r.adaptation_note),
      }));
    },
  };
}
