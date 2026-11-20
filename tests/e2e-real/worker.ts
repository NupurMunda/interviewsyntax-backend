// Test entry for the real-stack browser tests. Everything the product does is the real src/worker.ts. This file only
//  1. points the two Google URLs the Worker calls (token endpoint, signing keys) at a local test provider, and
//  2. offers /__test/sql so tests can look at, and age, rows directly (for example to expire a session).
// It exists only in this test configuration; the production entry is src/worker.ts.
import real from '../../src/worker';
import { d1Db, type D1Binding } from '../../src/db';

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
    return (real as { fetch: (r: Request, e: unknown, c: unknown) => Response | Promise<Response> }).fetch(request, env, ctx);
  },
  scheduled: (real as { scheduled: (e: unknown, env: unknown) => Promise<void> }).scheduled,
};
