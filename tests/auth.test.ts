import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { authConfigFromEnv, AuthConfigError } from '../src/auth/config';
import { pkceChallenge, sha256Hex } from '../src/auth/crypto';
import { createAuthApp, safeNext } from '../src/auth/routes';
import { hasFreshReauth, lookupSession, TOUCH_AFTER_MS } from '../src/auth/session';
import { sqliteDb } from '../src/db-sqlite';
import { deleteAccount } from '../src/deletion';
import { memoryRateLimiter } from '../src/rate-limit';
import { StoreUnavailableError } from '../src/store/types';
import type { TrafficPoint, TrafficSink } from '../src/traffic';

const sql = (p: string) => readFileSync(new URL(`../migrations/${p}`, import.meta.url), 'utf8');
const ORIGIN = 'https://interviewsyntax.example';
const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const SECRET = 'GOCSPX-test-client-secret';
const LEDGER_KEY = 'k'.repeat(40);
const DAY = 86_400_000;
const ENV = { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: SECRET, PUBLIC_ORIGIN: ORIGIN };
const SID = '__Host-sid';
const OAUTH = '__Host-oauth';

let clock = 1_800_000_000_000;
let signing: CryptoKeyPair;
let publicJwk: JsonWebKey;

beforeAll(async () => {
  signing = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  publicJwk = { ...(await crypto.subtle.exportKey('jwk', signing.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' } as JsonWebKey;
});
afterEach(() => vi.restoreAllMocks());

const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
async function mint(claims: Record<string, unknown>, o: { alg?: string; kid?: string; key?: CryptoKey; badSignature?: boolean } = {}) {
  const head = enc({ alg: o.alg ?? 'RS256', kid: o.kid ?? 'k1', typ: 'JWT' });
  const body = enc(claims);
  let sig = o.alg === 'none' ? Buffer.alloc(0) : Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', o.key ?? signing.privateKey, new TextEncoder().encode(`${head}.${body}`)));
  if (o.badSignature) sig = Buffer.from(sig.map((b, i) => (i === 0 ? b ^ 1 : b)));
  return `${head}.${body}.${sig.toString('base64url')}`;
}

// A stand-in for Google: the certs endpoint and the token endpoint. It checks PKCE like Google would.
function fakeGoogle() {
  const g = {
    jwks: [publicJwk] as JsonWebKey[],
    idToken: '',
    tokenCalls: [] as URLSearchParams[],
    certCalls: 0,
    challenge: '',
    pkceOk: true,
    tokenStatus: 200,
    down: false,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (g.down) throw new TypeError('network');
      const url = String(input);
      if (url.startsWith('https://www.googleapis.com/oauth2/v3/certs')) { g.certCalls++; return Response.json({ keys: g.jwks }); }
      if (url === 'https://oauth2.googleapis.com/token') {
        const body = new URLSearchParams(String(init?.body));
        g.tokenCalls.push(body);
        g.pkceOk = (await pkceChallenge(body.get('code_verifier') ?? '')) === g.challenge;
        if (g.tokenStatus !== 200) return new Response('{}', { status: g.tokenStatus });
        return Response.json({ id_token: g.idToken });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch,
  };
  return g;
}

function setup(overrides: { limit?: number; strict?: number; env?: Record<string, string>; traffic?: TrafficSink } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'iw-auth-'));
  const users = sqliteDb(join(d, 'u.db'));
  const content = sqliteDb(join(d, 'c.db'));
  users.raw.exec(sql('users/0001_users.sql'));
  content.raw.exec(sql('content/0001_deletion_ledger.sql'));
  const google = fakeGoogle();
  const cfg = authConfigFromEnv({ ...ENV, ...overrides.env });
  const app = createAuthApp({
    users, content, keys: { current: 1, keys: { 1: LEDGER_KEY } }, cfg, rateLimiter: memoryRateLimiter(overrides.limit ?? 1_000_000), strictLimiter: overrides.strict === undefined ? undefined : memoryRateLimiter(overrides.strict),
    clientIp: () => '203.0.113.9', google: { fetch: google.fetch, now: () => clock }, now: () => clock, traffic: overrides.traffic,
  });
  return { app, users, content, google, cfg };
}
type Env = ReturnType<typeof setup>;

const cookiesOf = (res: Response) => Object.fromEntries(res.headers.getSetCookie().map((c) => { const [kv] = c.split(';'); const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; }));
const cookieHeader = (jar: Record<string, string>) => Object.entries(jar).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
const claims = (nonce: string, extra: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com', aud: CLIENT_ID, azp: CLIENT_ID, sub: 'sub-1001', nonce, email: 'ada@example.com', email_verified: true, name: 'Ada Lovelace',
  iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 3600, ...extra,
});

// Starts a sign-in, returns what the browser would hold plus what Google would see.
async function begin(e: Env, next?: string, jar: Record<string, string> = {}) {
  const res = await e.app.request(`/v1/auth/google${next === undefined ? '' : `?next=${encodeURIComponent(next)}`}`, { headers: { cookie: cookieHeader(jar) } });
  const location = new URL(res.headers.get('location')!);
  const q = location.searchParams;
  e.google.challenge = q.get('code_challenge')!;
  return { res, location, q, state: q.get('state')!, nonce: q.get('nonce')!, oauthCookie: cookiesOf(res)[OAUTH] };
}
async function callback(e: Env, b: Awaited<ReturnType<typeof begin>>, o: { extra?: Record<string, unknown>; token?: string; cookie?: string | null; state?: string; jar?: Record<string, string>; query?: string } = {}) {
  e.google.idToken = o.token ?? await mint(claims(b.nonce, o.extra));
  const jar = { ...(o.jar ?? {}), ...(o.cookie === null ? {} : { [OAUTH]: o.cookie ?? b.oauthCookie }) };
  return e.app.request(`/v1/auth/callback?${o.query ?? `code=abc&state=${o.state ?? b.state}`}`, { headers: { cookie: cookieHeader(jar) } });
}
async function signIn(e: Env, extra: Record<string, unknown> = {}, next?: string) {
  const b = await begin(e, next);
  const res = await callback(e, b, { extra });
  const token = cookiesOf(res)[SID];
  return { res, token, jar: { [SID]: token } };
}
const err = (res: Response) => new URL(res.headers.get('location')!).searchParams.get('auth_error');
const row = (db: { raw: any }, q: string, ...p: unknown[]) => db.raw.prepare(q).get(...p);

describe('configuration', () => {
  it('refuses to enable on missing or unsafe settings', () => {
    expect(() => authConfigFromEnv({})).toThrow(AuthConfigError);
    expect(() => authConfigFromEnv({ ...ENV, PUBLIC_ORIGIN: 'http://example.com' })).toThrow(AuthConfigError);
    expect(() => authConfigFromEnv({ ...ENV, PUBLIC_ORIGIN: `${ORIGIN}/` })).toThrow(AuthConfigError);
    expect(() => authConfigFromEnv({ ...ENV, SESSION_IDLE_DAYS: '100', SESSION_ABSOLUTE_DAYS: '30' })).toThrow(AuthConfigError);
    expect(() => authConfigFromEnv({ ...ENV, SESSION_IDLE_DAYS: 'x' })).toThrow(AuthConfigError);
  });
  it('defaults to 14 idle days, 90 absolute days, 10 minute reauth, __Host- cookies; plain names on http localhost', () => {
    const c = authConfigFromEnv(ENV);
    expect([c.sessionIdleDays, c.sessionAbsoluteDays, c.reauthMaxAgeMinutes, c.cookies.session, c.redirectUri]).toEqual([14, 90, 10, '__Host-sid', `${ORIGIN}/auth/callback`]);
    const local = authConfigFromEnv({ ...ENV, PUBLIC_ORIGIN: 'http://localhost:8888' });
    expect([local.secureCookies, local.cookies.session]).toEqual([false, 'sid']);
  });
});

describe('sign-in', () => {
  it('sends the right request to Google: state, nonce, PKCE S256, minimal scopes, our redirect URI', async () => {
    const e = setup();
    const b = await begin(e, '/prep/ai');
    expect(b.res.status).toBe(302);
    expect(b.location.origin + b.location.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(b.q)).toMatchObject({ client_id: CLIENT_ID, redirect_uri: `${ORIGIN}/auth/callback`, response_type: 'code', scope: 'openid email profile', code_challenge_method: 'S256', prompt: 'select_account' });
    expect(b.q.get('state')!.length).toBeGreaterThanOrEqual(43);
    expect(b.q.get('nonce')!.length).toBeGreaterThanOrEqual(43);
    expect(b.q.get('claims')).toBeNull();
  });

  it('completes: PKCE verifier reaches Google, session cookie is set, /v1/me shows the person', async () => {
    const e = setup();
    const { res, token, jar } = await signIn(e, {}, '/prep/ai');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/prep/ai`);
    expect(e.google.pkceOk).toBe(true);
    expect(e.google.tokenCalls[0].get('client_secret')).toBe(SECRET);
    expect(token.length).toBeGreaterThanOrEqual(43);
    const me = await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } });
    expect(await me.json()).toMatchObject({ signedIn: true, name: 'Ada Lovelace', email: 'ada@example.com' });
  });

  it('sets hardened cookies: HttpOnly, Secure, SameSite=Lax, Path=/, no Domain, __Host- prefix', async () => {
    const e = setup();
    const b = await begin(e);
    const attempt = b.res.headers.getSetCookie().find((c) => c.startsWith(OAUTH))!;
    const done = await callback(e, b);
    const session = done.headers.getSetCookie().find((c) => c.startsWith(SID))!;
    for (const c of [attempt, session]) {
      expect(c).toMatch(/HttpOnly/i); expect(c).toMatch(/Secure/i); expect(c).toMatch(/SameSite=Lax/i); expect(c).toMatch(/Path=\//); expect(c).not.toMatch(/Domain=/i);
    }
    const cleared = done.headers.getSetCookie().find((c) => c.startsWith(OAUTH))!;
    expect(cleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it('stores only a hash of the session token and keeps the Google subject out of sessions', async () => {
    const e = setup();
    const { token } = await signIn(e);
    const all = JSON.stringify([e.users.raw.prepare('SELECT * FROM sessions').all(), e.users.raw.prepare('SELECT * FROM oauth_attempts').all()]);
    expect(all).not.toContain(token);
    expect(row(e.users, 'SELECT id_hash h FROM sessions').h).toBe(await sha256Hex(token));
    expect(all).not.toContain('sub-1001');
    expect(row(e.users, 'SELECT google_sub s, public_ref r FROM users')).toMatchObject({ s: 'sub-1001' });
    expect(row(e.users, 'SELECT COUNT(*) n FROM oauth_attempts').n).toBe(0); // the attempt was consumed
  });

  it('reuses the account on the next sign-in and keeps one user per Google account', async () => {
    const e = setup();
    await signIn(e); await signIn(e);
    expect(row(e.users, 'SELECT COUNT(*) n FROM users').n).toBe(1);
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions').n).toBe(2);
  });

  it('shows no email unless Google says it is verified', async () => {
    const e = setup();
    const { jar } = await signIn(e, { email_verified: false });
    const me = await (await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } })).json() as any;
    expect(me.email).toBeNull();
  });

  it('a cancelled consent screen returns to the site with a generic code', async () => {
    const e = setup();
    const b = await begin(e);
    const res = await callback(e, b, { query: `error=access_denied&state=${b.state}` });
    expect(err(res)).toBe('denied');
    expect(cookiesOf(res)[SID]).toBeUndefined();
  });
});

describe('state, replay and redirects', () => {
  it('rejects a missing or mismatching state cookie (login CSRF) and a forged state', async () => {
    const e = setup();
    const b = await begin(e);
    expect(err(await callback(e, b, { cookie: null }))).toBe('invalid');
    const b2 = await begin(e);
    expect(err(await callback(e, b2, { cookie: 'someone-elses-state' }))).toBe('invalid');
    const b3 = await begin(e);
    expect(err(await callback(e, b3, { state: 'forged', cookie: 'forged' }))).toBe('expired');
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions').n).toBe(0);
  });

  it('a callback can be used once', async () => {
    const e = setup();
    const b = await begin(e);
    expect((await callback(e, b)).status).toBe(302);
    expect(err(await callback(e, b))).toBe('expired');
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions').n).toBe(1);
  });

  it('an attempt expires after ten minutes', async () => {
    const e = setup();
    const b = await begin(e);
    clock += 11 * 60_000;
    expect(err(await callback(e, b))).toBe('expired');
  });

  it('only same-site relative paths survive as the post sign-in destination', () => {
    for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '/\nx', '', undefined, '/auth/callback', '/me', 'x'.repeat(300), '///evil.com', '/..//evil.com']) {
      const out = safeNext(bad);
      expect(out === '/' || out.startsWith('/'), String(bad)).toBe(true);
      expect(out.startsWith('//')).toBe(false);
    }
    expect(safeNext('//evil.com')).toBe('/');
    expect(safeNext('/..//evil.com')).toBe('/');
    expect(safeNext('/prep/ai?topic=x')).toBe('/prep/ai?topic=x');
  });

  it('never redirects off site, whatever next says', async () => {
    const e = setup();
    for (const next of ['//evil.com', 'https://evil.com/x', '/\\evil.com']) {
      const b = await begin(e, next);
      expect((await callback(e, b)).headers.get('location')).toBe(`${ORIGIN}/`);
    }
  });
});

describe('ID token verification', () => {
  // One environment per test: every case here is a refused sign-in, so they can share it (and stay fast under load).
  const bad = async (extra: Record<string, unknown>, o?: Parameters<typeof mint>[1], reason?: string, e: Env = setup()) => {
    const b = await begin(e);
    const res = await callback(e, b, { token: await mint(claims(b.nonce, extra), o) });
    expect(err(res), reason).toBe('invalid');
    expect(cookiesOf(res)[SID]).toBeUndefined();
    expect(row(e.users, 'SELECT COUNT(*) n FROM users').n).toBe(0);
  };
  it('rejects a bad signature', () => bad({}, { badSignature: true }));
  it('rejects a token signed by a different key', async () => {
    const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    await bad({}, { key: other.privateKey });
  });
  it('rejects alg none and alg HS256', async () => { await bad({}, { alg: 'none' }); await bad({}, { alg: 'HS256' }); });
  it('rejects the wrong audience, issuer or nonce, a missing nonce, an expired token, a future token and a missing subject', async () => {
    const e = setup();
    await bad({ aud: 'someone-elses-client' }, undefined, undefined, e);
    await bad({ aud: ['other', CLIENT_ID], azp: 'other' }, undefined, undefined, e);
    await bad({ iss: 'https://evil.example' }, undefined, undefined, e);
    await bad({ nonce: 'a-different-nonce' }, undefined, undefined, e);
    await bad({ nonce: undefined }, undefined, undefined, e);
    await bad({ exp: Math.floor(clock / 1000) - 3600 }, undefined, undefined, e);
    await bad({ iat: Math.floor(clock / 1000) + 3600 }, undefined, undefined, e);
    await bad({ sub: '' }, undefined, undefined, e);
    await bad({ sub: undefined }, undefined, undefined, e);
  });
  it('accepts the other Google issuer spelling', async () => {
    const e = setup();
    const b = await begin(e);
    expect((await callback(e, b, { extra: { iss: 'accounts.google.com' } })).status).toBe(302);
  });
  it('rejects an unknown key id after one refetch, and does not refetch again within a minute', async () => {
    const e = setup();
    const b = await begin(e);
    expect(err(await callback(e, b, { token: await mint(claims(b.nonce), { kid: 'unknown' }) }))).toBe('invalid');
    const calls = e.google.certCalls;
    const b2 = await begin(e);
    expect(err(await callback(e, b2, { token: await mint(claims(b2.nonce), { kid: 'unknown2' }) }))).toBe('invalid');
    expect(e.google.certCalls).toBe(calls);
  });
  it('picks up a rotated key by refetching', async () => {
    const e = setup();
    e.google.jwks = [];
    const b = await begin(e);
    expect(err(await callback(e, b))).toBe('invalid');
    clock += 61_000;
    e.google.jwks = [publicJwk];
    const b2 = await begin(e);
    expect((await callback(e, b2)).status).toBe(302);
  });
  it('treats Google being down as unavailable, not as a bad sign-in', async () => {
    const e = setup();
    const b = await begin(e);
    e.google.down = true;
    expect(err(await callback(e, b))).toBe('unavailable');
    const b2 = await begin(e);
    e.google.down = false; e.google.tokenStatus = 503;
    expect(err(await callback(e, b2))).toBe('unavailable');
    const b3 = await begin(e);
    e.google.tokenStatus = 400;
    expect(err(await callback(e, b3))).toBe('invalid');
  });
});

describe('sessions', () => {
  it('expires by timestamp even when the expired row was never cleaned up', async () => {
    const e = setup();
    const { token, jar } = await signIn(e);
    clock += 15 * DAY; // idle limit is 14 days
    expect((await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } })).status).toBe(401);
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions').n).toBe(1); // still stored: rejection does not depend on cleanup
    expect(await lookupSession(e.users, e.cfg, clock, token)).toBeNull();
  });

  it('slides the idle window with use but never past the absolute limit', async () => {
    const e = setup();
    const { token, jar } = await signIn(e);
    for (let day = 0; day < 80; day += 10) { clock += 10 * DAY; expect((await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } })).status, `day ${day}`).toBe(200); }
    clock += 11 * DAY; // 91 days since sign-in
    expect(await lookupSession(e.users, e.cfg, clock, token)).toBeNull();
  });

  it('honours a shortened absolute limit immediately', async () => {
    const e = setup();
    const { token } = await signIn(e);
    clock += 3 * DAY;
    const shorter = authConfigFromEnv({ ...ENV, SESSION_IDLE_DAYS: '1', SESSION_ABSOLUTE_DAYS: '2' });
    expect(await lookupSession(e.users, shorter, clock, token)).toBeNull();
  });

  it('writes at most once an hour while a session is in use', async () => {
    const e = setup();
    const { token } = await signIn(e);
    const seen = () => row(e.users, 'SELECT last_seen_at t FROM sessions').t;
    const first = seen();
    clock += TOUCH_AFTER_MS - 1000; await lookupSession(e.users, e.cfg, clock, token);
    expect(seen()).toBe(first);
    clock += 2000; await lookupSession(e.users, e.cfg, clock, token);
    expect(seen()).toBe(clock);
  });

  it('cleanup at sign-in is bounded and never needed for correctness', async () => {
    const e = setup();
    await signIn(e);
    const id = row(e.users, 'SELECT id FROM users').id;
    for (let i = 0; i < 200; i++) e.users.raw.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,NULL)').run(`old${i}`, id, null, null, 1, 1, 2);
    await signIn(e);
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions WHERE expires_at <= ?', clock).n).toBe(150); // 50 per sign-in
    for (let i = 0; i < 200; i++) expect(await lookupSession(e.users, e.cfg, clock, `old${i}`)).toBeNull();
  }, 30_000); // 200 lookups; the default 5 s is too tight when the whole gate is running at once

  it('a user who is being deleted has no valid sessions', async () => {
    const e = setup();
    const { jar } = await signIn(e);
    e.users.raw.exec('UPDATE users SET deleting_at = 1');
    expect((await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } })).status).toBe(401);
  });
});

describe('/v1/me and logout', () => {
  it('answers signed out with no cookie, 401 and a cleared cookie for an unknown one, 503 and a kept cookie when the database is down', async () => {
    const e = setup();
    const none = await e.app.request('/v1/me');
    expect([none.status, await none.json()]).toEqual([200, { signedIn: false }]);
    const unknown = await e.app.request('/v1/me', { headers: { cookie: `${SID}=nonsense` } });
    expect(unknown.status).toBe(401);
    expect(unknown.headers.getSetCookie().join()).toMatch(new RegExp(`${SID}=;`));
    const { jar } = await signIn(e);
    e.users.run = async () => { throw new StoreUnavailableError('down'); };
    const down = await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } });
    expect(down.status).toBe(503);
    expect(down.headers.getSetCookie().filter((c) => c.startsWith(SID))).toEqual([]);
  });

  it('logout needs our own origin, deletes the session on the server and clears the cookie', async () => {
    const e = setup();
    const { jar } = await signIn(e);
    const headers = (origin?: string) => ({ cookie: cookieHeader(jar), ...(origin ? { origin } : {}) });
    expect((await e.app.request('/v1/auth/logout', { method: 'POST', headers: headers() })).status).toBe(403);
    expect((await e.app.request('/v1/auth/logout', { method: 'POST', headers: headers('https://evil.example') })).status).toBe(403);
    expect((await e.app.request('/v1/auth/logout', { method: 'POST', headers: headers(`${ORIGIN}.evil.example`) })).status).toBe(403);
    expect((await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } })).status).toBe(200); // refused calls changed nothing
    const ok = await e.app.request('/v1/auth/logout', { method: 'POST', headers: headers(ORIGIN) });
    expect(ok.status).toBe(200);
    expect((await e.app.request('/v1/me', { headers: { cookie: cookieHeader(jar) } })).status).toBe(401); // the stolen cookie is dead too
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions').n).toBe(0);
  });

  it('logout keeps the cookie when the database is down, so the user can retry', async () => {
    const e = setup();
    const { jar } = await signIn(e);
    e.users.run = async () => { throw new StoreUnavailableError('down'); };
    const res = await e.app.request('/v1/auth/logout', { method: 'POST', headers: { cookie: cookieHeader(jar), origin: ORIGIN } });
    expect(res.status).toBe(503);
    expect(res.headers.getSetCookie().filter((c) => c.startsWith(SID))).toEqual([]);
  });

  it('does not accept the session cookie on a different origin site: GET sign-in is the only state-free write path', async () => {
    const e = setup();
    const res = await e.app.request('/v1/auth/reauth', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(403);
  });
});

describe('every response is private', () => {
  it('sends no-store headers on success, redirects and errors', async () => {
    const e = setup();
    const b = await begin(e);
    const cb = await callback(e, b);
    const responses = [b.res, cb, await e.app.request('/v1/me'), await e.app.request('/v1/auth/logout', { method: 'POST' }), await e.app.request('/v1/auth/callback')];
    for (const r of responses) {
      expect(r.headers.get('cache-control')).toBe('private, no-store');
      expect(r.headers.get('netlify-cdn-cache-control')).toBe('no-store');
      expect(r.headers.get('vary')).toMatch(/Cookie/);
    }
  });
});

describe('abuse limits and the proxy key', () => {
  it('rate limits sign-in endpoints with Retry-After', async () => {
    const e = setup({ limit: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await e.app.request('/v1/auth/google')).status);
    expect(statuses).toEqual([302, 302, 302, 429, 429]);
    expect((await e.app.request('/v1/auth/google')).headers.get('retry-after')).toBeTruthy();
  });

  it('keeps ordinary page views (/v1/me) out of the strict sign-in limit', async () => {
    const e = setup({ strict: 2 });
    expect((await Promise.all(Array.from({ length: 30 }, () => e.app.request('/v1/me')))).map((r) => r.status)).toEqual(Array(30).fill(200));
    expect((await Promise.all(Array.from({ length: 4 }, () => e.app.request('/v1/auth/google')))).map((r) => r.status).sort()).toEqual([302, 302, 429, 429]);
  });

  it('requires the proxy key when one is configured, and only then trusts the forwarded address', async () => {
    const d = mkdtempSync(join(tmpdir(), 'iw-key-'));
    const users = sqliteDb(join(d, 'u.db')); users.raw.exec(sql('users/0001_users.sql'));
    const keys: string[] = [];
    const app = createAuthApp({
      users, content: users, keys: { current: 1, keys: { 1: LEDGER_KEY } }, cfg: authConfigFromEnv(ENV), apiKey: 'proxy-key',
      rateLimiter: { check: async (k) => { keys.push(k); return { allowed: true, retryAfter: 1 }; } }, clientIp: () => '10.0.0.1', google: { fetch: fakeGoogle().fetch, now: () => clock },
    });
    expect((await app.request('/v1/me')).status).toBe(401);
    expect((await app.request('/v1/me', { headers: { 'x-api-key': 'wrong' } })).status).toBe(401);
    expect((await app.request('/v1/me', { headers: { 'x-api-key': 'proxy-key', 'x-client-ip': '198.51.100.4' } })).status).toBe(200);
    expect(keys).toEqual(['me:198.51.100.4']);
  });
});

describe('deleted accounts and fail-closed sign-in', () => {
  it('a deleted account signs in as a fresh, empty account', async () => {
    const e = setup();
    const first = await signIn(e);
    const id = row(e.users, 'SELECT id FROM users').id;
    await deleteAccount({ users: e.users, content: e.content, keys: { current: 1, keys: { 1: LEDGER_KEY } }, now: () => clock }, id);
    expect((await e.app.request('/v1/me', { headers: { cookie: cookieHeader(first.jar) } })).status).toBe(401);
    clock += 1000;
    const again = await signIn(e);
    expect(again.res.status).toBe(302);
    expect(row(e.users, 'SELECT id FROM users').id).not.toBe(id);
  });

  it('a user whose deletion is in progress cannot sign in', async () => {
    const e = setup();
    await signIn(e);
    e.users.raw.exec('UPDATE users SET deleting_at = 1');
    const b = await begin(e);
    const res = await callback(e, b);
    expect(err(res)).toBe('deleting');
    expect(cookiesOf(res)[SID]).toBeUndefined();
  });

  it('signs nobody in when the ledger cannot be read', async () => {
    const e = setup();
    e.content.run = async () => { throw new StoreUnavailableError('down'); };
    const b = await begin(e);
    const res = await callback(e, b);
    expect(err(res)).toBe('unavailable');
    expect(row(e.users, 'SELECT COUNT(*) n FROM users').n).toBe(0);
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions').n).toBe(0);
  });

  it('answers 503 when the database is down at the start of sign-in', async () => {
    const e = setup();
    e.users.batch = async () => { throw new StoreUnavailableError('down'); };
    expect((await e.app.request('/v1/auth/google')).status).toBe(503);
  });
});

describe('recent authentication (reauth)', () => {
  const startReauth = async (e: Env, jar: Record<string, string>) => {
    const res = await e.app.request('/v1/auth/reauth', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: cookieHeader(jar) }, body: JSON.stringify({ next: '/dashboard' }) });
    if (res.status !== 200) return { res };
    const location = new URL(((await res.json()) as { redirect: string }).redirect);
    e.google.challenge = location.searchParams.get('code_challenge')!;
    return { res, location, nonce: location.searchParams.get('nonce')!, state: location.searchParams.get('state')!, oauth: cookiesOf(res)[OAUTH] };
  };
  const finish = async (e: Env, r: Awaited<ReturnType<typeof startReauth>>, jar: Record<string, string>, extra: Record<string, unknown>) => {
    e.google.idToken = await mint(claims(r.nonce!, extra));
    return e.app.request(`/v1/auth/callback?code=x&state=${r.state}`, { headers: { cookie: cookieHeader({ ...jar, [OAUTH]: r.oauth! }) } });
  };
  const authTime = (agoMinutes: number) => Math.floor((clock - agoMinutes * 60_000) / 1000);
  const reauthAt = (e: Env) => row(e.users, 'SELECT reauth_at r FROM sessions').r;

  it('requests auth_time from Google and a fresh login', async () => {
    const e = setup();
    const { jar } = await signIn(e);
    const r = await startReauth(e, jar);
    const q = r.location!.searchParams;
    expect(q.get('prompt')).toBe('login');
    expect(q.get('max_age')).toBe('600');
    expect(JSON.parse(q.get('claims')!)).toEqual({ id_token: { auth_time: { essential: true } } });
    expect(q.get('login_hint')).toBe('ada@example.com');
  });

  it('marks the session as recently authenticated only for a fresh auth_time on the same account', async () => {
    const e = setup();
    const { jar } = await signIn(e);
    expect(hasFreshReauth({ reauthAt: reauthAt(e) }, e.cfg, clock)).toBe(false);
    const r = await startReauth(e, jar);
    const res = await finish(e, r, jar, { auth_time: authTime(2) });
    expect(res.headers.get('location')).toBe(`${ORIGIN}/dashboard`);
    expect(e.google.pkceOk).toBe(true);
    expect(hasFreshReauth({ reauthAt: reauthAt(e) }, e.cfg, clock)).toBe(true);
    expect(hasFreshReauth({ reauthAt: reauthAt(e) }, e.cfg, clock + 11 * 60_000)).toBe(false); // and it lapses
  });

  it('does not count a stale, missing, future or other-account auth_time, and changes nothing', async () => {
    const cases: [string, Record<string, unknown>][] = [
      ['stale', { auth_time: authTime(11) }], ['missing', {}], ['future', { auth_time: authTime(-10) }], ['other account', { auth_time: authTime(1), sub: 'someone-else' }],
    ];
    for (const [name, extra] of cases) {
      const e = setup();
      const { jar } = await signIn(e);
      const res = await finish(e, await startReauth(e, jar), jar, extra);
      expect(err(res), name).toBe('invalid');
      expect(reauthAt(e), name).toBeNull();
    }
  });

  it('an attempt belongs to one session: it cannot be completed from another session or without one', async () => {
    const e = setup();
    const a = await signIn(e);
    const r = await startReauth(e, a.jar);
    const b = await signIn(e);
    expect(err(await finish(e, r, b.jar, { auth_time: authTime(1) }))).toBe('invalid');
    expect(err(await finish(e, await startReauth(e, a.jar), {}, { auth_time: authTime(1) }))).toBe('invalid');
    expect(row(e.users, 'SELECT COUNT(*) n FROM sessions WHERE reauth_at IS NOT NULL').n).toBe(0);
  });

  it('a plain sign-in with a fresh auth_time does not count: only a reauth attempt can', async () => {
    const e = setup();
    const { jar } = await signIn(e, { auth_time: authTime(0) });
    expect(reauthAt(e)).toBeNull();
    expect(hasFreshReauth({ reauthAt: null }, e.cfg, clock)).toBe(false);
    void jar;
  });

  it('needs a session, our origin and JSON', async () => {
    const e = setup();
    const post = (headers: Record<string, string>) => e.app.request('/v1/auth/reauth', { method: 'POST', headers, body: '{}' });
    expect((await post({ origin: ORIGIN, 'content-type': 'application/json' })).status).toBe(401);
    expect((await post({ 'content-type': 'application/json' })).status).toBe(403);
    expect((await post({ origin: ORIGIN, 'content-type': 'text/plain' })).status).toBe(415);
  });
});

describe('logs', () => {
  it('never contain tokens, subjects, emails, names, state or secrets, even on failures', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((l) => void lines.push(String(l)));
    const e = setup();
    const { token } = await signIn(e);
    const b = await begin(e);
    await callback(e, b, { token: await mint(claims(b.nonce), { badSignature: true }) });
    await callback(e, b, { cookie: 'x' });
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) for (const secret of [token, 'sub-1001', 'ada@example.com', 'Ada', b.state, b.nonce, SECRET, LEDGER_KEY, CLIENT_ID]) expect(l).not.toContain(secret);
  });
});

describe('sign-in funnel and registration counts', () => {
  const collect = () => {
    const points: TrafficPoint[] = [];
    return { points, sink: { write: (p: TrafficPoint) => void points.push(p) } as TrafficSink, steps: () => points.map((p) => `${p.blobs[0]}:${p.blobs[1]}`) };
  };

  it('counts start, complete and new for a first sign-in, and registers the account once, active that day', async () => {
    const t = collect();
    const e = setup({ traffic: t.sink });
    await signIn(e);
    expect(t.steps()).toEqual(['auth:start', 'auth:complete', 'auth:new']);
    expect(e.users.raw.prepare('SELECT day, registrations FROM activity_daily').all()).toEqual([{ day: Math.floor(clock / DAY), registrations: 1 }]);
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM user_activity').get()).toEqual({ n: 1 });
  });

  it('counts a returning sign-in as complete but not new, and does not register again', async () => {
    const t = collect();
    const e = setup({ traffic: t.sink });
    await signIn(e);
    t.points.length = 0;
    clock += 3 * DAY;
    await signIn(e);
    expect(t.steps()).toEqual(['auth:start', 'auth:complete']);
    expect(e.users.raw.prepare('SELECT SUM(registrations) AS n FROM activity_daily').get()).toEqual({ n: 1 });
    expect(e.users.raw.prepare('SELECT COUNT(*) AS n FROM user_activity').get()).toEqual({ n: 2 });   // active on two different days
  });

  it('counts cancelling at Google and failures separately, and a replayed callback neither completes nor registers twice', async () => {
    const t = collect();
    const e = setup({ traffic: t.sink });
    const cancelled = await begin(e);
    await callback(e, cancelled, { query: `error=access_denied&state=${cancelled.state}` });
    const bad = await begin(e);
    await callback(e, bad, { token: await mint(claims(bad.nonce), { badSignature: true }) });
    const ok = await begin(e);
    await callback(e, ok);
    await callback(e, ok);                                    // replay
    expect(t.steps()).toEqual(['auth:start', 'auth:cancelled', 'auth:start', 'auth:failed', 'auth:start', 'auth:complete', 'auth:new', 'auth:failed']);
    expect(e.users.raw.prepare('SELECT SUM(registrations) AS n FROM activity_daily').get()).toEqual({ n: 1 });
  });

  it('carries no identity, and a failing sink or missing counting table never affects a sign-in', async () => {
    const t = collect();
    const e = setup({ traffic: t.sink });
    await signIn(e);
    const text = JSON.stringify(t.points);
    for (const secret of ['sub-1001', 'ada@example.com', 'Ada', '203.0.113.9']) expect(text).not.toContain(secret);

    const broken = setup({ traffic: { write: () => { throw new Error('analytics down'); } } });
    broken.users.raw.exec('DROP TABLE activity_daily; DROP TABLE user_activity;');
    const { res, token } = await signIn(broken);
    expect(res.status).toBe(302);
    expect(token).toBeTruthy();
    expect(row(broken.users, 'SELECT COUNT(*) n FROM users').n).toBe(1);
  });
});
