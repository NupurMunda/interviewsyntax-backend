// Records, then compares, what the public API answers: the proof for a rollout that the optimizations change no answer.
//
//   node scripts/compare-public.mjs record  <site-url> <out.json>     (before the rollout)
//   node scripts/compare-public.mjs compare <site-url> <before.json>  (after: lists every URL whose answer differs; exit 1 if any)
//
// Read-only: it only GETs public pages of the API through the site (/api/v1/...), about 90 requests, with a cache-busting
// parameter so the Worker, not the CDN's copy, answers. It sends no cookies and no ping, and stores no secret.
// It paces itself (the Worker allows 60 requests a minute per address; a recording takes about 2.5 minutes) and waits out a 429.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [mode, site, file] = process.argv.slice(2);
if (!['record', 'compare'].includes(mode) || !site || !file) { console.error('usage: compare-public.mjs record|compare <site-url> <file.json>'); process.exit(2); }
const base = site.replace(/\/$/, '');
const bust = `cb=${Date.now().toString(36)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PACE_MS = 1500;
const fetchPaced = async (path) => {
  for (let attempt = 0; ; attempt++) {
    await sleep(PACE_MS);
    const r = await fetch(`${base}/api/v1/${path}${path.includes('?') ? '&' : '?'}${bust}`, { headers: { accept: 'application/json' } });
    if (r.status === 429 && attempt < 4) { await sleep(Number(r.headers.get('retry-after') ?? 20) * 1000 + 2000); continue; }
    return { r, text: await r.text() };
  }
};
const get = async (path) => {
  const { r, text } = await fetchPaced(path);
  return { status: r.status, bytes: text.length, sha: createHash('sha256').update(text).digest('hex').slice(0, 16) };
};
const json = async (path) => JSON.parse((await fetchPaced(path)).text);

// The same URLs the site itself asks for (pages of the company list, the graph, prep lists, company pages, questions, sources).
const first = await json('companies?limit=100');
const pages = Math.ceil(first.meta.total / 100);
const slugs = first.data.map((c) => c.slug);
const paths = ['companies?limit=24', 'companies?limit=24&page=2', `companies?limit=100&page=${Math.max(1, pages)}`, 'companies?q=go', 'companies?q=zzzz', 'graph?limit=60', 'graph?limit=10', 'sources', 'prep/ai?limit=24', 'prep/ai?limit=24&page=2', 'prep/system-design?limit=24'];
for (const slug of [...slugs.slice(0, 10), ...slugs.slice(-5)]) paths.push(`companies/${slug}`, `companies/${slug}/dsa?limit=20`, `companies/${slug}/hld?limit=20`, `companies/${slug}/ai?limit=20`, `companies/${slug}/behavioral`);
const prep = await json('prep/ai?limit=5');
for (const q of prep.data?.slice?.(0, 3) ?? []) if (q.id) paths.push(`resources/${q.id}`);
paths.push('resources/1', 'resources/2', 'resources/500');

const out = {};
const queue = [...new Set(paths)];
for (let p; (p = queue.shift());) out[p] = await get(p).catch((e) => ({ error: String(e.message ?? e) }));

if (mode === 'record') {
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), site: base, count: Object.keys(out).length, results: out }, null, 1));
  console.log(`recorded ${Object.keys(out).length} answers to ${file}`);
} else {
  const before = JSON.parse(readFileSync(file, 'utf8')).results;
  const differ = Object.keys(before).filter((p) => JSON.stringify(before[p]) !== JSON.stringify(out[p]));
  const missing = Object.keys(out).filter((p) => !(p in before));
  for (const p of differ) console.log(`DIFFERENT ${p}\n   before ${JSON.stringify(before[p])}\n   after  ${JSON.stringify(out[p])}`);
  console.log(`${Object.keys(before).length} answers compared: ${differ.length ? `${differ.length} DIFFER` : 'all identical'}${missing.length ? ` (${missing.length} new URLs not in the recording)` : ''}`);
  process.exit(differ.length ? 1 : 0);
}
