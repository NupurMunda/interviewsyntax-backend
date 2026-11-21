// Builds a local copy of the founder's account report from SYNTHETIC people, so the layout and every metric can be inspected
// without any real data and without a token: a throwaway in-memory database is filled with invented accounts, then the real
// report code (src/user/metrics.ts and metrics-page.ts) runs over it.
// Usage: npm run analytics:sample [-- --days=30] [-- --out=dist/analytics-sample.html]
import fs from 'node:fs';
import path from 'node:path';
import { sqliteDb } from '../src/db-sqlite.ts';
import { userMetrics } from '../src/user/metrics.ts';
import { renderUsersHtml } from '../src/user/metrics-page.ts';

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const days = Number(arg('days', 30));
const out = arg('out', 'dist/analytics-sample.html');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 21, 14);
const T = Math.floor(NOW / DAY);

const db = sqliteDb(':memory:');
db.raw.exec(fs.readFileSync(new URL('../migrations/users/0001_users.sql', import.meta.url), 'utf8'));

// A small deterministic random generator, so the sample is the same every time.
let seed = 20261121;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

const insertUser = db.raw.prepare('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)');
const insertActivity = db.raw.prepare('INSERT OR IGNORE INTO user_activity (day, user_id, marks_done, marks_revisit, companies_tracked, dashboard_opens) VALUES (?, ?, ?, ?, ?, ?)');
const addRegistration = db.raw.prepare('INSERT INTO activity_daily (day, registrations) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET registrations = registrations + 1');

let people = 0;
db.raw.exec('BEGIN');
for (let d = T - 75; d <= T; d++) {
  // Growth with a launch bump 40 days ago and a quieter weekend pattern.
  const weekday = new Date(d * DAY).getUTCDay();
  const base = d < T - 40 ? 0 : 2 + Math.floor(rnd() * 6) + (d > T - 36 && d < T - 30 ? 9 : 0);
  const registrations = weekday === 0 || weekday === 6 ? Math.floor(base / 2) : base;
  for (let i = 0; i < registrations; i++) {
    people++;
    const id = Number(insertUser.run(`sample-ref-${people}`, `sample-sub-${people}`, d * DAY + Math.floor(rnd() * DAY)).lastInsertRowid);
    addRegistration.run(d);
    // Each person comes back with a probability that fades with time since registration, and some are heavy users.
    const keen = rnd() < 0.3;
    for (let k = 0; d + k <= T; k++) {
      const p = k === 0 ? 1 : (keen ? 0.55 : 0.22) * Math.exp(-k / (keen ? 30 : 9));
      if (rnd() > p) continue;
      const marks = Math.floor(rnd() * (keen ? 9 : 4));
      insertActivity.run(d + k, id, Math.round(marks * 0.7), marks - Math.round(marks * 0.7), rnd() < 0.15 ? 1 : 0, rnd() < 0.35 ? 1 + Math.floor(rnd() * 3) : 0);
    }
  }
}
// Some accounts that were registered and later deleted, so "ever" is larger than "exist now".
for (let i = 0; i < 6; i++) addRegistration.run(T - 20 - i);
db.raw.exec('COMMIT');

const metrics = await userMetrics(db, NOW);

// Invented anonymous numbers for the Analytics Engine side.
const visitorDays = Array.from({ length: days }, (_, i) => {
  const d = T - (days - 1 - i);
  const weekday = new Date(d * DAY).getUTCDay();
  return { day: new Date(d * DAY).toISOString().slice(0, 10), visitors: Math.round((180 + rnd() * 90) * (weekday === 0 || weekday === 6 ? 0.6 : 1)) };
});
const growth = { visitorDays, funnel: { start: 412, complete: 301, new: 187, cancelled: 84, failed: 9 }, bots: 1380, unavailable: [] };

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, renderUsersHtml(metrics, growth, { days, sample: true, periods: [7, 30, 90] }));
console.log(`wrote ${out}: ${people} invented accounts; DAU yesterday ${metrics.active.dauYesterday}, WAU ${metrics.active.wau}, MAU ${metrics.active.mau}; D1 ${metrics.retention.d1.rate}%, D7 ${metrics.retention.d7.rate}%, D30 ${metrics.retention.d30.rate}%`);
