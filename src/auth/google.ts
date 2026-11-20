import type { AuthConfig } from './config';
import { fromBase64Url, pkceChallenge } from './crypto';

export type AuthErrorCode = 'invalid' | 'unavailable';
export class AuthError extends Error {
  constructor(public code: AuthErrorCode, public reason: string) { super(reason); }
}

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const CLOCK_SKEW_S = 60;

export interface AuthorizeParams { state: string; nonce: string; verifier: string; intent: 'login' | 'reauth'; loginHint?: string }

export async function authorizationUrl(cfg: AuthConfig, p: AuthorizeParams): Promise<string> {
  const url = new URL(AUTH_URL);
  const q = url.searchParams;
  q.set('client_id', cfg.clientId);
  q.set('redirect_uri', cfg.redirectUri);
  q.set('response_type', 'code');
  q.set('scope', 'openid email profile');
  q.set('state', p.state);
  q.set('nonce', p.nonce);
  q.set('code_challenge', await pkceChallenge(p.verifier));
  q.set('code_challenge_method', 'S256');
  if (p.intent === 'login') {
    q.set('prompt', 'select_account');
  } else {
    // Ask Google for its own record of when the user last signed in. Whether Google honours this for our client is
    // unverified (docs/PRODUCTION-VERIFICATION.md): the callback refuses to treat anything without a fresh auth_time as recent.
    q.set('prompt', 'login');
    q.set('max_age', String(cfg.reauthMaxAgeMinutes * 60));
    q.set('claims', JSON.stringify({ id_token: { auth_time: { essential: true } } }));
    if (p.loginHint) q.set('login_hint', p.loginHint);
  }
  return url.toString();
}

export interface GoogleDeps { fetch: typeof fetch; now: () => number }

export async function exchangeCode(cfg: AuthConfig, deps: GoogleDeps, code: string, verifier: string): Promise<string> {
  let res: Response;
  try {
    res = await deps.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, grant_type: 'authorization_code', code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new AuthError('unavailable', 'token endpoint unreachable');
  }
  if (res.status >= 500) throw new AuthError('unavailable', `token endpoint ${res.status}`);
  if (!res.ok) throw new AuthError('invalid', `token endpoint ${res.status}`);
  const body = await res.json().catch(() => null) as { id_token?: unknown } | null;
  if (typeof body?.id_token !== 'string') throw new AuthError('invalid', 'no id_token');
  return body.id_token;
}

// Google's signing keys, cached. An unknown key id triggers at most one refetch a minute (key rotation) so a flood of
// forged kids cannot make us hammer Google.
export function createJwks(deps: GoogleDeps) {
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = -Infinity;
  const refresh = async () => {
    let res: Response;
    try { res = await deps.fetch(JWKS_URL, { signal: AbortSignal.timeout(5000) }); } catch { throw new AuthError('unavailable', 'jwks unreachable'); }
    if (!res.ok) throw new AuthError('unavailable', `jwks ${res.status}`);
    const body = await res.json() as { keys?: (JsonWebKey & { kid?: string })[] };
    const next = new Map<string, CryptoKey>();
    for (const jwk of body.keys ?? []) {
      if (!jwk.kid || jwk.kty !== 'RSA') continue;
      next.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    keys = next;
    fetchedAt = deps.now();
  };
  return {
    async get(kid: string): Promise<CryptoKey> {
      const known = keys.get(kid);
      if (known && deps.now() - fetchedAt < 3_600_000) return known;
      if (deps.now() - fetchedAt >= 60_000) await refresh();
      const key = keys.get(kid);
      if (!key) throw new AuthError('invalid', 'unknown signing key');
      return key;
    },
  };
}

export interface Identity { sub: string; name: string | null; email: string | null; authTime: number | null }

export async function verifyIdToken(
  token: string, cfg: AuthConfig, nonce: string, deps: GoogleDeps, jwks: ReturnType<typeof createJwks>,
): Promise<Identity> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('invalid', 'not a JWT');
  const decode = (part: string) => { try { return JSON.parse(new TextDecoder().decode(fromBase64Url(part))); } catch { throw new AuthError('invalid', 'malformed JWT'); } };
  const header = decode(parts[0]);
  // Pin the algorithm: never trust the token to choose how it is verified ("none", HS256 with the public key, ...).
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new AuthError('invalid', 'unsupported algorithm');
  const key = await jwks.get(header.kid);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64Url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new AuthError('invalid', 'bad signature');

  const c = decode(parts[1]);
  const nowS = Math.floor(deps.now() / 1000);
  if (!ISSUERS.includes(c.iss)) throw new AuthError('invalid', 'wrong issuer');
  const aud: unknown = c.aud;
  if (!(aud === cfg.clientId || (Array.isArray(aud) && aud.includes(cfg.clientId) && c.azp === cfg.clientId))) throw new AuthError('invalid', 'wrong audience');
  if (typeof c.exp !== 'number' || c.exp + CLOCK_SKEW_S < nowS) throw new AuthError('invalid', 'token expired');
  if (typeof c.iat !== 'number' || c.iat - CLOCK_SKEW_S > nowS) throw new AuthError('invalid', 'token issued in the future');
  if (typeof c.nonce !== 'string' || c.nonce !== nonce) throw new AuthError('invalid', 'nonce mismatch');
  if (typeof c.sub !== 'string' || c.sub.length < 1 || c.sub.length > 255) throw new AuthError('invalid', 'bad subject');
  const verified = c.email_verified === true || c.email_verified === 'true';
  return {
    sub: c.sub,
    name: typeof c.name === 'string' ? c.name.slice(0, 100) : null,
    email: verified && typeof c.email === 'string' ? c.email.slice(0, 254) : null,
    authTime: typeof c.auth_time === 'number' ? c.auth_time : null,
  };
}
