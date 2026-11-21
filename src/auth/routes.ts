import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Db } from '../db';
import { admitUser, logEvent, type Ctx } from '../deletion';
import type { LedgerKeys } from '../ledger';
import type { RateLimiter } from '../rate-limit';
import { authPoint, type AuthStep, type TrafficSink } from '../traffic';
import { createUser } from '../user/activity';
import { StoreUnavailableError } from '../store/types';
import type { AuthConfig } from './config';
import { randomToken, sameSecret, sha256Hex } from './crypto';
import { AuthError, authorizationUrl, createJwks, exchangeCode, verifyIdToken, type GoogleDeps } from './google';
import { createSession, lookupSession, revokeSession, type Session } from './session';
import { registerUserRoutes } from '../user/routes';

export interface AuthDeps {
  users: Db;
  content: Db;
  keys: LedgerKeys;
  cfg: AuthConfig;
  // Ordinary limit, used by /v1/me (called on page views). The sign-in endpoints use strictLimiter when there is one.
  rateLimiter: RateLimiter;
  strictLimiter?: RateLimiter;
  // Optional dedicated limits (each its own binding in wrangler.toml); every one falls back as described at its use.
  limiters?: {
    reads?: RateLimiter;      // per address, for every /v1/me* request: a flood guard sized for people sharing one address
    list?: RateLimiter;       // per person, GET /v1/me/progress
    dashboard?: RateLimiter;  // per person, GET /v1/me/dashboard
  };
  apiKey?: string;
  clientIp(c: Context): string;
  // Anonymous sign-in funnel counts (start, complete, new, cancelled, failed); optional, and a failure here never affects a sign-in.
  traffic?: TrafficSink;
  google: GoogleDeps;
  now?: () => number;
}

interface Attempt {
  nonce: string;
  code_verifier: string;
  next_path: string;
  intent: 'login' | 'reauth';
  session_hash: string | null;
  expires_at: number;
}

const ATTEMPT_TTL_MS = 10 * 60_000;
// The only error codes the browser ever sees; the detailed reason goes to the log as a code, never to the user.
const ERRORS = new Set(['denied', 'expired', 'invalid', 'unavailable', 'deleting']);

// A same-site relative path only. Anything that could leave the site (//host, \host, a scheme) becomes "/".
export function safeNext(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return '/';
  try {
    const url = new URL(raw, 'https://placeholder.invalid');
    if (url.origin !== 'https://placeholder.invalid' || url.pathname.startsWith('/auth/') || url.pathname.startsWith('/me')) return '/';
    const path = url.pathname + url.search;
    return path.startsWith('//') ? '/' : path; // "/..//host" normalises to "//host"
  } catch {
    return '/';
  }
}

export function createAuthApp(deps: AuthDeps) {
  const { cfg, users } = deps;
  const now = deps.now ?? Date.now;
  const jwks = createJwks(deps.google);
  const ctx = (): Ctx => ({ users, content: deps.content, keys: deps.keys, now });
  const app = new Hono();

  // Every response here is private: never shared-cacheable, never stored by the CDN.
  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'private, no-store');
    c.header('Netlify-CDN-Cache-Control', 'no-store');
    c.header('Vary', 'Cookie');
    c.header('X-Content-Type-Options', 'nosniff');
  });

  // Only the Netlify proxy (which holds the key) may call these, and it vouches for the visitor's address.
  app.use('*', async (c, next) => {
    if (deps.apiKey && !(await sameSecret(c.req.header('x-api-key') ?? '', deps.apiKey))) {
      return c.json({ error: { code: 'unauthorized', message: 'missing or invalid x-api-key' } }, 401);
    }
    const ip = deps.apiKey ? (c.req.header('x-client-ip') ?? deps.clientIp(c)) : deps.clientIp(c);
    const strict = c.req.path !== '/v1/me' && !c.req.path.startsWith('/v1/me/');
    const limiter = strict ? deps.strictLimiter ?? deps.rateLimiter : deps.limiters?.reads ?? deps.rateLimiter;
    const { allowed, retryAfter } = await limiter.check(`${strict ? 'auth' : 'me'}:${ip}`);
    if (!allowed) {
      c.header('Retry-After', String(retryAfter));
      return c.json({ error: { code: 'rate_limited', message: 'too many requests' } }, 429);
    }
    return next();
  });

  // State-changing calls must come from our own page. SameSite=Lax cookies already stop cross-site POSTs; this is the second lock.
  const sameOrigin = (c: Context) => c.req.header('origin') === cfg.publicOrigin;
  const cookieOptions = (maxAgeS: number) => ({ httpOnly: true, secure: cfg.secureCookies, sameSite: 'Lax' as const, path: '/', maxAge: maxAgeS });
  const clear = (c: Context, name: string) => deleteCookie(c, name, { path: '/', secure: cfg.secureCookies });
  const unavailable = (c: Context) => c.json({ error: { code: 'unavailable', message: 'sign-in is temporarily unavailable' } }, 503);
  const forbidden = (c: Context) => c.json({ error: { code: 'forbidden', message: 'cross-origin request refused' } }, 403);
  const funnel = (step: AuthStep) => { try { deps.traffic?.write(authPoint(step)); } catch { /* never affects a sign-in */ } };
  const fail = (c: Context, code: string, reason: string) => {
    logEvent('auth_failed', { reason });
    funnel(reason === 'google_error' && code === 'denied' ? 'cancelled' : 'failed');
    clear(c, cfg.cookies.oauth);
    return c.redirect(`${cfg.publicOrigin}/?auth_error=${ERRORS.has(code) ? code : 'invalid'}`, 302);
  };

  async function currentSession(c: Context): Promise<{ session: Session | null; token: string | null }> {
    const token = getCookie(c, cfg.cookies.session) ?? null;
    return { session: token ? await lookupSession(users, cfg, now(), token) : null, token };
  }

  async function startAttempt(c: Context, intent: 'login' | 'reauth', next: string, session?: Session): Promise<string> {
    const [state, nonce, verifier] = [randomToken(), randomToken(), randomToken()];
    const t = now();
    await users.batch([
      { sql: 'INSERT INTO oauth_attempts (state_hash, nonce, code_verifier, next_path, intent, session_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        params: [await sha256Hex(state), nonce, verifier, next, intent, session?.idHash ?? null, t, t + ATTEMPT_TTL_MS] },
      { sql: 'DELETE FROM oauth_attempts WHERE state_hash IN (SELECT state_hash FROM oauth_attempts WHERE expires_at <= ? LIMIT 50)', params: [t] },
    ]);
    // The cookie ties the attempt to this browser, so a state value planted by someone else cannot complete a sign-in here.
    setCookie(c, cfg.cookies.oauth, state, cookieOptions(ATTEMPT_TTL_MS / 1000));
    return authorizationUrl(cfg, { state, nonce, verifier, intent, loginHint: session?.email ?? undefined });
  }

  app.get('/v1/auth/google', async (c) => {
    try {
      const target = await startAttempt(c, 'login', safeNext(c.req.query('next')));
      funnel('start');
      return c.redirect(target, 302);
    } catch {
      logEvent('auth_failed', { reason: 'start_unavailable' });
      return unavailable(c);
    }
  });

  app.post('/v1/auth/reauth', async (c) => {
    if (!sameOrigin(c)) return forbidden(c);
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return c.json({ error: { code: 'unsupported_media_type', message: 'send JSON' } }, 415);
    }
    try {
      const { session } = await currentSession(c);
      if (!session) return c.json({ error: { code: 'unauthenticated', message: 'sign in first' } }, 401);
      const body = await c.req.json().catch(() => ({})) as { next?: unknown };
      return c.json({ redirect: await startAttempt(c, 'reauth', safeNext(body.next), session) });
    } catch (e) {
      if (e instanceof StoreUnavailableError) return unavailable(c);
      throw e;
    }
  });

  app.get('/v1/auth/callback', async (c) => {
    const state = c.req.query('state');
    const bound = getCookie(c, cfg.cookies.oauth);
    clear(c, cfg.cookies.oauth); // single use, whatever happens next
    if (!state || !bound || !(await sameSecret(state, bound))) return fail(c, 'invalid', 'state_mismatch');
    try {
      // Consuming the attempt is one atomic statement, so a replayed callback finds nothing.
      const rows = await users.run(
        'DELETE FROM oauth_attempts WHERE state_hash = ? RETURNING nonce, code_verifier, next_path, intent, session_hash, expires_at',
        [await sha256Hex(state)]);
      const attempt = rows[0] as unknown as Attempt | undefined;
      if (!attempt || attempt.expires_at <= now()) return fail(c, 'expired', 'attempt_missing_or_expired');
      if (c.req.query('error')) return fail(c, c.req.query('error') === 'access_denied' ? 'denied' : 'invalid', 'google_error');
      const code = c.req.query('code');
      if (!code) return fail(c, 'invalid', 'no_code');

      const identity = await verifyIdToken(await exchangeCode(cfg, deps.google, code, attempt.code_verifier), cfg, attempt.nonce, deps.google, jwks);
      if (attempt.intent === 'reauth') return await completeReauth(c, attempt, identity);

      const admission = await admitUser(ctx(), identity.sub);
      if (admission.admit === 'blocked') return fail(c, 'deleting', `blocked_${admission.reason}`);
      let userId: number;
      if (admission.admit === 'existing') {
        userId = admission.userId;
      } else {
        await createUser(users, randomToken(16), identity.sub, now());
        const created = (await users.run('SELECT id FROM users WHERE google_sub = ? AND deleting_at IS NULL', [identity.sub]))[0];
        if (!created) return fail(c, 'deleting', 'blocked_after_create');
        userId = Number(created.id);
      }
      const token = await createSession(users, cfg, now(), userId, identity.name, identity.email);
      setCookie(c, cfg.cookies.session, token, cookieOptions(cfg.sessionAbsoluteDays * 86_400));
      logEvent('auth_ok', { intent: 'login', newUser: admission.admit === 'new' });
      funnel('complete');
      if (admission.admit === 'new') funnel('new');
      return c.redirect(`${cfg.publicOrigin}${attempt.next_path}`, 302);
    } catch (e) {
      if (e instanceof AuthError) return fail(c, e.code, e.reason.replace(/[^a-z0-9 _-]/gi, '').slice(0, 40).replace(/ /g, '_'));
      if (e instanceof StoreUnavailableError) return fail(c, 'unavailable', 'store_unavailable');
      return fail(c, 'unavailable', 'unexpected');
    }
  });

  // Recent authentication for sensitive actions. It only counts if Google itself says the user signed in recently
  // (auth_time) in an attempt tied to this very session and account. Selecting an account again proves nothing.
  async function completeReauth(c: Context, attempt: Attempt, identity: { sub: string; authTime: number | null }) {
    const { session } = await currentSession(c);
    if (!session || session.idHash !== attempt.session_hash) return fail(c, 'invalid', 'reauth_session_mismatch');
    if (session.googleSub !== identity.sub) return fail(c, 'invalid', 'reauth_wrong_account');
    if (identity.authTime === null) return fail(c, 'invalid', 'reauth_no_auth_time');
    const t = now();
    const ageMs = t - identity.authTime * 1000;
    if (ageMs > cfg.reauthMaxAgeMinutes * 60_000) return fail(c, 'invalid', 'reauth_stale');
    if (ageMs < -60_000) return fail(c, 'invalid', 'reauth_future');
    await users.run('UPDATE sessions SET reauth_at = ? WHERE id_hash = ?', [t, session.idHash]);
    logEvent('auth_ok', { intent: 'reauth', newUser: false });
    return c.redirect(`${cfg.publicOrigin}${attempt.next_path}`, 302);
  }

  app.post('/v1/auth/logout', async (c) => {
    if (!sameOrigin(c)) return forbidden(c);
    const token = getCookie(c, cfg.cookies.session);
    try {
      if (token) await revokeSession(users, token);
    } catch {
      return unavailable(c); // keep the cookie: the session still exists, so the user can try again
    }
    clear(c, cfg.cookies.session);
    return c.json({ ok: true });
  });

  app.get('/v1/me', async (c) => {
    try {
      const { session, token } = await currentSession(c);
      if (!token) return c.json({ signedIn: false });
      if (!session) {
        clear(c, cfg.cookies.session);
        return c.json({ signedIn: false }, 401);
      }
      return c.json({ signedIn: true, name: session.name, email: session.email, ref: session.publicRef, canDelete: cfg.selfServiceDelete });
    } catch (e) {
      if (e instanceof StoreUnavailableError) return unavailable(c); // the cookie stays: the session may be fine
      throw e;
    }
  });

  registerUserRoutes(app, {
    cfg, users, content: deps.content, rateLimiter: deps.rateLimiter, now, ctx, sameOrigin,
    // Without their own bindings: the list uses the ordinary limit; the dashboard uses the strict (sign-in) limit, the safer default.
    listLimiter: deps.limiters?.list ?? deps.rateLimiter,
    dashboardLimiter: deps.limiters?.dashboard ?? deps.strictLimiter ?? deps.rateLimiter,
    clearSession: (c) => clear(c, cfg.cookies.session),
    async authed(c) {
      const { session, token } = await currentSession(c);
      if (session) return session;
      if (token) clear(c, cfg.cookies.session);
      return c.json({ error: { code: 'unauthenticated', message: 'sign in first' } }, 401);
    },
  });

  return app;
}
