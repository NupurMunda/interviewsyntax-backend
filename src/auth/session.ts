import type { Db } from '../db';
import type { AuthConfig } from './config';
import { randomToken, sha256Hex } from './crypto';
import { recordActive } from '../user/activity';

const DAY_MS = 86_400_000;
// last_seen_at and the sliding expiry are only rewritten when older than this, so a signed-in page view costs reads, not writes.
export const TOUCH_AFTER_MS = 3_600_000;
const CLEANUP_BATCH = 50;
export const PURGE_BATCH = 500;
export const PURGE_MAX_BATCHES = 10;

export interface Session {
  idHash: string;
  userId: number;
  publicRef: string;
  googleSub: string;
  name: string | null;
  email: string | null;
  reauthAt: number | null;
}

// expires_at is the only expiry the lookup trusts: the earlier of "idle days after last use" and "absolute days after sign-in".
const expiryFor = (cfg: AuthConfig, createdAt: number, now: number) => Math.min(now + cfg.sessionIdleDays * DAY_MS, createdAt + cfg.sessionAbsoluteDays * DAY_MS);

export async function createSession(users: Db, cfg: AuthConfig, now: number, userId: number, name: string | null, email: string | null): Promise<string> {
  const token = randomToken();
  await users.batch([
    { sql: 'INSERT INTO sessions (id_hash, user_id, name, email, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      params: [await sha256Hex(token), userId, name, email, now, now, expiryFor(cfg, now, now)] },
    // Storage maintenance only, bounded. Correctness never depends on it: lookups check expires_at themselves.
    { sql: 'DELETE FROM sessions WHERE id_hash IN (SELECT id_hash FROM sessions WHERE expires_at <= ? LIMIT ?)', params: [now, CLEANUP_BATCH] },
    { sql: 'DELETE FROM oauth_attempts WHERE state_hash IN (SELECT state_hash FROM oauth_attempts WHERE expires_at <= ? LIMIT ?)', params: [now, CLEANUP_BATCH] },
  ]);
  // Signing in counts as activity. Separate from the batch above on purpose: analytics must never be able to fail a sign-in.
  await recordActive(users, userId, now).catch(() => undefined);
  return token;
}

// Scheduled storage maintenance: removes expired sessions and finished sign-in attempts in small indexed batches
// (idx_sessions_expires, idx_attempts_expires), at most PURGE_BATCH x PURGE_MAX_BATCHES rows per table per run; whatever is left
// goes on the next run. Safe to run concurrently (a row is deleted once; the loser deletes zero). Expired sessions never
// authenticate, with or without this (lookupSession checks expires_at itself), so this is storage hygiene only.
export async function purgeExpired(users: Db, now: number): Promise<{ sessions: number; attempts: number }> {
  const sweep = async (table: string, key: string) => {
    let total = 0;
    for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
      const gone = (await users.run(
        `DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE expires_at <= ? LIMIT ?) RETURNING 1 AS x`,
        [now, PURGE_BATCH])).length;
      total += gone;
      if (gone < PURGE_BATCH) break;
    }
    return total;
  };
  return { sessions: await sweep('sessions', 'id_hash'), attempts: await sweep('oauth_attempts', 'state_hash') };
}

// Returns null for anything that is not a currently valid session (unknown, expired, user being deleted). Database
// failures propagate so the caller can answer 503 and keep the cookie.
export async function lookupSession(users: Db, cfg: AuthConfig, now: number, token: string): Promise<Session | null> {
  const idHash = await sha256Hex(token);
  const rows = await users.run(
    `SELECT s.user_id, s.name, s.email, s.created_at, s.last_seen_at, s.reauth_at, u.public_ref, u.google_sub
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ? AND s.expires_at > ? AND s.created_at + ? > ? AND u.deleting_at IS NULL`,
    [idHash, now, cfg.sessionAbsoluteDays * DAY_MS, now],
  );
  const r = rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  const lastSeen = Number(r.last_seen_at);
  const newDay = Math.floor(now / DAY_MS) !== Math.floor(lastSeen / DAY_MS);
  if (now - lastSeen > TOUCH_AFTER_MS || newDay) {
    // A failed touch must not fail a request that was already authenticated.
    await users.run('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?', [now, expiryFor(cfg, Number(r.created_at), now), idHash]).catch(() => undefined);
  }
  // First signed-in request of a UTC day: one tiny insert (a no-op if today's row exists) records the person as active. Never fails the request.
  if (newDay) await recordActive(users, Number(r.user_id), now).catch(() => undefined);
  return {
    idHash,
    userId: Number(r.user_id),
    publicRef: String(r.public_ref),
    googleSub: String(r.google_sub),
    name: (r.name as string | null) ?? null,
    email: (r.email as string | null) ?? null,
    reauthAt: r.reauth_at === null ? null : Number(r.reauth_at),
  };
}

export const revokeSession = async (users: Db, token: string) =>
  users.run('DELETE FROM sessions WHERE id_hash = ?', [await sha256Hex(token)]);

// True only if the user completed a verified recent sign-in within the window. Used by account deletion (Phase 4).
export const hasFreshReauth = (session: Pick<Session, 'reauthAt'>, cfg: AuthConfig, now: number) =>
  session.reauthAt !== null && now - session.reauthAt <= cfg.reauthMaxAgeMinutes * 60_000 && session.reauthAt <= now + 60_000;
