// Read-only: D1 rows read and written per day (UTC) for the whole account, per database, from Cloudflare's GraphQL Analytics API.
// This is the number the Free plan's daily allowance (5M rows read, 100k rows written, shared by every database) is counted against.
//
//   node scripts/d1-usage.mjs [days=7]
//
// It uses the access token of the local `wrangler login` (read from wrangler's own config file; the token is never printed or stored)
// and only asks for usage figures. The figures lag real time by roughly 10 to 70 minutes. Nothing is changed.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const days = Number(process.argv[2] ?? 7);
const candidates = [join(process.env.APPDATA ?? '', 'xdg.config/.wrangler/config/default.toml'), join(homedir(), '.wrangler/config/default.toml'), join(homedir(), '.config/.wrangler/config/default.toml')];
const configText = candidates.map((f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } }).find(Boolean);
const token = /oauth_token\s*=\s*"([^"]+)"/.exec(configText ?? '')?.[1];
if (!token) { console.error('not logged in: run `npx wrangler login` (or `npx wrangler whoami` to refresh an expired login)'); process.exit(1); }

const call = async (path, init) => (await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' } })).json();
const accounts = await call('/accounts');
const account = accounts.result?.[0]?.id;
if (!account) { console.error('could not read the account (the login may have expired: run `npx wrangler whoami`)'); process.exit(1); }

const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const query = `query($a:String!,$s:Date!){viewer{accounts(filter:{accountTag:$a}){
  d1AnalyticsAdaptiveGroups(limit:500, orderBy:[date_ASC], filter:{date_geq:$s}){ sum{ rowsRead rowsWritten } dimensions{ date databaseId } }}}}`;
const r = await call('/graphql', { method: 'POST', body: JSON.stringify({ query, variables: { a: account, s: since } }) });
if (r.errors) { console.error('error:', JSON.stringify(r.errors).slice(0, 200)); process.exit(1); }
const groups = r.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
const byDay = new Map();
for (const g of groups) (byDay.get(g.dimensions.date) ?? byDay.set(g.dimensions.date, []).get(g.dimensions.date)).push(g);
console.log(`now (UTC) ${new Date().toISOString()}   Free plan per day: 5,000,000 rows read, 100,000 rows written (all databases together)`);
for (const [date, rows] of byDay) {
  const read = rows.reduce((a, g) => a + g.sum.rowsRead, 0);
  const written = rows.reduce((a, g) => a + g.sum.rowsWritten, 0);
  console.log(`${date}  read ${String(read).padStart(9)} (${((read / 5e6) * 100).toFixed(1)}%)  written ${String(written).padStart(7)} (${((written / 1e5) * 100).toFixed(1)}%)  | ${rows.map((g) => `${g.dimensions.databaseId.slice(0, 8)}: r${g.sum.rowsRead} w${g.sum.rowsWritten}`).join('; ')}`);
}
