// Runs the production adapter and deletion code inside workerd against real (local) D1 bindings.
import { scheduled } from '../../src/cron';
import { d1Db, type D1Binding } from '../../src/db';
import { admitUser, deleteAccount } from '../../src/deletion';
import { ledgerKeysFromEnv } from '../../src/ledger';
import { dashboard, pruneTombstones, writeCompany, writeProgress } from '../../src/user/queries';
import { createUser, recordActive, recordCounts, rollupActivity, RETENTION_DAYS } from '../../src/user/activity';
import { userMetrics } from '../../src/user/metrics';

interface Env { USERS_DB: D1Binding; DB: D1Binding; [k: string]: unknown }
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
const count = async (db: ReturnType<typeof d1Db>, t: string) => Number((await db.run(`SELECT COUNT(*) n FROM ${t}`))[0].n);

export default {
  async fetch(req: Request, env: Env) {
    const path = new URL(req.url).pathname;
    const users = d1Db(env.USERS_DB);
    const content = d1Db(env.DB);
    const keys = ledgerKeysFromEnv(env as Record<string, string | undefined>);
    const ctx = { users, content, keys, now: () => 1_800_000_000_000 };

    if (path === '/adapter') {
      const insert = (sub: string, ref: string) => ({ sql: 'INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, 1)', params: [ref, sub] });
      const ok = await users.batch([insert('a', 'ra'), insert('b', 'rb')]);
      let failed = false;
      try { await users.batch([insert('c', 'rc'), { sql: `INSERT INTO user_progress VALUES (999,'ai',1,'done',1,'o',1)` }]); } catch { failed = true; }
      return json({ batchResults: ok.length, failed, usersAfter: await count(users, 'users'), rows: await users.run('SELECT google_sub FROM users WHERE google_sub = ?', ['a']) });
    }
    if (path === '/deletion') {
      await users.run('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)', ['rz', 'sub-z', 1]);
      const id = Number((await users.run('SELECT id FROM users WHERE google_sub = ?', ['sub-z']))[0].id);
      await users.run(`INSERT INTO user_progress VALUES (?, 'ai', 1, 'done', 1, 'o', 1)`, [id]);
      const result = await deleteAccount(ctx, id);
      // Restore simulation: the account reappears with an old creation time.
      await users.run('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)', ['rz2', 'sub-z', 1]);
      const admission = await admitUser(ctx, 'sub-z');
      return json({ result, admission, ledgerUsers: await count(users, 'deletion_ledger'), ledgerContent: await count(content, 'deletion_ledger'), progress: await count(users, 'user_progress') });
    }
    if (path === '/cas') {
      await users.run('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)', ['rcas', 'sub-cas', 1]);
      const id = Number((await users.run('SELECT id FROM users WHERE google_sub = ?', ['sub-cas']))[0].id);
      const t = ctx.now();
      const first = await writeProgress(users, id, 'ai', 1, 'done', 0, 'op-aaaaaaaa1', t);
      const retry = await writeProgress(users, id, 'ai', 1, 'done', 0, 'op-aaaaaaaa1', t);
      const update = await writeProgress(users, id, 'ai', 1, 'revisit', 1, 'op-bbbbbbbb2', t);
      const stale = await writeProgress(users, id, 'ai', 1, 'none', 1, 'op-cccccccc3', t);
      const raced = await Promise.all(Array.from({ length: 20 }, (_, i) => writeProgress(users, id, 'ai', 2, 'done', 0, 'op-race-' + String(i).padStart(4, '0'), t)));
      const company = await writeCompany(users, id, 'acme', true, 0, 'op-company-01', t);
      await writeProgress(users, id, 'ai', 3, 'none', 0, 'op-old-00001', t - 40 * 86_400_000);
      const pruned = await pruneTombstones(users, t);
      const staleAfterPrune = await writeProgress(users, id, 'ai', 3, 'done', 4, 'op-stale-0001', t);
      const rowsAfter = Number((await users.run('SELECT COUNT(*) n FROM user_progress WHERE question_id = 3'))[0].n);
      return json({ first, retry, update, stale, winners: raced.filter((r) => r.outcome === 'applied').length, company, pruned, staleAfterPrune, rowsAfter });
    }
    if (path === '/dashboard') {
      await users.run('INSERT INTO users (public_ref, google_sub, created_at) VALUES (?, ?, ?)', ['rdash', 'sub-dash', 1]);
      const id = Number((await users.run('SELECT id FROM users WHERE google_sub = ?', ['sub-dash']))[0].id);
      for (const [type, qid, status] of [['company_dsa', 3, 'done'], ['company_dsa', 4, 'done'], ['company_dsa', 5, 'revisit'], ['ai', 1, 'done'], ['company_dsa', 14, 'done']]) {
        await users.run('INSERT INTO user_progress VALUES (?, ?, ?, ?, 1, ?, ?)', [id, type, qid, status, 'op', ctx.now()]);
      }
      // The dashboard lists only the companies the person tracks.
      for (const slug of ['acme', 'globex']) await users.run('INSERT INTO user_companies (user_id, company_slug, tracked, rev, last_op, updated_at) VALUES (?, ?, 1, 1, ?, ?)', [id, slug, `op-${slug}`, ctx.now()]);
      return json(await dashboard(users, content, id, ctx.now()));
    }
    if (path === '/cron') {
      await users.run('INSERT INTO users (public_ref, google_sub, created_at, deleting_at) VALUES (?, ?, 1, ?)', ['rc', 'sub-c', ctx.now() - 60_000]);
      await scheduled(env as never, ctx.now);
      return json({ usersLeft: await count(users, 'users'), ledgerContent: await count(content, 'deletion_ledger') });
    }
    if (path === '/analytics') {
      // The analytics SQL on the real D1 engine: the registration counter (changes() inside a batch), counters, the report queries
      // (strftime, EXISTS, joins), folding old days, and deletion removing the person's rows.
      const now = ctx.now();
      const day = Math.floor(now / 86_400_000);
      await createUser(users, 'ref-an', 'sub-an', now);
      await createUser(users, 'ref-an2', 'sub-an', now + 1);            // the same Google account again: must not count twice
      const id = Number((await users.run('SELECT id FROM users WHERE google_sub = ?', ['sub-an']))[0].id);
      await recordActive(users, id, now);
      await recordActive(users, id, now);                                  // once per day
      await recordCounts(users, id, now, { done: 2, revisit: 1, tracked: 1, dashboard: 1 });
      await recordCounts(users, id, now, { done: 1 });
      const counters = (await users.run('SELECT marks_done, marks_revisit, companies_tracked, dashboard_opens FROM user_activity WHERE user_id = ?', [id]))[0];
      const registrations = Number((await users.run('SELECT COALESCE(SUM(registrations), 0) AS n FROM activity_daily WHERE day = ?', [day]))[0].n);
      const m = await userMetrics(users, now);
      await users.run('INSERT INTO user_activity (day, user_id, marks_done) VALUES (?, ?, 4)', [day - RETENTION_DAYS - 3, id]);
      const folded = await rollupActivity(users, now);
      const old = (await users.run('SELECT active_users, marks_done FROM activity_daily WHERE day = ?', [day - RETENTION_DAYS - 3]))[0];
      const oldLeft = await count(users, 'user_activity WHERE day < ' + (day - RETENTION_DAYS));
      const del = await deleteAccount(ctx, id);
      return json({
        registrations, counters, folded, old, oldLeft, afterDelete: await count(users, 'user_activity WHERE user_id = ' + id), deleted: del.state,
        total: m.registrations.total, dauToday: m.active.dauToday, weekly: m.cohorts.weekly.length, monthly: m.cohorts.monthly.length, d1: m.retention.d1.eligible,
      });
    }
    return new Response('not found', { status: 404 });
  },
};
