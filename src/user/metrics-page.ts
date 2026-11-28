import { STYLE, esc, type RawResults } from '../dashboard';
import type { Cohort, DayCount, Retention, UserMetrics } from './metrics';

// The founder's "People" report: registered-account metrics (from the users database) beside the anonymous traffic and funnel
// numbers (from Analytics Engine). Aggregates only; every definition is printed on the page and in docs/ANALYTICS.md.

export interface Growth {
  visitorDays: Array<{ day: string; visitors: number }> | null;
  funnel: Record<string, number> | null;
  bots: number | null;
  unavailable: string[];
}

type Rows = Array<Record<string, unknown>>;
const rowsOf = (raw: RawResults, name: string): Rows | null => (Array.isArray(raw[name]) ? (raw[name] as Rows) : null);

export function growthFrom(raw: RawResults): Growth {
  const visitors = rowsOf(raw, 'visitorDays');
  const funnel = rowsOf(raw, 'funnel');
  const bots = rowsOf(raw, 'bots');
  return {
    visitorDays: visitors && visitors.map((r) => ({ day: String(r.day).slice(0, 10), visitors: Number(r.visitors) })),
    funnel: funnel && Object.fromEntries(funnel.map((r) => [String(r.step), Number(r.n)])),
    bots: bots && Number(bots[0]?.n ?? 0),
    unavailable: Object.entries(raw).filter(([, v]) => !Array.isArray(v)).map(([k]) => k),
  };
}

const fmt = (n: number) => n.toLocaleString('en-US');
const pctText = (n: number | null) => (n === null ? 'n/a' : `${n}%`);
const sumBy = <T,>(xs: T[], key: (x: T) => string, value: (x: T) => number, count: number) => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + value(x));
  return [...m].sort(([a], [b]) => (a < b ? -1 : 1)).slice(-count);
};

const table = (head: string[], rows: string[][]) =>
  `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

function spark(series: Array<{ day: string; n: number }>, label: string) {
  if (!series.length) return '<p class="muted">No data yet.</p>';
  const max = Math.max(...series.map((s) => s.n), 1);
  const w = 100 / series.length;
  const bars = series.map((s, i) => {
    const h = (s.n / max) * 100;
    return `<rect x="${(i * w + w * 0.12).toFixed(2)}" y="${(100 - h).toFixed(2)}" width="${(w * 0.76).toFixed(2)}" height="${h.toFixed(2)}" fill="var(--accent)"><title>${esc(s.day)}: ${fmt(s.n)}</title></rect>`;
  }).join('');
  return `<svg class="trend" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">${bars}</svg><div class="axis"><span>${esc(series[0].day)}</span><span>${esc(series[series.length - 1].day)}</span></div>`;
}

const retentionRow = (label: string, r: Retention) => [label, pctText(r.rate), `${fmt(r.retained)} of ${fmt(r.eligible)}`];
const cohortTable = (cohorts: Cohort[], unit: string, width: number) =>
  cohorts.length
    ? table(['Registered', 'People', ...Array.from({ length: width }, (_, k) => (k === 0 ? `Same ${unit}` : `+${k} ${unit}${k > 1 ? 's' : ''}`))],
      cohorts.map((c) => [c.cohort, fmt(c.size), ...Array.from({ length: width }, (_, k) => (k < c.active.length ? pctText(c.active[k]) : ''))]))
    : '<p class="muted">No registrations in this period yet.</p>';

export function renderUsersHtml(m: UserMetrics, g: Growth, { days, sample = false, periods = [] as number[] } = { days: 30 }): string {
  const card = (title: string, value: string, note = '') => `<div class="card"><div class="muted">${esc(title)}</div><div class="big">${esc(value)}</div><div class="muted">${esc(note)}</div></div>`;
  const section = (title: string, body: string, note = '') => `<section><h2>${esc(title)}</h2>${note ? `<p class="muted">${esc(note)}</p>` : ''}${body}</section>`;
  const switcher = periods.length ? `<nav>${periods.map((d) => (d === days ? `<b>${d} days</b> ` : `<a href="?days=${d}">${d} days</a>`)).join('')}</nav>` : '';

  const f = g.funnel;
  const started = f?.start ?? 0;
  const funnelRows = f
    ? [['Started sign-in', fmt(started), ''], ['Completed sign-in', fmt(f.complete ?? 0), pctText(started ? Math.round(((f.complete ?? 0) / started) * 1000) / 10 : null)],
       ['of which new accounts', fmt(f.new ?? 0), ''], ['Cancelled at Google', fmt(f.cancelled ?? 0), ''], ['Failed', fmt(f.failed ?? 0), '']]
    : [];
  const visitorDays = g.visitorDays ?? [];
  const monthlyVisitors = sumBy(visitorDays, (v) => v.day.slice(0, 7), (v) => v.visitors, 12);
  const visitorTotal = visitorDays.reduce((s, v) => s + v.visitors, 0);
  const visitorsToday = visitorDays.at(-1)?.visitors ?? 0;
  const registrations = (rows: DayCount[]) => table(['Period', 'New accounts'], rows.map((r) => [r.day, fmt(r.n)]));
  const u = m.usage;
  const usageRows = (t: typeof u.last7, label: string) => [label, fmt(t.markedDone), fmt(t.markedRevisit), fmt(t.companiesTracked), fmt(t.dashboardOpens), fmt(t.dashboardUsers)];

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>InterviewSyntax people</title>
<style>${STYLE}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}th{color:var(--muted);font-weight:600}
.scroll{overflow-x:auto}.two>*,main>*{min-width:0}
dl{margin:0;font-size:13px}dt{font-weight:600;margin-top:8px}dd{margin:0;color:var(--muted)}</style></head><body><main>
<header><h1>InterviewSyntax people</h1><div class="muted">${sample ? 'SAMPLE DATA, not real people · ' : ''}generated ${esc(m.generatedAt.replace('T', ' ').slice(0, 16))} UTC · today is ${esc(m.today)} (UTC, still in progress)</div>${switcher}<nav><a href="/admin?days=${days}">Traffic report</a></nav></header>
<p class="muted">Aggregate counts only. No names, emails, addresses, tokens, question content or any one person's progress is stored in analytics or shown here.</p>
${g.unavailable.length ? `<section class="warn"><h2>Some panels could not be loaded</h2><p>${esc(g.unavailable.join(', '))} (Analytics Engine). The account numbers below do not depend on it.</p></section>` : ''}

<h2>Acquisition</h2>
<div class="grid">
${card('Registered accounts, ever', fmt(m.registrations.total), `${fmt(m.registrations.currentAccounts)} exist now, ${fmt(m.registrations.deleted)} deleted`)}
${card('New today', fmt(m.registrations.today), `${fmt(m.registrations.last7)} in 7 days · ${fmt(m.registrations.last30)} in 30`)}
${card('Unique visitors today', g.visitorDays ? fmt(visitorsToday) : 'n/a', `${fmt(visitorTotal)} visitor-days in ${days === 1 ? '1 day' : `${days} days`}`)}
${card('Sign-in conversion', f && started ? pctText(Math.round(((f.complete ?? 0) / started) * 1000) / 10) : 'n/a', `${fmt(f?.complete ?? 0)} of ${fmt(started)} sign-ins started`)}
</div>
<div class="two">
${section('New accounts, last 30 days', spark(m.registrations.perDay.map((d) => ({ day: d.day, n: d.n })), 'New accounts per day'))}
${section('Sign-in funnel', funnelRows.length ? table(['Step', 'Count', 'Rate'], funnelRows) : '<p class="muted">Not available.</p>', `Last ${days} days. Anonymous counts; a started sign-in is not tied to a visitor.`)}
</div>
<div class="two">
${section('New accounts per week', registrations(m.registrations.perWeek))}
${section('New accounts per month', registrations(m.registrations.perMonth))}
</div>
${section('Anonymous visitors', `${spark(visitorDays.map((v) => ({ day: v.day, n: v.visitors })), 'Unique visitors per day')}${monthlyVisitors.length ? `<p class="muted">Visitor-days per month (each day's unique visitors added up, so someone who visits on three days counts three times): ${monthlyVisitors.map(([k, n]) => `${esc(k)} ${fmt(n)}`).join(' · ')}</p>` : ''}`,
    `A visitor is a hash that changes every day, so only daily uniques exist. Bots are filtered where recognised${g.bots === null ? '' : ` (${fmt(g.bots)} automated hits left out in this period)`}.`)}

<h2>Engagement</h2>
<div class="grid">
${card('DAU (yesterday)', fmt(m.active.dauYesterday), `${fmt(m.active.dauToday)} so far today`)}
${card('WAU', fmt(m.active.wau), 'active in the last 7 days')}
${card('MAU', fmt(m.active.mau), 'active in the last 30 days')}
${card('Returning, 7 days', fmt(m.returning.last7), 'registered earlier, active again')}
${card('Returning, 30 days', fmt(m.returning.last30), 'registered earlier, active again')}
</div>
${section('Daily active users, last 30 days', spark(m.active.series.map((d) => ({ day: d.day, n: d.dau })), 'Daily active users'))}
${section('What signed-in people did', table(['Period', 'Marked Done', 'Marked Revisit', 'Companies tracked', 'Dashboard opens', 'People who opened it'], [usageRows(u.last7, 'Last 7 days'), usageRows(u.last30, 'Last 30 days')]),
    'Counts of presses, not of questions: the button goes Not Started, Done, Revisit, so reaching Revisit counts one Done and one Revisit, and setting the same question to Done twice counts twice.')}

<h2>Retention</h2>
<div class="two">
${section('Day 1, 7 and 30', table(['Day', 'Came back', 'People'], [retentionRow('Day 1', m.retention.d1), retentionRow('Day 7', m.retention.d7), retentionRow('Day 30', m.retention.d30)]),
    'Of people who registered N days before a finished day (cohorts from the last 90 days), the share who were active exactly N days after registering.')}
${section('Weekly cohorts', cohortTable(m.cohorts.weekly, 'week', 5), 'Share of each registration week that was active in that week and each following week.')}
</div>
${section('Monthly cohorts', cohortTable(m.cohorts.monthly, 'month', 6), 'Share of each registration month that was active in that month and each following month.')}

${section('Definitions', `<dl>
<dt>Registered account</dt><dd>A person who completed Google sign-in at least once. "Ever" counts deleted accounts; "exist now" does not.</dd>
<dt>Active</dt><dd>Signed in, or made any signed-in request, on a UTC day. Counted once per person per day.</dd>
<dt>DAU / WAU / MAU</dt><dd>Distinct active people on one day / in the last 7 days / in the last 30 days (today included).</dd>
<dt>Returning</dt><dd>Active in the window although registered before it began.</dd>
<dt>Retention</dt><dd>Active exactly N days after the registration day. Deleted accounts are not in these figures (their records are removed).</dd>
<dt>Visitors</dt><dd>Anonymous, per day, from the usage ping; includes signed-in people browsing. Not linkable across days.</dd>
<dt>Retention of data</dt><dd>Per-person activity is kept 13 months, then folded into anonymous daily totals.</dd></dl>`)}
<footer>Sources: the users database (accounts and activity) and Cloudflare Analytics Engine (visitors and funnel). Cached for up to 5 minutes.</footer>
</main></body></html>
`;
}
