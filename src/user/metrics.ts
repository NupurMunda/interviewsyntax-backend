import type { Db } from '../db';
import { DAY_MS, dayOf } from './budget';

// Founder-only aggregate metrics about registered accounts, computed from the users database when the report is opened (never on a
// page load). Every figure is a count or a percentage: no row, id, name, email or progress detail ever leaves this module.
// Definitions (UTC days; "today" is the day in progress): docs/ANALYTICS.md.

export interface DayCount { day: string; n: number }
export interface Retention { eligible: number; retained: number; rate: number | null }
export interface Cohort { cohort: string; size: number; active: Array<number | null> } // % of the cohort active in period +0, +1, ...
export interface UserMetrics {
  generatedAt: string;
  today: string;
  registrations: {
    total: number; currentAccounts: number; deleted: number;
    today: number; last7: number; last30: number;
    perDay: DayCount[]; perWeek: DayCount[]; perMonth: DayCount[];
  };
  active: { dauToday: number; dauYesterday: number; wau: number; mau: number; series: Array<{ day: string; dau: number }> };
  returning: { last7: number; last30: number };
  retention: { d1: Retention; d7: Retention; d30: Retention };
  usage: {
    last7: UsageTotals; last30: UsageTotals;
    series: Array<{ day: string } & UsageTotals>;
  };
  cohorts: { weekly: Cohort[]; monthly: Cohort[] };
}
export interface UsageTotals { markedDone: number; markedRevisit: number; companiesTracked: number; dashboardOpens: number; dashboardUsers: number }

export const dayLabel = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const monthOf = (day: number) => dayLabel(day).slice(0, 7);
const weekIndex = (day: number) => Math.floor((day + 3) / 7); // Monday-based; 1970-01-01 was a Thursday
const weekStart = (index: number) => index * 7 - 3;
const num = (v: unknown) => Number(v ?? 0);
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

export async function userMetrics(users: Db, now: number): Promise<UserMetrics> {
  const today = dayOf(now);
  const since = (n: number) => today - (n - 1); // first day of "the last n days", today included
  const q = async (sql: string, params: unknown[] = []) => users.run(sql, params);

  const [accounts, registrationRows, series, wau, mau, ret7, ret30] = await Promise.all([
    q('SELECT COUNT(*) AS n FROM users WHERE deleting_at IS NULL'),
    q('SELECT day, registrations FROM activity_daily WHERE registrations > 0 AND day >= ? ORDER BY day', [today - 400]),
    q(`SELECT day, COUNT(*) AS dau, SUM(marks_done) AS d, SUM(marks_revisit) AS r, SUM(companies_tracked) AS c, SUM(dashboard_opens) AS o, SUM(dashboard_opens > 0) AS du
       FROM user_activity WHERE day >= ? GROUP BY day ORDER BY day`, [since(30)]),
    q('SELECT COUNT(DISTINCT user_id) AS n FROM user_activity WHERE day >= ?', [since(7)]),
    q('SELECT COUNT(DISTINCT user_id) AS n FROM user_activity WHERE day >= ?', [since(30)]),
    // "Returning": active in the window although they registered before the window began.
    q('SELECT COUNT(DISTINCT a.user_id) AS n FROM user_activity a JOIN users u ON u.id = a.user_id WHERE a.day >= ? AND u.created_at < ?', [since(7), since(7) * DAY_MS]),
    q('SELECT COUNT(DISTINCT a.user_id) AS n FROM user_activity a JOIN users u ON u.id = a.user_id WHERE a.day >= ? AND u.created_at < ?', [since(30), since(30) * DAY_MS]),
  ]);
  const total = num((await q('SELECT COALESCE(SUM(registrations), 0) AS n FROM activity_daily'))[0]?.n);
  const currentAccounts = num(accounts[0]?.n);

  // ---- registrations ----
  const regByDay = new Map(registrationRows.map((r) => [num(r.day), num(r.registrations)]));
  const sumRegs = (from: number) => [...regByDay].reduce((s, [d, n]) => (d >= from ? s + n : s), 0);
  const group = (key: (day: number) => string, label: (k: string) => string, count: number): DayCount[] => {
    const m = new Map<string, number>();
    for (const [d, n] of regByDay) m.set(key(d), (m.get(key(d)) ?? 0) + n);
    return [...m].sort(([a], [b]) => (a < b ? -1 : 1)).slice(-count).map(([k, n]) => ({ day: label(k), n }));
  };
  const perDay: DayCount[] = [];
  for (let d = since(30); d <= today; d++) perDay.push({ day: dayLabel(d), n: regByDay.get(d) ?? 0 });

  // ---- active users and usage ----
  const byDay = new Map(series.map((r) => [num(r.day), r]));
  const totalsOf = (from: number): UsageTotals => {
    const t: UsageTotals = { markedDone: 0, markedRevisit: 0, companiesTracked: 0, dashboardOpens: 0, dashboardUsers: 0 };
    for (const [d, r] of byDay) if (d >= from) {
      t.markedDone += num(r.d); t.markedRevisit += num(r.r); t.companiesTracked += num(r.c); t.dashboardOpens += num(r.o); t.dashboardUsers += num(r.du);
    }
    return t;
  };
  const dailySeries: UserMetrics['usage']['series'] = [];
  const dauSeries: UserMetrics['active']['series'] = [];
  for (let d = since(30); d <= today; d++) {
    const r = byDay.get(d);
    dauSeries.push({ day: dayLabel(d), dau: num(r?.dau) });
    dailySeries.push({ day: dayLabel(d), markedDone: num(r?.d), markedRevisit: num(r?.r), companiesTracked: num(r?.c), dashboardOpens: num(r?.o), dashboardUsers: num(r?.du) });
  }

  // ---- retention: of people who registered N days before a COMPLETE day, how many were active exactly N days after registering ----
  const retention = async (n: number): Promise<Retention> => {
    const row = (await q(
      `SELECT COUNT(*) AS eligible,
              COALESCE(SUM(EXISTS(SELECT 1 FROM user_activity a WHERE a.user_id = u.id AND a.day = u.created_at / ${DAY_MS} + ${n})), 0) AS retained
       FROM users u WHERE u.deleting_at IS NULL AND u.created_at >= ? AND u.created_at < ?`,
      [(today - n - 89) * DAY_MS, (today - n) * DAY_MS]))[0];
    const eligible = num(row?.eligible);
    const retained = num(row?.retained);
    return { eligible, retained, rate: pct(retained, eligible) };
  };
  const [d1, d7, d30] = await Promise.all([retention(1), retention(7), retention(30)]);

  // ---- registration cohorts: the share of each cohort that was active in the same period and each one after ----
  const weekFrom = weekStart(weekIndex(today) - 7) * DAY_MS;
  const [weekSizes, weekActive] = await Promise.all([
    q(`SELECT (u.created_at / ${DAY_MS} + 3) / 7 AS c, COUNT(*) AS n FROM users u WHERE u.deleting_at IS NULL AND u.created_at >= ? GROUP BY c`, [weekFrom]),
    q(`SELECT (u.created_at / ${DAY_MS} + 3) / 7 AS c, (a.day + 3) / 7 AS p, COUNT(DISTINCT a.user_id) AS n FROM users u JOIN user_activity a ON a.user_id = u.id WHERE u.deleting_at IS NULL AND u.created_at >= ? GROUP BY c, p`, [weekFrom]),
  ]);
  const weekly: Cohort[] = weekSizes.map((s) => {
    const c = num(s.c);
    const size = num(s.n);
    const active = Array.from({ length: Math.min(5, weekIndex(today) - c + 1) }, (_, k) => pct(num(weekActive.find((r) => num(r.c) === c && num(r.p) === c + k)?.n), size));
    return { cohort: `week of ${dayLabel(weekStart(c))}`, size, active };
  }).sort((a, b) => (a.cohort < b.cohort ? -1 : 1));

  const monthFromDate = new Date(today * DAY_MS);
  const monthFrom = Date.UTC(monthFromDate.getUTCFullYear(), monthFromDate.getUTCMonth() - 5, 1);
  const [monthSizes, monthActive] = await Promise.all([
    q("SELECT strftime('%Y-%m', u.created_at / 1000, 'unixepoch') AS c, COUNT(*) AS n FROM users u WHERE u.deleting_at IS NULL AND u.created_at >= ? GROUP BY c", [monthFrom]),
    q("SELECT strftime('%Y-%m', u.created_at / 1000, 'unixepoch') AS c, strftime('%Y-%m', a.day * 86400, 'unixepoch') AS p, COUNT(DISTINCT a.user_id) AS n FROM users u JOIN user_activity a ON a.user_id = u.id WHERE u.deleting_at IS NULL AND u.created_at >= ? GROUP BY c, p", [monthFrom]),
  ]);
  const monthNumber = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
  const thisMonth = monthNumber(monthOf(today));
  const monthly: Cohort[] = monthSizes.map((s) => {
    const c = String(s.c);
    const size = num(s.n);
    const active = Array.from({ length: Math.min(6, thisMonth - monthNumber(c) + 1) }, (_, k) =>
      pct(num(monthActive.find((r) => String(r.c) === c && monthNumber(String(r.p)) === monthNumber(c) + k)?.n), size));
    return { cohort: c, size, active };
  }).sort((a, b) => (a.cohort < b.cohort ? -1 : 1));

  return {
    generatedAt: new Date(now).toISOString(),
    today: dayLabel(today),
    registrations: {
      total, currentAccounts, deleted: Math.max(total - currentAccounts, 0),
      today: regByDay.get(today) ?? 0, last7: sumRegs(since(7)), last30: sumRegs(since(30)),
      perDay,
      perWeek: group((d) => String(weekIndex(d)), (k) => `week of ${dayLabel(weekStart(Number(k)))}`, 12),
      perMonth: group((d) => monthOf(d), (k) => k, 12),
    },
    active: {
      dauToday: num(byDay.get(today)?.dau), dauYesterday: num(byDay.get(today - 1)?.dau),
      wau: num(wau[0]?.n), mau: num(mau[0]?.n), series: dauSeries,
    },
    returning: { last7: num(ret7[0]?.n), last30: num(ret30[0]?.n) },
    retention: { d1, d7, d30 },
    usage: { last7: totalsOf(since(7)), last30: totalsOf(since(30)), series: dailySeries },
    cohorts: { weekly, monthly },
  };
}
