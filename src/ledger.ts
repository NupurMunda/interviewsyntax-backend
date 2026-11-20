import type { Db } from './db';

// Deletion ledger: HMAC-SHA256(google_sub) under a versioned secret key, so a database restore can be checked
// against deletions without the ledger holding anything that identifies a person. It lives in two databases
// (content = primary, users = replica) that restore independently. See docs/DELETION-RECOVERY.md.

export interface LedgerKeys { current: number; keys: Record<number, string> }

export class LedgerConfigError extends Error {}

// Keys come from Worker secrets LEDGER_KEY_V1, LEDGER_KEY_V2 ... and LEDGER_KEY_CURRENT=<n>. Missing or weak: refuse.
export function ledgerKeysFromEnv(env: Record<string, string | undefined>): LedgerKeys {
  const keys: Record<number, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const m = /^LEDGER_KEY_V(\d+)$/.exec(name);
    if (!m || !value) continue;
    if (value.length < 32) throw new LedgerConfigError(`${name} is too short`);
    keys[Number(m[1])] = value;
  }
  const current = Number(env.LEDGER_KEY_CURRENT);
  if (!Number.isInteger(current) || !keys[current]) throw new LedgerConfigError('LEDGER_KEY_CURRENT does not name a configured key');
  return { current, keys };
}

export async function hmacHex(key: string, sub: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(sub)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// One hash per configured key version: lookups use all of them, new entries use the current one only.
export async function hashesFor(keys: LedgerKeys, sub: string) {
  return Promise.all(Object.entries(keys.keys).map(async ([v, key]) => ({ version: Number(v), hmac: await hmacHex(key, sub) })));
}

export interface LedgerEntry { hmac: string; key_version: number; deleted_at: number; expires_at: number; status: 'pending' | 'complete' }

export const DAY_MS = 86_400_000;
// Time Travel keeps 30 days on the paid plan; exports are kept 35 days; plus two days of margin.
export const DEFAULT_RETENTION_DAYS = 37;

export const INSERT_ENTRY = `INSERT OR IGNORE INTO deletion_ledger (hmac, key_version, deleted_at, expires_at, status) VALUES (?, ?, ?, ?, ?)`;

// The newest unexpired entry for this account in one database, or null. Errors propagate: callers fail closed.
export async function findEntry(db: Db, keys: LedgerKeys, sub: string, now: number): Promise<LedgerEntry | null> {
  const hashes = (await hashesFor(keys, sub)).map((h) => h.hmac);
  const marks = hashes.map(() => '?').join(',');
  const rows = await db.run(
    `SELECT hmac, key_version, deleted_at, expires_at, status FROM deletion_ledger
     WHERE hmac IN (${marks}) AND expires_at > ? ORDER BY deleted_at DESC LIMIT 1`,
    [...hashes, now],
  );
  return (rows[0] as unknown as LedgerEntry) ?? null;
}

export const purgeExpired = (db: Db, now: number) => db.run('DELETE FROM deletion_ledger WHERE expires_at <= ? RETURNING hmac', [now]);
