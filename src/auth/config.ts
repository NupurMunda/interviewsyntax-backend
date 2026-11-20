export class AuthConfigError extends Error {}

export interface AuthConfig {
  clientId: string;
  clientSecret: string;
  publicOrigin: string;
  redirectUri: string;
  sessionIdleDays: number;
  sessionAbsoluteDays: number;
  reauthMaxAgeMinutes: number;
  // Self-service account deletion. Off until a real Google test shows auth_time is returned (docs/PRODUCTION-VERIFICATION.md).
  selfServiceDelete: boolean;
  // Daily D1 rows the dashboard may read: per person, and for the whole service (src/user/budget.ts).
  // null when the setting is malformed: the dashboard then answers 503 and everything else keeps working (see budgetNumber).
  dashboardUserDailyRows: number | null;
  dashboardGlobalDailyRows: number | null;
  secureCookies: boolean;
  cookies: { session: string; oauth: string };
}

const number = (env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new AuthConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return value;
};

// Anything missing or malformed refuses to enable auth: the public site keeps working, sign-in answers 503.
// The dashboard's daily budget settings are the one place a typo should not take sign-in down with it: the dashboard is a
// read-only extra, and refusing it (fail closed) is safe, while every other setting here is needed for sign-in itself.
const budgetNumber = (env: Record<string, string | undefined>, name: string, fallback: number): number | null => {
  try { return number(env, name, fallback, 1_000, 1_000_000_000); } catch { return null; }
};

export function authConfigFromEnv(env: Record<string, string | undefined>): AuthConfig {
  for (const name of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'PUBLIC_ORIGIN']) {
    if (!env[name]) throw new AuthConfigError(`${name} is not set`);
  }
  let origin: URL;
  try { origin = new URL(env.PUBLIC_ORIGIN!); } catch { throw new AuthConfigError('PUBLIC_ORIGIN is not a URL'); }
  const local = origin.hostname === 'localhost' || origin.hostname === '127.0.0.1';
  if (origin.origin !== env.PUBLIC_ORIGIN || (origin.protocol !== 'https:' && !(local && origin.protocol === 'http:'))) {
    throw new AuthConfigError('PUBLIC_ORIGIN must be an exact https origin (http only for localhost), with no path or trailing slash');
  }
  const sessionIdleDays = number(env, 'SESSION_IDLE_DAYS', 14, 1, 365);
  const sessionAbsoluteDays = number(env, 'SESSION_ABSOLUTE_DAYS', 90, 1, 365);
  if (sessionIdleDays > sessionAbsoluteDays) throw new AuthConfigError('SESSION_IDLE_DAYS cannot exceed SESSION_ABSOLUTE_DAYS');
  const secureCookies = origin.protocol === 'https:';
  return {
    clientId: env.GOOGLE_CLIENT_ID!,
    clientSecret: env.GOOGLE_CLIENT_SECRET!,
    publicOrigin: origin.origin,
    redirectUri: `${origin.origin}/auth/callback`,
    sessionIdleDays,
    sessionAbsoluteDays,
    reauthMaxAgeMinutes: number(env, 'REAUTH_MAX_AGE_MINUTES', 10, 1, 60),
    selfServiceDelete: env.SELF_SERVICE_DELETE === 'true',
    dashboardUserDailyRows: budgetNumber(env, 'DASHBOARD_USER_DAILY_ROWS', 500_000),
    dashboardGlobalDailyRows: budgetNumber(env, 'DASHBOARD_GLOBAL_DAILY_ROWS', 1_500_000),
    secureCookies,
    // The __Host- prefix forces Secure, Path=/ and no Domain. Plain http localhost cannot use it.
    cookies: secureCookies ? { session: '__Host-sid', oauth: '__Host-oauth' } : { session: 'sid', oauth: 'oauth' },
  };
}
