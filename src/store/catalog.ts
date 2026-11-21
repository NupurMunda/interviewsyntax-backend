import type { Counts, Graph } from './types';
import type { Row, Run } from './queries';

// The company catalog (460 companies, their question counts and the 183 "asked together" edges) changes only when content is
// rebuilt, but the public list, its search, its total and the graph used to scan it on every uncached request: about 2,300
// rows read for one page of the list and 3,100 for the graph, each time a different page, search or limit missed the CDN.
// The Free plan counts rows read for the whole account, so the catalog is read ONCE (about 1,100 rows) and kept in the
// Worker's memory; pages, searches, totals and the graph are then answered from memory.
//
// Behaviour is identical to the SQL it replaces (same filter, same order, same search). Two details are matched on purpose:
// SQLite's lower() only folds ASCII letters, and ORDER BY on text compares bytes, which for UTF-8 is code point order.
// If a refresh fails (for example D1 is unavailable) the last good copy keeps being served instead of an error.

interface Company { id: number; slug: string; name: string; counts: Counts; shown: boolean; size: number; lower?: string }
interface Loaded { at: number; ttl: number; compare: (a: string, b: string) => number; companies: Company[]; shown: Company[]; edges: { a: number; b: number; weight: number }[] }

export const CATALOG_TTL_MS = 60 * 60_000; // built from the live queries (about 1,100 rows)
export const BLOB_TTL_MS = 10 * 60_000;     // read from the one stored row: cheap enough to refresh often

// The catalog as rows: from the single stored row (content_blobs) when the database has it, otherwise from the two live queries.
export async function loadCatalogRows(run: Run): Promise<{ companies: Row[]; edges: Row[]; fromBlob: boolean }> {
  const blob = await run("SELECT json FROM content_blobs WHERE name = 'catalog'", []).catch(() => []);
  if (blob.length) {
    const parsed = JSON.parse(String(blob[0].json)) as { companies: Row[]; edges: [number, number, number][] };
    return { companies: parsed.companies, edges: parsed.edges.map(([a, b, weight]) => ({ company_a: a, company_b: b, weight })), fromBlob: true };
  }
  const [companies, edges] = await Promise.all([
    run('SELECT c.id, c.name, c.slug, st.dsa, st.hld, st.ai, st.behavioral, st.has_profile FROM companies c JOIN company_stats st ON st.company_id = c.id', []),
    run('SELECT company_a, company_b, weight FROM company_edges', []),
  ]);
  return { companies, edges, fromBlob: false };
}

const num = (v: unknown) => Number(v ?? 0);
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const byCodePoint = (a: string, b: string) => {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
};

// JavaScript compares strings by UTF-16 unit, which equals code point order unless a character at U+D800 or above is involved (a surrogate
// pair sorts below U+E000 to U+FFFF there, but above it by code point). The names and slugs here are plain, so one check per load lets every
// comparison be a plain one; the exact (allocating) comparison is used only if some name or slug is not. A request that starts a Worker
// sorts the whole catalog, and that cost matters against the 10 ms of CPU the Free plan allows.
const HIGH = /[\ud800-\uffff]/;
const plainCompare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);

export function createCatalog(run: Run, now: () => number = Date.now, ttlMs = CATALOG_TTL_MS) {
  let loaded: Loaded | undefined;
  let loading: Promise<Loaded> | undefined;

  async function load(): Promise<Loaded> {
    const { companies: rows, edges: edgeRows, fromBlob } = await loadCatalogRows(run);
    const companies: Company[] = rows.map((r: Row) => {
      const counts = { dsa: num(r.dsa), hld: num(r.hld), ai: num(r.ai), behavioral: num(r.behavioral) };
      const size = counts.dsa + counts.hld + counts.ai;
      return { id: num(r.id), slug: String(r.slug), name: String(r.name), counts, shown: size > 0 || num(r.has_profile) === 1, size };
    });
    const compare = companies.some((c) => HIGH.test(c.name) || HIGH.test(c.slug)) ? byCodePoint : plainCompare;
    companies.sort((a, b) => compare(a.name, b.name));
    return { at: now(), ttl: fromBlob ? Math.min(ttlMs, BLOB_TTL_MS) : ttlMs, compare, companies, shown: companies.filter((c) => c.shown), edges: edgeRows.map((e) => ({ a: num(e.company_a), b: num(e.company_b), weight: num(e.weight) })) };
  }

  async function get(): Promise<Loaded> {
    if (loaded && now() - loaded.at < loaded.ttl) return loaded;
    loading ??= load().then((l) => (loaded = l)).finally(() => { loading = undefined; });
    try {
      return await loading;
    } catch (error) {
      if (loaded) return loaded; // stale beats an error
      throw error;
    }
  }

  return {
    async list(q: string | undefined, limit: number, offset: number) {
      const { shown } = await get();
      const needle = q === undefined ? undefined : asciiLower(q);
      const matches = needle === undefined ? shown : shown.filter((c) => (c.lower ??= asciiLower(c.name)).includes(needle)); // lowercased on first search, not at load
      return { items: matches.slice(offset, offset + limit).map((c) => ({ name: c.name, slug: c.slug, counts: c.counts })), total: matches.length };
    },

    async graph(limit: number): Promise<Graph> {
      const { companies, edges, compare } = await get();
      const nodes = companies.filter((c) => c.size > 0).sort((a, b) => b.size - a.size || compare(a.name, b.name)).slice(0, limit);
      if (!nodes.length) return { nodes: [], edges: [] };
      const slugOf = new Map(nodes.map((n) => [n.id, n.slug]));
      const kept = edges.filter((e) => slugOf.has(e.a) && slugOf.has(e.b))
        .map((e) => ({ a: slugOf.get(e.a)!, b: slugOf.get(e.b)!, weight: e.weight }))
        .sort((x, y) => y.weight - x.weight || compare(x.a, y.a) || compare(x.b, y.b));
      return { nodes: nodes.map((n) => ({ slug: n.slug, name: n.name, size: n.size })), edges: kept };
    },
  };
}
