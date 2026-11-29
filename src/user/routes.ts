import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AuthConfig } from '../auth/config';
import { hasFreshReauth, type Session } from '../auth/session';
import type { Db } from '../db';
import { deleteAccount, logEvent, type Ctx } from '../deletion';
import type { RateLimiter } from '../rate-limit';
import { StoreUnavailableError } from '../store/types';
import { recordCounts, type ActivityCounts } from './activity';
import { BudgetExceeded, correct, estimateDashboardRows, reserveDashboard, type Reservation } from './budget';
import { isLesson } from './lesson-slugs';
import { companyExists, dashboard, listCompanies, listLessons, listMarks, listProgress, questionExists, QUESTION_TYPES, writeCompany, writeLesson, writeProgress } from './queries';

export interface UserRouteHelpers {
  cfg: AuthConfig;
  users: Db;
  content: Db;
  rateLimiter: RateLimiter;
  listLimiter: RateLimiter;       // per person: GET /v1/me/progress
  dashboardLimiter: RateLimiter;  // per person: GET /v1/me/dashboard
  now: () => number;
  ctx: () => Ctx;
  // The signed-in session, or the response to send instead (401 with a cleared cookie when the cookie is bad).
  authed(c: Context): Promise<Session | Response>;
  sameOrigin(c: Context): boolean;
  clearSession(c: Context): void;
}

const MAX_BODY_BYTES = 2048;
const opId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const baseRev = z.number().int().min(0).max(1_000_000);
const progressBody = z.object({
  type: z.enum(QUESTION_TYPES), id: z.number().int().positive().max(2_147_483_647), status: z.enum(['done', 'revisit', 'none']), baseRev, opId,
}).strict();
const lessonBody = z.object({ status: z.enum(['done', 'revisit', 'none']), baseRev, opId }).strict();
const companyBody = z.object({ tracked: z.boolean(), baseRev, opId }).strict();
const marksQuery = z.object({ type: z.enum(QUESTION_TYPES), status: z.enum(['all', 'done', 'revisit']).default('all'), page: z.coerce.number().int().min(1).max(400).default(1) }).strict();
const deleteBody = z.object({ confirm: z.string().max(100) }).strict();
const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
export const DELETE_PHRASE = 'delete my account';

const error = (c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 503, code: string, message: string, extra: Record<string, unknown> = {}) =>
  c.json({ error: { code, message }, ...extra }, status);

export function registerUserRoutes(app: Hono, h: UserRouteHelpers) {
  // Product analytics (src/user/activity.ts) is best effort: it is awaited so a Worker does not drop it, but it can never fail or change an answer.
  const count = (userId: number, counts: ActivityCounts) =>
    recordCounts(h.users, userId, h.now(), counts).catch(() => logEvent('activity_failed'));
  const unavailable = (c: Context) => error(c, 503, 'unavailable', 'temporarily unavailable, try again');

  // Writes: our own origin, a JSON body of bounded size, a valid session and a per-person rate limit.
  async function writeGuard<T>(c: Context, schema: z.ZodType<T>): Promise<{ session: Session; body: T } | Response> {
    if (!h.sameOrigin(c)) return error(c, 403, 'forbidden', 'cross-origin request refused');
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) return error(c, 415, 'unsupported_media_type', 'send JSON');
    const session = await h.authed(c);
    if (session instanceof Response) return session;
    const { allowed, retryAfter } = await h.rateLimiter.check(`u:${session.userId}`);
    if (!allowed) { c.header('Retry-After', String(retryAfter)); return error(c, 429, 'rate_limited', 'too many changes, slow down'); }
    const text = await c.req.text();
    if (text.length > MAX_BODY_BYTES) return error(c, 413, 'too_large', 'request too large');
    let json: unknown;
    try { json = JSON.parse(text); } catch { return error(c, 400, 'invalid_request', 'body is not valid JSON'); }
    const parsed = schema.safeParse(json);
    if (!parsed.success) return error(c, 400, 'invalid_request', `invalid fields: ${[...new Set(parsed.error.issues.map((i) => i.path.join('.') || 'body'))].join(', ')}`);
    return { session, body: parsed.data };
  }

  const guarded = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); } catch (e) {
      if (e instanceof StoreUnavailableError) return unavailable(c);
      throw e;
    }
  };

  app.get('/v1/me/progress', guarded(async (c) => {
    const session = await h.authed(c);
    if (session instanceof Response) return session;
    const { allowed, retryAfter } = await h.listLimiter.check(`l:${session.userId}`);
    if (!allowed) { c.header('Retry-After', String(retryAfter)); return error(c, 429, 'rate_limited', 'too many requests, slow down'); }
    return c.json({ data: { items: await listProgress(h.users, session.userId) } });
  }));

  app.put('/v1/me/progress', guarded(async (c) => {
    const g = await writeGuard(c, progressBody);
    if (g instanceof Response) return g;
    const { type, id, status, baseRev: base, opId: op } = g.body;
    if (!(await questionExists(h.content, type, id))) return error(c, 404, 'unknown_question', 'no such question');
    const r = await writeProgress(h.users, g.session.userId, type, id, status, base, op, h.now());
    if (r.outcome === 'conflict') return error(c, 409, 'conflict', 'changed elsewhere', { current: { status: r.value ?? 'none', rev: r.rev } });
    if (r.outcome === 'applied' && (status === 'done' || status === 'revisit')) await count(g.session.userId, status === 'done' ? { done: 1 } : { revisit: 1 });
    return c.json({ data: { type, id, status: r.value, rev: r.rev, duplicate: r.outcome === 'duplicate' } });
  }));

  // Course progress (System Design Foundations): the same three statuses and the same revision rule as questions.
  app.get('/v1/me/lessons', guarded(async (c) => {
    const session = await h.authed(c);
    if (session instanceof Response) return session;
    const { allowed, retryAfter } = await h.listLimiter.check(`l:${session.userId}`);
    if (!allowed) { c.header('Retry-After', String(retryAfter)); return error(c, 429, 'rate_limited', 'too many requests, slow down'); }
    return c.json({ data: { items: await listLessons(h.users, session.userId) } });
  }));

  app.put('/v1/me/lessons/:slug', guarded(async (c) => {
    const slug = c.req.param('slug') ?? '';
    if (!SLUG.test(slug) || !isLesson(slug)) return error(c, 404, 'unknown_lesson', 'no such lesson');
    const g = await writeGuard(c, lessonBody);
    if (g instanceof Response) return g;
    const r = await writeLesson(h.users, g.session.userId, slug, g.body.status, g.body.baseRev, g.body.opId, h.now());
    if (r.outcome === 'conflict') return error(c, 409, 'conflict', 'changed elsewhere', { current: { status: r.value ?? 'none', rev: r.rev } });
    if (r.outcome === 'applied' && (g.body.status === 'done' || g.body.status === 'revisit')) await count(g.session.userId, g.body.status === 'done' ? { done: 1 } : { revisit: 1 });
    return c.json({ data: { slug, status: r.value, rev: r.rev, duplicate: r.outcome === 'duplicate' } });
  }));

  app.get('/v1/me/companies', guarded(async (c) => {
    const session = await h.authed(c);
    if (session instanceof Response) return session;
    return c.json({ data: { items: await listCompanies(h.users, session.userId) } });
  }));

  app.put('/v1/me/companies/:slug', guarded(async (c) => {
    const slug = c.req.param('slug') ?? '';
    if (!SLUG.test(slug)) return error(c, 400, 'invalid_request', 'invalid company');
    const g = await writeGuard(c, companyBody);
    if (g instanceof Response) return g;
    if (!(await companyExists(h.content, slug))) return error(c, 404, 'unknown_company', 'no such company');
    const r = await writeCompany(h.users, g.session.userId, slug, g.body.tracked, g.body.baseRev, g.body.opId, h.now());
    if (r.outcome === 'conflict') return error(c, 409, 'conflict', 'changed elsewhere', { current: { tracked: r.value === 1, rev: r.rev } });
    if (r.outcome === 'applied' && g.body.tracked) await count(g.session.userId, { tracked: 1 });
    return c.json({ data: { slug, tracked: r.value === 1, rev: r.rev, duplicate: r.outcome === 'duplicate' } });
  }));

  // The person's marked questions of one kind, 25 a page, newest first (the dashboard's lists).
  app.get('/v1/me/marks', guarded(async (c) => {
    const session = await h.authed(c);
    if (session instanceof Response) return session;
    const { allowed, retryAfter } = await h.listLimiter.check(`l:${session.userId}`);
    if (!allowed) { c.header('Retry-After', String(retryAfter)); return error(c, 429, 'rate_limited', 'too many requests, slow down'); }
    const parsed = marksQuery.safeParse(c.req.query());
    if (!parsed.success) return error(c, 400, 'invalid_request', 'invalid type, status or page');
    const { type, status, page } = parsed.data;
    return c.json({ data: { type, status, page, ...(await listMarks(h.users, h.content, session.userId, type, status, page)) } });
  }));

  app.get('/v1/me/dashboard', guarded(async (c) => {
    const session = await h.authed(c);
    if (session instanceof Response) return session;
    if (h.cfg.dashboardUserDailyRows === null || h.cfg.dashboardGlobalDailyRows === null) {
      logEvent('dashboard_budget_misconfigured'); // names no setting or value
      return unavailable(c);
    }
    const caps = { user: h.cfg.dashboardUserDailyRows, service: h.cfg.dashboardGlobalDailyRows };
    const limit = await h.dashboardLimiter.check(`d:${session.userId}`);
    if (!limit.allowed) { c.header('Retry-After', String(limit.retryAfter)); return error(c, 429, 'rate_limited', 'too many dashboard views, wait a moment'); }

    // The dashboard is the expensive request, so it is charged against a daily read budget (src/user/budget.ts): an estimate is
    // reserved once the person's rows are known, then corrected to the rows D1 reports it really read.
    let measured: number | undefined;
    const report = (rows: number) => { measured = (measured ?? 0) + rows; };
    const users = h.users.metered?.(report) ?? h.users;
    const content = h.content.metered?.(report) ?? h.content;
    let reservation: Reservation | undefined;
    try {
      const data = await dashboard(users, content, session.userId, h.now(), async (marked) => {
        reservation = await reserveDashboard(h.users, session.userId, h.now(), estimateDashboardRows(marked), caps);
      });
      if (reservation) await correct(h.users, reservation, measured ?? reservation.estimate).catch(() => undefined);
      await count(session.userId, { dashboard: 1 });
      return c.json({ data });
    } catch (e) {
      if (reservation) await correct(h.users, reservation, measured ?? 0).catch(() => undefined);
      if (e instanceof BudgetExceeded) {
        logEvent('dashboard_budget', { scope: e.scope });
        c.header('Retry-After', String(e.retryAfterS));
        return error(c, 429, 'dashboard_budget', e.scope === 'user'
          ? 'You have used your dashboard allowance for today. It resets at midnight UTC; your progress is safe.'
          : 'The dashboard is very busy today. Please try again tomorrow; your progress is safe.');
      }
      throw e;
    }
  }));

  // Account deletion. Off until real Google testing shows auth_time works (SELF_SERVICE_DELETE), because it needs a
  // genuinely recent sign-in. Until then deletion is operator-assisted: ops/request-deletion.sql.
  app.delete('/v1/me', guarded(async (c) => {
    if (!h.sameOrigin(c)) return error(c, 403, 'forbidden', 'cross-origin request refused');
    const session = await h.authed(c);
    if (session instanceof Response) return session;
    if (!h.cfg.selfServiceDelete) return error(c, 403, 'deletion_unavailable', 'Self-service deletion is not available yet. Contact us to delete your account.');
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) return error(c, 415, 'unsupported_media_type', 'send JSON');
    const parsed = deleteBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.confirm.trim().toLowerCase() !== DELETE_PHRASE) return error(c, 400, 'confirmation_required', `type "${DELETE_PHRASE}" to confirm`);
    if (!hasFreshReauth(session, h.cfg, h.now())) return error(c, 403, 'reauth_required', 'sign in again to confirm it is you');

    const result = await deleteAccount(h.ctx(), session.userId);
    h.clearSession(c); // step 1 already removed every session of this account
    if (result.state === 'complete' || result.state === 'not_found') return c.json({ data: { state: 'complete', clearLocalData: true } });
    logEvent('deletion_requested_incomplete', { state: result.state });
    if (result.state === 'in_progress') return c.json({ data: { state: 'in_progress', clearLocalData: true } }, 202);
    return error(c, 503, 'deletion_incomplete', 'Your deletion could not finish. We have been alerted; contact us if it persists.');
  }));
}
