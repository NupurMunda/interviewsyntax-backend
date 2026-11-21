import type { Db } from '../db';
import { dayOf } from './budget';

// Registered-user activity, the data behind the founder's analytics (docs/ANALYTICS.md). Everything here is best effort and
// must never fail or slow a request: callers catch, and a missing table only means the numbers are missing.
//
// What is stored: a UTC day number, the opaque internal user id and four counters. Nothing else.

// Per-person rows are kept this long, then folded into anonymous daily totals (activity_daily) and deleted.
export const RETENTION_DAYS = 396; // 13 months
export const ROLLUP_MAX_DAYS = 10;  // days folded per cron run, so one run stays small

// "Active" = the person made at least one signed-in request that day, or signed in. One insert per person per day.
export const recordActive = (users: Db, userId: number, now: number) =>
  users.run('INSERT INTO user_activity (day, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [dayOf(now), userId]);

export interface ActivityCounts { done?: number; revisit?: number; tracked?: number; dashboard?: number }

// Adds to the person's counters for today (creating the row if the first request of the day was a write).
export const recordCounts = (users: Db, userId: number, now: number, c: ActivityCounts) =>
  users.run(
    `INSERT INTO user_activity (day, user_id, marks_done, marks_revisit, companies_tracked, dashboard_opens) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, user_id) DO UPDATE SET marks_done = marks_done + excluded.marks_done, marks_revisit = marks_revisit + excluded.marks_revisit,
       companies_tracked = companies_tracked + excluded.companies_tracked, dashboard_opens = dashboard_opens + excluded.dashboard_opens`,
    [dayOf(now), userId, c.done ?? 0, c.revisit ?? 0, c.tracked ?? 0, c.dashboard ?? 0]);

// Folds the oldest per-person days (older than the retention period) into activity_daily, then deletes them. Each day is one
// atomic batch, so a failure leaves that day whole; running it again is harmless (the totals are overwritten with the same values).
export async function rollupActivity(users: Db, now: number): Promise<number> {
  const cutoff = dayOf(now) - RETENTION_DAYS;
  let folded = 0;
  for (let i = 0; i < ROLLUP_MAX_DAYS; i++) {
    const oldest = (await users.run('SELECT MIN(day) AS d FROM user_activity', []))[0]?.d;
    if (oldest === null || oldest === undefined || Number(oldest) >= cutoff) break;
    await users.batch([
      { sql: `INSERT INTO activity_daily (day, active_users, marks_done, marks_revisit, companies_tracked, dashboard_opens, dashboard_users)
              SELECT day, COUNT(*), SUM(marks_done), SUM(marks_revisit), SUM(companies_tracked), SUM(dashboard_opens), SUM(dashboard_opens > 0)
              FROM user_activity WHERE day = ? GROUP BY day
              ON CONFLICT (day) DO UPDATE SET active_users = excluded.active_users, marks_done = excluded.marks_done, marks_revisit = excluded.marks_revisit,
                companies_tracked = excluded.companies_tracked, dashboard_opens = excluded.dashboard_opens, dashboard_users = excluded.dashboard_users`,
        params: [Number(oldest)] },
      { sql: 'DELETE FROM user_activity WHERE day = ?', params: [Number(oldest)] },
    ]);
    folded++;
  }
  return folded;
}

// Creates the account and counts the registration in ONE transaction, and only when this statement really created the row, so a
// duplicate or concurrent callback cannot count twice. The count is anonymous and survives the account being deleted later. If the
// counting statement is what fails (say its table is missing) the account is still created: analytics never blocks a sign-in.
export async function createUser(users: Db, publicRef: string, googleSub: string, now: number): Promise<void> {
  const insert = { sql: 'INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?) ON CONFLICT (google_sub) DO NOTHING', params: [publicRef, googleSub, now] };
  await users.batch([
    insert,
    { sql: 'INSERT INTO activity_daily (day, registrations) SELECT ?, 1 WHERE changes() > 0 ON CONFLICT (day) DO UPDATE SET registrations = registrations + 1', params: [dayOf(now)] },
  ]).catch(() => users.run(insert.sql, insert.params));
}
