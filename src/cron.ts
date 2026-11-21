import { d1Db, type D1Binding } from './db';
import { reconcile, logEvent } from './deletion';
import { pruneTombstones } from './user/queries';
import { purgeExpired } from './auth/session';
import { pruneBudget } from './user/budget';
import { rollupActivity } from './user/activity';
import { ledgerKeysFromEnv } from './ledger';
import type { AnalyticsBinding } from './traffic';

export interface CronEnv {
  DB: D1Binding;
  USERS_DB?: D1Binding;
  AUTH_ENABLED?: string;
  TRAFFIC?: AnalyticsBinding;
  [secret: string]: unknown;
}

// Scheduled every 15 minutes (wrangler.toml). Does nothing until auth is enabled and the users database is bound.
export async function scheduled(env: CronEnv, now: () => number = Date.now) {
  if (env.AUTH_ENABLED !== 'true' || !env.USERS_DB) return;
  // Independent of the deletion work below: a failure in either never skips the other.
  try {
    const users = d1Db(env.USERS_DB);
    logEvent('expired_purged', { ...(await purgeExpired(users, now())), budgetDays: await pruneBudget(users, now()) });
  } catch {
    logEvent('purge_failed');
    try { env.TRAFFIC?.writeDataPoint({ indexes: ['deletion'], blobs: ['alert', 'purge_failed', '', '', '', ''], doubles: [0, 0] }); } catch { /* never fails the cron */ }
  }
  // Folds per-person activity older than 13 months into anonymous daily totals. Independent and best effort: analytics never blocks the rest.
  try {
    logEvent('activity_rolled_up', { days: await rollupActivity(d1Db(env.USERS_DB), now()) });
  } catch {
    logEvent('activity_rollup_failed');
  }
  try {
    const keys = ledgerKeysFromEnv(env as Record<string, string | undefined>);
    const summary = await reconcile({ users: d1Db(env.USERS_DB), content: d1Db(env.DB), keys, now });
    logEvent('reconcile', { ...summary });
    logEvent('tombstones_pruned', { count: await pruneTombstones(d1Db(env.USERS_DB), now()) });
    // Repeats on every run while anything is stuck or old, so an unresolved deletion cannot go unnoticed.
    if (summary.stuck || summary.oldestPendingMinutes > 15) {
      try { env.TRAFFIC?.writeDataPoint({ indexes: ['deletion'], blobs: ['alert', 'deletion_incomplete', '', '', '', ''], doubles: [summary.stuck, summary.oldestPendingMinutes] }); } catch { /* never fails the cron */ }
    }
  } catch {
    logEvent('reconcile_failed');
    try { env.TRAFFIC?.writeDataPoint({ indexes: ['deletion'], blobs: ['alert', 'reconcile_failed', '', '', '', ''], doubles: [0, 0] }); } catch { /* never fails the cron */ }
  }
}
