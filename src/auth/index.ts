import type { Context } from 'hono';
import { d1Db, type D1Binding } from '../db';
import { logEvent } from '../deletion';
import { ledgerKeysFromEnv } from '../ledger';
import { workersRateLimiter, type RateLimitBinding } from '../rate-limit';
import { analyticsSink, type AnalyticsBinding } from '../traffic';
import { authConfigFromEnv } from './config';
import { createAuthApp } from './routes';

export interface AuthEnv {
  AUTH_ENABLED?: string;
  USERS_DB?: D1Binding;
  DB: unknown;
  RATE_LIMITER: RateLimitBinding;
  AUTH_LIMITER?: RateLimitBinding;
  ME_LIMITER?: RateLimitBinding;
  LIST_LIMITER?: RateLimitBinding;
  DASHBOARD_LIMITER?: RateLimitBinding;
  TRAFFIC?: AnalyticsBinding;
  API_KEY?: string;
  [secret: string]: unknown;
}

export const isAuthPath = (pathname: string) => pathname.startsWith('/v1/auth/') || pathname === '/v1/me' || pathname.startsWith('/v1/me/');

type Built = { app: ReturnType<typeof createAuthApp> } | { error: true };
let built: Built | undefined;

function build(env: AuthEnv): Built {
  try {
    if (!env.USERS_DB) throw new Error('USERS_DB is not bound');
    const strings = env as Record<string, string | undefined>;
    return {
      app: createAuthApp({
        users: d1Db(env.USERS_DB),
        content: d1Db(env.DB as D1Binding),
        keys: ledgerKeysFromEnv(strings),
        cfg: authConfigFromEnv(strings),
        rateLimiter: workersRateLimiter(env.RATE_LIMITER),
        // Sign-in is rate limited harder than reads when its own binding exists.
        strictLimiter: env.AUTH_LIMITER ? workersRateLimiter(env.AUTH_LIMITER) : undefined,
        limiters: {
          reads: env.ME_LIMITER ? workersRateLimiter(env.ME_LIMITER) : undefined,
          list: env.LIST_LIMITER ? workersRateLimiter(env.LIST_LIMITER) : undefined,
          dashboard: env.DASHBOARD_LIMITER ? workersRateLimiter(env.DASHBOARD_LIMITER) : undefined,
        },
        apiKey: env.API_KEY,
        traffic: env.TRAFFIC ? analyticsSink(env.TRAFFIC) : undefined,
        clientIp: (c: Context) => c.req.header('cf-connecting-ip') ?? 'unknown',
        google: { fetch: (...args) => fetch(...args), now: Date.now },
      }),
    };
  } catch {
    logEvent('auth_config_invalid'); // names nothing: the message could contain a secret's name or value
    return { error: true };
  }
}

// Only called for auth paths when AUTH_ENABLED is "true". A bad configuration answers 503 here and touches nothing
// else: the public API and site never depend on any of this.
export function handleAuth(request: Request, env: AuthEnv, ctx: unknown): Response | Promise<Response> {
  built ??= build(env);
  if ('error' in built) {
    return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'sign-in is not available' } }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
    });
  }
  return built.app.fetch(request, env, ctx as never);
}
