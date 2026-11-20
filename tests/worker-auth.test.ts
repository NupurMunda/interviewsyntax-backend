import { afterEach, describe, expect, it, vi } from 'vitest';

// Through the real Worker entry point: the feature flag decides whether the sign-in routes exist at all, and a bad
// configuration can only ever take sign-in down, never the public API.
const limiter = { limit: async () => ({ success: true }) };
const db = { prepare: () => { throw new Error('the content database must not be touched'); } };
const call = async (env: Record<string, unknown>, path: string) => {
  vi.resetModules();
  const worker = (await import('../src/worker')).default;
  return worker.fetch(new Request(`https://api.example${path}`), { DB: db, RATE_LIMITER: limiter, ...env } as never, {});
};
afterEach(() => vi.restoreAllMocks());

describe('AUTH_ENABLED flag', () => {
  it('off (the default): the sign-in routes do not exist', async () => {
    for (const path of ['/v1/me', '/v1/auth/google', '/v1/auth/callback']) {
      const res = await call({}, path);
      expect(res.status, path).toBe(404);
    }
    expect((await call({ AUTH_ENABLED: 'false' }, '/v1/me')).status).toBe(404);
    expect((await call({ AUTH_ENABLED: 'TRUE' }, '/v1/me')).status).toBe(404); // only the exact string "true" enables it
  });

  it('on but misconfigured: sign-in answers 503, the public API is unaffected', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const env of [{ AUTH_ENABLED: 'true' }, { AUTH_ENABLED: 'true', USERS_DB: db }, { AUTH_ENABLED: 'true', USERS_DB: db, GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y', PUBLIC_ORIGIN: 'https://s.example' }]) {
      const res = await call(env, '/v1/me');
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.text()).not.toMatch(/GOOGLE|LEDGER|USERS_DB|secret/i);
    }
    const health = await call({ AUTH_ENABLED: 'true' }, '/v1/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ data: { status: 'ok' }, meta: {} });
  });

  it('only sign-in paths are routed to auth; every other path is the public app', async () => {
    const { isAuthPath } = await import('../src/auth');
    expect(['/v1/me', '/v1/me/progress', '/v1/me/companies/acme', '/v1/me/dashboard', '/v1/auth/google', '/v1/auth/callback', '/v1/auth/logout'].every(isAuthPath)).toBe(true);
    expect(['/v1/health', '/v1/companies', '/v1/mex', '/v1/authx', '/v1/meta', '/admin'].some(isAuthPath)).toBe(false);
  });
});
