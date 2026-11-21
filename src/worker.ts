import { createApp } from './app';
import { workersRateLimiter, type RateLimitBinding } from './rate-limit';
import { analyticsSink, type AnalyticsBinding } from './traffic';
import { d1Store, type D1Like } from './store/d1';
import { scheduled, type CronEnv } from './cron';
import { handleAuth, isAuthPath, type AuthEnv } from './auth';
import { d1Db, type D1Binding } from './db';
import { readOnlyBinding } from './read-only';

interface Env {
  DB: D1Like;
  RATE_LIMITER: RateLimitBinding;
  TRAFFIC?: AnalyticsBinding;
  ALLOWED_ORIGIN?: string;
  API_KEY?: string;
  ADMIN_PASSWORD?: string;
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  AUTH_ENABLED?: string;
  USERS_DB?: D1Binding;
  // "true" on the staging Worker, which shares the production content database: the content binding then cannot write (src/read-only.ts).
  CONTENT_READONLY?: string;
}

let app: ReturnType<typeof createApp> | undefined;
let guardedEnv: Env | undefined;
const withContentGuard = (env: Env): Env => (env.CONTENT_READONLY === 'true' ? (guardedEnv ??= { ...env, DB: readOnlyBinding(env.DB) }) : env);

export default {
  fetch(request: Request, rawEnv: Env, ctx: unknown) {
    const env = withContentGuard(rawEnv);
    // Sign-in routes exist only while the feature flag is on; everything else below is the unchanged public API.
    if (env.AUTH_ENABLED === 'true' && isAuthPath(new URL(request.url).pathname)) return handleAuth(request, env as unknown as AuthEnv, ctx);
    app ??= createApp(d1Store(env.DB), {
      allowedOrigin: env.ALLOWED_ORIGIN ?? 'http://localhost:5173',
      apiKey: env.API_KEY,
      rateLimiter: workersRateLimiter(env.RATE_LIMITER),
      traffic: env.TRAFFIC ? analyticsSink(env.TRAFFIC) : undefined,
      admin: env.ADMIN_PASSWORD
        ? {
            password: env.ADMIN_PASSWORD,
            analytics: env.CF_ANALYTICS_TOKEN && env.CF_ACCOUNT_ID ? { accountId: env.CF_ACCOUNT_ID, token: env.CF_ANALYTICS_TOKEN } : undefined,
            // The account report exists only once sign-in is on and its database is bound.
            users: env.AUTH_ENABLED === 'true' && env.USERS_DB ? d1Db(env.USERS_DB) : undefined,
          }
        : undefined,
      clientIp: (c) => c.req.header('cf-connecting-ip') ?? 'unknown',
    });
    return app.fetch(request, env, ctx as never);
  },
  async scheduled(_event: unknown, env: Env) {
    await scheduled(withContentGuard(env) as unknown as CronEnv);
  },
};
