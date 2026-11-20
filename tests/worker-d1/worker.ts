// Runs the production adapter and deletion code inside workerd against real (local) D1 bindings.
import { scheduled } from '../../src/cron';
import { d1Db, type D1Binding } from '../../src/db';
import { admitUser, deleteAccount } from '../../src/deletion';
import { ledgerKeysFromEnv } from '../../src/ledger';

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
    if (path === '/cron') {
      await users.run('INSERT INTO users (public_ref, google_sub, created_at, deleting_at) VALUES (?, ?, 1, ?)', ['rc', 'sub-c', ctx.now() - 60_000]);
      await scheduled(env as never, ctx.now);
      return json({ usersLeft: await count(users, 'users'), ledgerContent: await count(content, 'deletion_ledger') });
    }
    return new Response('not found', { status: 404 });
  },
};
