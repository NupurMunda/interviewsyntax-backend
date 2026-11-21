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

  it('reads twice (companies, edges) for any number of pages, searches and graphs within the hour', async () => {
    const c = counting();
    const catalog = createCatalog(c.run);
    await Promise.all([catalog.list(undefined, 24, 0), catalog.list('a', 5, 0), catalog.graph(10)]);
    for (let i = 0; i < 20; i++) { await catalog.list(undefined, 24, i); await catalog.graph(i + 1); }
    expect(c.seen).toHaveLength(2);
  });

  it('reloads after the hour, and keeps serving the old copy if the reload fails', async () => {
    const c = counting();
    let clock = 0;
    let broken = false;
    const catalog = createCatalog((sql, params) => (broken ? Promise.reject(new Error('d1 down')) : c.run(sql, params)), () => clock, 1000);
    const first = await catalog.list(undefined, 24, 0);
    clock = 999;
    await catalog.list(undefined, 24, 0);
    expect(c.seen).toHaveLength(2);
    clock = 1001;
    await catalog.list(undefined, 24, 0);
    expect(c.seen).toHaveLength(4);
    broken = true;
    clock = 5000;
    expect(await catalog.list(undefined, 24, 0)).toEqual(first);
    broken = false;
    expect(await catalog.list(undefined, 24, 0)).toEqual(first);
    expect(c.seen).toHaveLength(6);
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
