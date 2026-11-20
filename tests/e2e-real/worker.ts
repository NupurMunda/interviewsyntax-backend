// Test entry for the real-stack browser tests. Everything the product does is the real src/worker.ts. This file only
//  1. points the two Google URLs the Worker calls (token endpoint, signing keys) at a local test provider, and
//  2. offers /__test/sql so tests can look at, and age, rows directly (for example to expire a session), and
//  3. counts D1 rows read/written and queries (GET/POST /__test/costs) so the load test can report what a request costs.
// It exists only in this test configuration; the production entry is src/worker.ts.
import real from '../../src/worker';
import { d1Db, type D1Binding } from '../../src/db';

type Meta = { rows_read?: number; rows_written?: number };
const costs = { queries: 0, rowsRead: 0, rowsWritten: 0 };
const counting = new WeakMap<object, D1Binding>();
function counted(binding: D1Binding): D1Binding {
  let wrapped = counting.get(binding);
  if (!wrapped) {
    wrapped = {
      prepare: (sql) => binding.prepare(sql),
      batch: async (statements) => {
        const results = await binding.batch(statements) as { meta?: Meta }[];
        for (const r of results) { costs.queries++; costs.rowsRead += r.meta?.rows_read ?? 0; costs.rowsWritten += r.meta?.rows_written ?? 0; }
        return results as never;
      },
    };
    counting.set(binding, wrapped);
  }
  return wrapped;
}

interface Env { IDP_BASE: string; USERS_DB: D1Binding; DB: D1Binding; [k: string]: unknown }

const realFetch = globalThis.fetch;
let idp = '';
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (idp && url === 'https://oauth2.googleapis.com/token') return realFetch(`${idp}/token`, init);
  if (idp && url === 'https://www.googleapis.com/oauth2/v3/certs') return realFetch(`${idp}/certs`, init);
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

export default {
  async fetch(request: Request, env: Env, ctx: unknown) {
    idp = env.IDP_BASE;
    const url = new URL(request.url);
    if (url.pathname === '/__test/sql' && request.method === 'POST') {
      const { db, sql, params } = await request.json() as { db: 'users' | 'content'; sql: string; params?: (string | number | null)[] };
      const rows = await d1Db(db === 'users' ? env.USERS_DB : env.DB).run(sql, params ?? []);
      return Response.json({ rows });
    }
    if (url.pathname === '/__test/costs') {
      const snapshot = { ...costs };
      if (request.method === 'POST') Object.assign(costs, { queries: 0, rowsRead: 0, rowsWritten: 0 });
      return Response.json(snapshot);
    }
    return (real as { fetch: (r: Request, e: unknown, c: unknown) => Response | Promise<Response> }).fetch(request, { ...env, USERS_DB: counted(env.USERS_DB), DB: counted(env.DB) }, ctx);
  },
  scheduled: (event: unknown, env: Env) => (real as { scheduled: (e: unknown, env: unknown) => Promise<void> }).scheduled(event, { ...env, USERS_DB: counted(env.USERS_DB), DB: counted(env.DB) }),
};
