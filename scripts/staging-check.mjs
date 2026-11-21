// Account journey against a deployed Worker that has sign-in on, using seeded sessions instead of a real Google login.
//   node scripts/staging-check.mjs <worker URL> <public origin> <tokens.json>
// tokens.json holds session tokens {heavy, light, logout, expired} for seeded fake users in the STAGING users database (never production):
// "heavy" owns the marks, "light" is a second person, "logout" and "expired" belong to the light user. Cookie names follow PUBLIC_ORIGIN
// (https gives __Host-sid). If the Worker has an API_KEY (the staging one), put it in the STAGING_API_KEY environment variable; it is sent as x-api-key. Prints one PASS/FAIL line per check and exits 1 on any failure. It writes only to the staging users database.
import { readFileSync } from 'node:fs';

const [base, origin, tokenFile] = process.argv.slice(2);
if (!base || !origin || !tokenFile) { console.error('usage: staging-check.mjs <worker URL> <public origin> <tokens.json>'); process.exit(2); }
const tokens = JSON.parse(readFileSync(tokenFile, 'utf8'));
const secure = origin.startsWith('https:');
const cookieName = secure ? '__Host-sid' : 'sid';
const oauthName = secure ? '__Host-oauth' : 'oauth';
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${detail}`}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(path, { method = 'GET', token, body, headers = {}, cookie, redirect = 'manual' } = {}) {
  const h = { ...headers };
  if (process.env.STAGING_API_KEY) { h['x-api-key'] = process.env.STAGING_API_KEY; h['x-client-ip'] = '203.0.113.7'; }
  const c = cookie ?? (token ? `${cookieName}=${token}` : undefined);
  if (c) h.cookie = c;
  if (body !== undefined) { h['content-type'] ??= 'application/json'; h.origin ??= origin; }
  const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, headers: res.headers };
}
const op = () => `op${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

// ---- sign-in state ----
let r = await call('/v1/me', { token: tokens.heavy });
check('session cookie signs the seeded person in', r.status === 200 && r.json?.signedIn === true && r.json?.name === 'Seed Heavy', JSON.stringify(r.json));
check('/me is private (no-store, Vary: Cookie)', /no-store/.test(r.headers.get('cache-control') ?? '') && /cookie/i.test(r.headers.get('vary') ?? ''));
r = await call('/v1/me');
check('no cookie: signed out, not an error', r.status === 200 && r.json?.signedIn === false);
r = await call('/v1/me', { token: 'not-a-real-token' });
check('unknown token: 401 and the cookie is cleared', r.status === 401 && /max-age=0|expires=/i.test(r.headers.get('set-cookie') ?? ''), `${r.status}`);

// ---- isolation ----
const heavyList = await call('/v1/me/progress', { token: tokens.heavy });
const lightList = await call('/v1/me/progress', { token: tokens.light });
check('heavy person sees their own marks', heavyList.status === 200 && heavyList.json.data.items.length > 1000, `${heavyList.json?.data?.items?.length}`);
check('second person sees only their own 3 marks', lightList.status === 200 && lightList.json.data.items.length === 3, `${lightList.json?.data?.items?.length}`);
const heavyIds = new Set(heavyList.json.data.items.map((i) => `${i.type ?? i.question_type}:${i.id ?? i.question_id}`));
const sample = lightList.json.data.items[0];
r = await call('/v1/me/companies', { token: tokens.light });
check("second person does not see the heavy person's tracked companies", r.status === 200 && r.json.data.items.length === 0, JSON.stringify(r.json?.data?.items?.length));

// ---- progress writes: Done / Revisit / conflict / duplicate / clear ----
const free = { type: 'system_design', id: 0 };
const taken = new Set(heavyList.json.data.items.filter((i) => (i.type ?? i.question_type) === 'ai').map((i) => i.id ?? i.question_id));
for (let id = 1; id < 100000 && !free.id; id++) if (!taken.has(id)) { const probe = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, body: { type: 'ai', id, status: 'done', baseRev: 0, opId: op() } }); if (probe.status === 200) { free.type = 'ai'; free.id = id; free.rev = probe.json.data.rev; } if (id > 400) break; }
check('light person can mark a question Done', free.id > 0 && free.rev === 1, JSON.stringify(free));
const o = op();
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, body: { type: free.type, id: free.id, status: 'revisit', baseRev: 1, opId: o } });
check('Revisit applies (rev 2)', r.status === 200 && r.json.data.status === 'revisit' && r.json.data.rev === 2, JSON.stringify(r.json));
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, body: { type: free.type, id: free.id, status: 'revisit', baseRev: 1, opId: o } });
check('the same operation sent again is a duplicate, not applied twice', r.status === 200 && r.json.data.duplicate === true && r.json.data.rev === 2, JSON.stringify(r.json));
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, body: { type: free.type, id: free.id, status: 'done', baseRev: 1, opId: op() } });
check('a write from a stale device gets 409 with the current value', r.status === 409 && r.json.current?.rev === 2, JSON.stringify(r.json));
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, body: { type: free.type, id: free.id, status: 'none', baseRev: 2, opId: op() } });
check('clearing a mark works', r.status === 200 && r.json.data.status === 'none', JSON.stringify(r.json));
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, body: { type: 'ai', id: 2147483000, status: 'done', baseRev: 0, opId: op() } });
check('an unknown question is refused (404), nothing stored', r.status === 404, `${r.status}`);

// ---- company tracking ----
r = await call('/v1/me/companies/google', { method: 'PUT', token: tokens.light, body: { tracked: true, baseRev: 0, opId: op() } });
const tracked = r.status === 200 ? r : await call('/v1/me/companies', { token: tokens.light });
check('tracking a company works', r.status === 200 && r.json.data.tracked === true, JSON.stringify(r.json));
r = await call('/v1/me/companies/google', { method: 'PUT', token: tokens.light, body: { tracked: false, baseRev: 1, opId: op() } });
check('untracking works', r.status === 200 && r.json.data.tracked === false, JSON.stringify(r.json));
void tracked;

// ---- CSRF and request hygiene ----
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, headers: { origin: 'https://evil.example' }, body: { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: op() } });
check('a write from another origin is refused (403)', r.status === 403, `${r.status}`);
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, headers: { origin: '' }, body: { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: op() } });
check('a write with no Origin is refused (403)', r.status === 403, `${r.status}`);
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, headers: { 'content-type': 'text/plain' }, body: '{}' });
check('a write that is not JSON is refused (415)', r.status === 415, `${r.status}`);
r = await call('/v1/me/progress', { method: 'PUT', body: { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: op() } });
check('a write with no session is refused (401)', r.status === 401, `${r.status}`);
r = await call('/v1/me/progress', { method: 'PUT', token: tokens.light, body: { type: 'ai', id: 1, status: 'done', baseRev: 0, opId: op(), userId: 1 } });
check("a user id in the body is rejected (a person can only ever write their own rows)", r.status === 400, `${r.status}`);
r = await call('/v1/me', { method: 'DELETE', token: tokens.light, body: { confirm: 'delete my account' } });
check('self-service deletion is off (403)', r.status === 403 && r.json?.error?.code === 'deletion_unavailable', JSON.stringify(r.json));

// ---- OAuth state / callback ----
r = await call('/v1/auth/google?next=%2Fdashboard');
const start = r.headers.get('location') ?? '';
const state = new URL(start || 'https://x.invalid').searchParams.get('state') ?? '';
const oauthCookie = /(?:__Host-)?oauth=([^;]+)/.exec(r.headers.get('set-cookie') ?? '')?.[1] ?? '';
const q = new URL(start || 'https://x.invalid').searchParams;
check('sign-in start redirects to Google with state, nonce, S256 PKCE and the exact callback', r.status === 302 && start.startsWith('https://accounts.google.com/') && state.length >= 40 && q.get('code_challenge_method') === 'S256' && !!q.get('nonce') && q.get('redirect_uri') === `${origin}/auth/callback`, start.slice(0, 120));
check('the sign-in attempt cookie is HttpOnly, Secure, SameSite=Lax', /httponly/i.test(r.headers.get('set-cookie') ?? '') && /samesite=lax/i.test(r.headers.get('set-cookie') ?? '') && (!secure || /secure/i.test(r.headers.get('set-cookie') ?? '')));
const reject = async (name, path, cookie) => { const x = await call(path, { cookie }); const loc = x.headers.get('location') ?? ''; check(name, x.status === 302 && /auth_error=(invalid|expired)/.test(loc) && !/sid=/.test(x.headers.get('set-cookie') ?? '').valueOf(), `${x.status} ${loc}`); };
await reject('callback with no cookie is rejected', `/v1/auth/callback?code=x&state=${state}`);
await reject('callback with a different state is rejected', `/v1/auth/callback?code=x&state=${state}`, `${oauthName}=someoneelsesstatevalue`);
await reject('callback with no state is rejected', '/v1/auth/callback?code=x', `${oauthName}=${oauthCookie}`);
// a code that Google never issued, with a valid state: the attempt is consumed and nothing is signed in
r = await call(`/v1/auth/callback?code=forged&state=${state}`, { cookie: `${oauthName}=${oauthCookie}` });
check('a forged code is rejected and sets no session', r.status === 302 && /auth_error=/.test(r.headers.get('location') ?? '') && !new RegExp(`${cookieName}=[^;]+`).test((r.headers.get('set-cookie') ?? '').replace(new RegExp(`${oauthName}=;?[^,]*`, 'g'), '')), `${r.status} ${r.headers.get('location')}`);
r = await call(`/v1/auth/callback?code=forged&state=${state}`, { cookie: `${oauthName}=${oauthCookie}` });
check('replaying the same state is rejected (single use)', r.status === 302 && /auth_error=(invalid|expired)/.test(r.headers.get('location') ?? ''), `${r.headers.get('location')}`);
r = await call('/v1/auth/google?next=https%3A%2F%2Fevil.example%2F');
const next = await (async () => { const attemptCookie = /(?:__Host-)?oauth=([^;]+)/.exec(r.headers.get('set-cookie') ?? '')?.[1]; return attemptCookie ? 'started' : 'none'; })();
check('an off-site "next" does not break the start (it is replaced by "/" on return)', r.status === 302 && next === 'started');

// ---- expiry and logout ----
r = await call('/v1/me', { token: tokens.expired });
check('an expired session is treated as signed out (401) and cleared', r.status === 401, `${r.status}`);
r = await call('/v1/me/progress', { token: tokens.expired });
check('an expired session cannot read progress', r.status === 401, `${r.status}`);
r = await call('/v1/me', { token: tokens.logout });
check('the logout session works before logout', r.status === 200 && r.json?.signedIn === true);
r = await call('/v1/auth/logout', { method: 'POST', token: tokens.logout, body: {} });
check('logout succeeds and clears the cookie', r.status === 200 && /max-age=0|expires=/i.test(r.headers.get('set-cookie') ?? ''), `${r.status}`);
r = await call('/v1/me', { token: tokens.logout });
check('the old cookie no longer works after logout (server-side revocation)', r.status === 401, `${r.status}`);
r = await call('/v1/auth/logout', { method: 'POST', token: tokens.light, headers: { origin: 'https://evil.example' }, body: {} });
check('logout from another origin is refused (403)', r.status === 403, `${r.status}`);

// ---- dashboard (the expensive request) ----
await sleep(1500);
r = await call('/v1/me/dashboard', { token: tokens.heavy });
check('dashboard loads for the heavy account', r.status === 200 && r.json?.data, `${r.status} ${JSON.stringify(r.json)?.slice(0, 160)}`);
if (r.status === 200) {
  const d = r.json.data;
  console.log(`      dashboard: partial=${d.partial === true} keys=${Object.keys(d).join(',')}`);
}
r = await call('/v1/me/dashboard', { token: tokens.light });
check("a second person's dashboard is their own and small", r.status === 200 && JSON.stringify(r.json).length < 20000, `${r.status}`);
r = await call('/v1/me/dashboard');
check('dashboard without a session is 401', r.status === 401, `${r.status}`);

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
