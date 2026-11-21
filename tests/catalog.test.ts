import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createCatalog } from '../src/store/catalog';
import { createStore, DERIVED_TABLES_SQL, type Row } from '../src/store/queries';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

// The in-memory catalog must answer exactly what the SQL it replaced answered. This keeps that SQL as the reference and
// compares both on the fixture (always) and on any other knowledge base named in CATALOG_EQ_DB (to check real content).
const path = process.env.CATALOG_EQ_DB ?? new URL('../fixtures/sample.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const db = new DatabaseSync(path, { readOnly: true });
db.exec(DERIVED_TABLES_SQL);
const run = async (sql: string, params: unknown[]) => db.prepare(sql).all(...(params as never[])) as Row[];

const FROM = 'FROM companies c JOIN company_stats st ON st.company_id = c.id';
const SHOWN = '(st.dsa + st.hld + st.ai > 0 OR st.has_profile = 1)';
async function referenceList(q: string | undefined, limit: number, offset: number) {
  const where = `${SHOWN} AND (? IS NULL OR instr(lower(c.name), lower(?)) > 0)`;
  const params = [q ?? null, q ?? null];
  const rows = await run(`SELECT c.id, c.name, c.slug, st.dsa, st.hld, st.ai, st.behavioral ${FROM} WHERE ${where} ORDER BY c.name LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const [{ n }] = await run(`SELECT COUNT(*) AS n ${FROM} WHERE ${where}`, params);
  return {
    items: rows.map((r) => ({ name: String(r.name), slug: String(r.slug), counts: { dsa: Number(r.dsa), hld: Number(r.hld), ai: Number(r.ai), behavioral: Number(r.behavioral) } })),
    total: Number(n),
  };
}
async function referenceGraph(limit: number) {
  const nodeRows = await run(`SELECT c.id, c.slug, c.name, st.dsa + st.hld + st.ai AS size ${FROM} WHERE st.dsa + st.hld + st.ai > 0 ORDER BY size DESC, c.name LIMIT ?`, [limit]);
  if (!nodeRows.length) return { nodes: [], edges: [] };
  const ids = nodeRows.map((r) => Number(r.id)).join(',');
  const edgeRows = await run(`SELECT ca.slug AS a, cb.slug AS b, e.weight FROM company_edges e JOIN companies ca ON ca.id = e.company_a JOIN companies cb ON cb.id = e.company_b
    WHERE e.company_a IN (${ids}) AND e.company_b IN (${ids}) ORDER BY e.weight DESC, ca.slug, cb.slug`, []);
  return {
    nodes: nodeRows.map((r) => ({ slug: String(r.slug), name: String(r.name), size: Number(r.size) })),
    edges: edgeRows.map((r) => ({ a: String(r.a), b: String(r.b), weight: Number(r.weight) })),
  };
}

describe('company catalog (in-memory) matches the SQL it replaced', () => {
  const catalog = createCatalog(run);
  const searches = [undefined, 'a', 'e', 'go', 'GO', 'Go', 'oo', 'zzzz', 'x', ' ', '.', 'inc', 'ac', 'é', 'İ'];

  it('lists, searches and counts exactly like the query', async () => {
    for (const q of searches) {
      for (const [limit, offset] of [[24, 0], [1, 0], [3, 2], [24, 24], [100, 0], [5, 1000]] as const) {
        expect(await catalog.list(q, limit, offset), `q=${q} limit=${limit} offset=${offset}`).toEqual(await referenceList(q, limit, offset));
      }
    }
  });

  it('builds the graph exactly like the query', async () => {
    for (const limit of [1, 2, 5, 10, 40, 100, 1000]) expect(await catalog.graph(limit), `limit=${limit}`).toEqual(await referenceGraph(limit));
  });

  it('goes through the store the API uses', async () => {
    const store = createStore(run);
    expect(await store.listCompanies(undefined, { limit: 24, offset: 0 })).toEqual(await referenceList(undefined, 24, 0));
    expect(await store.getGraph(40)).toEqual(await referenceGraph(40));
  });
});

describe('company catalog reads the database rarely and fails soft', () => {
  const counting = () => {
    const seen: string[] = [];
    return { seen, run: (async (sql: string, params: unknown[]) => { seen.push(sql); return run(sql, params); }) as typeof run };
  };

  it('reads once (the stored catalog row) for any number of pages, searches and graphs within the hour', async () => {
    const c = counting();
    const catalog = createCatalog(c.run);
    await Promise.all([catalog.list(undefined, 24, 0), catalog.list('a', 5, 0), catalog.graph(10)]);
    for (let i = 0; i < 20; i++) { await catalog.list(undefined, 24, i); await catalog.graph(i + 1); }
    expect(c.seen).toHaveLength(1);
  });

  it('reloads after the hour, and keeps serving the old copy if the reload fails', async () => {
    const c = counting();
    let clock = 0;
    let broken = false;
    const catalog = createCatalog((sql, params) => (broken ? Promise.reject(new Error('d1 down')) : c.run(sql, params)), () => clock, 1000);
    const first = await catalog.list(undefined, 24, 0);
    clock = 999;
    await catalog.list(undefined, 24, 0);
    expect(c.seen).toHaveLength(1);
    clock = 1001;
    await catalog.list(undefined, 24, 0);
    expect(c.seen).toHaveLength(2);
    broken = true;
    clock = 5000;
    expect(await catalog.list(undefined, 24, 0)).toEqual(first);
    broken = false;
    expect(await catalog.list(undefined, 24, 0)).toEqual(first);
    expect(c.seen).toHaveLength(3);
  });

  it('fails (rather than inventing data) when nothing has ever loaded', async () => {
    const catalog = createCatalog(() => Promise.reject(new Error('d1 down')));
    await expect(catalog.list(undefined, 24, 0)).rejects.toThrow();
  });
});

describe('precomputed coding-question counts match the live count', () => {
  const withTable = createStore(run);
  // A database loaded before the table existed: every use of it fails, so the store must count live.
  const withoutTable = createStore((sql, params) => (sql.includes('company_dsa_counts') ? Promise.reject(new Error('no such table')) : run(sql, params)));
  const companies = db.prepare('SELECT id FROM companies').all().map((r) => Number((r as { id: number }).id));
  const windows = ['30d', '3m', '6m', '6m+', 'all'] as const;

  it('gives the same total with and without the table, for every company, window and difficulty', async () => {
    let compared = 0;
    for (const id of companies) {
      for (const timeWindow of windows) {
        for (const difficulty of [undefined, 'easy', 'medium', 'hard'] as const) {
          const args = { timeWindow, difficulty, topic: undefined, limit: 1, offset: 0 };
          expect(await withTable.listDsa(id, args), `${id} ${timeWindow} ${difficulty}`).toEqual(await withoutTable.listDsa(id, args));
          compared++;
        }
      }
    }
    expect(compared).toBe(companies.length * 20);
  });

  it('still counts live when a topic filter is used', async () => {
    const topic = String((db.prepare("SELECT j.value AS t FROM resources r, json_each(r.topics) j WHERE r.category = 'leetcode' LIMIT 1").get() as { t?: string } | undefined)?.t ?? 'Array');
    for (const id of companies.slice(0, 20)) {
      const args = { timeWindow: 'all' as const, topic, limit: 5, offset: 0 };
      expect(await withTable.listDsa(id, args)).toEqual(await withoutTable.listDsa(id, args));
    }
  });
});

describe('company system design and AI lists, and prep facets, match the original queries', () => {
  const withTable = createStore(run);
  const withoutTable = createStore((sql, params) => (sql.includes('company_prep_questions') ? Promise.reject(new Error('no such table')) : run(sql, params)));
  const ids = db.prepare('SELECT id FROM companies').all().map((r) => Number((r as { id: number }).id));

  it('gives the same pages and totals with and without company_prep_questions, for every company', async () => {
    for (const id of ids) {
      for (const [limit, offset] of [[20, 0], [3, 1], [50, 40]] as const) {
        expect(await withTable.listHld(id, { limit, offset }), `hld ${id}`).toEqual(await withoutTable.listHld(id, { limit, offset }));
        expect(await withTable.listAi(id, { limit, offset }), `ai ${id}`).toEqual(await withoutTable.listAi(id, { limit, offset }));
      }
    }
  });

  it('prep facets (topics, companies, question total) equal what the queries return, and are read once', async () => {
    const seen: string[] = [];
    const store = createStore(async (sql, params) => { seen.push(sql); return run(sql, params); });
    for (const kind of ['ai', 'system-design'] as const) {
      const category = kind === 'ai' ? 'ai' : 'hld';
      const listAll = kind === 'system-design';
      const topics = await run(`SELECT j.value AS name, COUNT(*) AS total, COUNT(qa.resource_id) AS answered FROM resources r JOIN sources s ON s.id = r.source_id JOIN json_each(r.topics) j
        LEFT JOIN question_answers qa ON qa.resource_id = r.id WHERE r.category = ? AND s.display_mode IN ('full','link') GROUP BY j.value ORDER BY total DESC, name`, [category]);
      const companies = await run(`SELECT c.slug, c.name, COUNT(DISTINCT r.id) AS total FROM company_resources cr JOIN companies c ON c.id = cr.company_id JOIN resources r ON r.id = cr.resource_id
        JOIN sources s ON s.id = r.source_id ${listAll ? '' : 'JOIN question_answers qa ON qa.resource_id = r.id '}WHERE r.category = ? AND s.display_mode IN ('full','link') GROUP BY c.id ORDER BY total DESC, c.name`, [category]);
      const [{ n }] = await run("SELECT COUNT(*) AS n FROM resources r JOIN sources s ON s.id = r.source_id WHERE r.category = ? AND s.display_mode IN ('full','link')", [category]);
      const first = await store.listPrep(kind, {}, { limit: 5, offset: 0 });
      expect(first.topics).toEqual(topics.map((r) => ({ name: String(r.name), answered: Number(r.answered), total: Number(r.total) })));
      expect(first.companies).toEqual(companies.map((r) => ({ slug: String(r.slug), name: String(r.name), total: Number(r.total) })));
      expect(first.questions).toBe(Number(n));
      const before = seen.length;
      const second = await store.listPrep(kind, {}, { limit: 5, offset: 5 });
      expect(second.topics).toEqual(first.topics);
      expect(seen.slice(before).some((s) => /json_each\(r\.topics\) j\s+LEFT JOIN question_answers/.test(s))).toBe(false); // facets came from memory
    }
  });
});

describe('content_blobs (one stored row each) match the live queries', () => {
  const noBlobs = (sql: string, params: unknown[]) => (sql.includes('content_blobs') ? Promise.reject(new Error('no such table')) : run(sql, params));
  const seen: string[] = [];
  const counting = async (sql: string, params: unknown[]) => { seen.push(sql); return run(sql, params); };

  it('has a catalog row and a prep-facets row per kind', async () => {
    const names = (await run('SELECT name FROM content_blobs ORDER BY name', [])).map((r) => String(r.name));
    expect(names).toEqual(['catalog', 'prep_facets:ai', 'prep_facets:hld']);
  });

  it('gives the same company list and graph from the stored row as from the live queries', async () => {
    const stored = createCatalog(run);
    const live = createCatalog(noBlobs);
    for (const [q, limit, offset] of [[undefined, 24, 0], [undefined, 5, 5], ['a', 10, 0], ['zzzz', 10, 0]] as const) {
      expect(await stored.list(q, limit, offset)).toEqual(await live.list(q, limit, offset));
    }
    for (const limit of [5, 40, 200]) expect(await stored.graph(limit)).toEqual(await live.graph(limit));
  });

  it('gives the same prep pages and filters, reading 1 row for the filters instead of the live aggregation', async () => {
    const stored = createStore(counting);
    const live = createStore(noBlobs);
    for (const kind of ['ai', 'system-design'] as const) {
      const a = await stored.listPrep(kind, {}, { limit: 5, offset: 0 });
      const b = await live.listPrep(kind, {}, { limit: 5, offset: 0 });
      expect(a).toEqual(b);
    }
    expect(seen.some((s) => /json_each\(r\.topics\) j\s+LEFT JOIN question_answers/.test(s))).toBe(false);
  });

  it('falls back to the live queries when the stored row is absent (an older database)', async () => {
    const live = createStore(noBlobs);
    expect((await live.listPrep('ai', {}, { limit: 1, offset: 0 })).topics.length).toBeGreaterThan(0);
  });
});

describe('catalog ordering: the fast comparison and the exact one agree with SQLite (UTF-8 byte order)', () => {
  // Names chosen so UTF-16 order and code point order differ: an emoji (U+1F600, a surrogate pair) against U+FF21 (fullwidth A), U+4E2D (CJK) and ASCII.
  const names = ['Zeta', 'alpha', 'Ａlpha', '😀 Emoji Co', '中文 Co', 'Beta', 'beta', 'Ünïcode', 'a', 'A', '𐍈 Gothic', 'ｚ'];
  const rows = names.map((name, i) => ({ id: i + 1, name, slug: `slug-${i + 1}`, dsa: 1, hld: 0, ai: 0, behavioral: 0, has_profile: 0 }));
  const byUtf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  const runWith = (list: typeof rows) => (async (sql: string) => (sql.includes('content_blobs') ? [] : sql.includes('company_edges') ? [] : list)) as never;

  it('orders names with characters above U+D800 exactly as SQLite would (code point order)', async () => {
    const out = await createCatalog(runWith(rows)).list(undefined, 50, 0);
    expect(out.items.map((i) => i.name)).toEqual([...names].sort(byUtf8));
  });

  it('orders plain names the same way, with the fast comparison', async () => {
    const plain = ['Zeta', 'alpha', 'Beta', 'beta', 'a', 'A', 'Alpha 2', 'alpha-1', 'Mid Co'];
    const list = plain.map((name, i) => ({ id: i + 1, name, slug: `s-${i}`, dsa: 1, hld: 0, ai: 0, behavioral: 0, has_profile: 0 }));
    const out = await createCatalog(runWith(list)).list(undefined, 50, 0);
    expect(out.items.map((i) => i.name)).toEqual([...plain].sort(byUtf8));
  });

  it('searches case-insensitively for ASCII only, as lower() in SQLite does, with the lowercase form made on first use', async () => {
    const catalog = createCatalog(runWith(rows));
    expect((await catalog.list('ALPHA', 50, 0)).items.map((i) => i.name).sort()).toEqual(['alpha']);
    expect((await catalog.list('ａlpha', 50, 0)).total).toBe(0); // fullwidth letters are not folded by lower()
    expect((await catalog.list('Ａlpha', 50, 0)).items.map((i) => i.name)).toEqual(['Ａlpha']);
  });
});
