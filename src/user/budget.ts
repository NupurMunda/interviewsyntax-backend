import type { Db } from '../db';

// The dashboard is the one expensive request: a person who marked everything costs about 113,000 D1 rows read per view
// (docs/LOAD-TEST-RESULTS.md). D1's read allowance is shared by the whole account, public API included, and rate limits
// are per Cloudflare location and approximate, so they cannot be the only protection. This is a hard daily budget kept in
// the users database: per person, and one more for the whole service. It is charged what D1 reports the request read.
//
// How: before the expensive queries run, an estimate is RESERVED with one conditional write that fails when the day's cap
// would be exceeded (so concurrent requests cannot all pass a check at once); afterwards the reservation is corrected to the
// rows D1 actually reported. Where the database reports no row counts (the local SQLite adapter), the estimate stands.

export const DAY_MS = 86_400_000;
const SERVICE = 0;

// Cheap and a little pessimistic for typical accounts; popular questions can cost more, which the correction picks up.
export const estimateDashboardRows = (marked: number) => 300 + 30 * marked;

export class BudgetExceeded extends Error {
  constructor(readonly scope: 'user' | 'service', readonly retryAfterS: number) { super(`dashboard budget used up (${scope})`); }
}

const RESERVE = `INSERT INTO dashboard_budget (day, user_id, rows_read) SELECT ?, ?, ? WHERE ? <= ?
  ON CONFLICT (day, user_id) DO UPDATE SET rows_read = rows_read + excluded.rows_read WHERE rows_read + excluded.rows_read <= ?
  RETURNING rows_read`;

export const dayOf = (now: number) => Math.floor(now / DAY_MS);

export interface Reservation { day: number; userId: number; estimate: number }

// Reserves `estimate` rows for this person and for the service, or throws BudgetExceeded without leaving anything reserved.
export async function reserveDashboard(users: Db, userId: number, now: number, estimate: number, caps: { user: number; service: number }): Promise<Reservation> {
  const day = dayOf(now);
  const retryAfterS = Math.max(1, Math.ceil(((day + 1) * DAY_MS - now) / 1000));
  if (!(await users.run(RESERVE, [day, userId, estimate, estimate, caps.user, caps.user])).length) throw new BudgetExceeded('user', retryAfterS);
  let service: unknown[];
  try {
    service = await users.run(RESERVE, [day, SERVICE, estimate, estimate, caps.service, caps.service]);
  } catch (error) {
    await adjust(users, day, [userId], -estimate).catch(() => undefined);
    throw error;
  }
  if (!service.length) {
    await adjust(users, day, [userId], -estimate).catch(() => undefined); // give the person's share back; the service row was never charged
    throw new BudgetExceeded('service', retryAfterS);
  }
  return { day, userId, estimate };
}

const adjust = (users: Db, day: number, ids: number[], delta: number) =>
  users.run(`UPDATE dashboard_budget SET rows_read = MAX(rows_read + ?, 0) WHERE day = ? AND user_id IN (SELECT value FROM json_each(?))`, [delta, day, JSON.stringify(ids)]);

// Replaces the estimate (charged to the person and the service) with what the request really read. 0 gives everything back,
// e.g. when the request failed before reading anything.
export async function correct(users: Db, r: Reservation, actual: number): Promise<void> {
  if (actual !== r.estimate) await adjust(users, r.day, [r.userId, SERVICE], actual - r.estimate);
}

// Old days are only clutter. Bounded, and it never touches today or yesterday.
export async function pruneBudget(users: Db, now: number): Promise<number> {
  const gone = await users.run(
    `DELETE FROM dashboard_budget WHERE (day, user_id) IN (SELECT day, user_id FROM dashboard_budget WHERE day < ? LIMIT 500) RETURNING 1 AS x`,
    [dayOf(now) - 1]);
  return gone.length;
}
