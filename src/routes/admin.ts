// Admin command centre API. Every route needs an admin account (ADMIN_PHONES).
import type { Router } from '../lib/router.ts';
import type { Services } from '../services.ts';
import { admin, body, qs } from './common.ts';
import { badRequest, json, notFound, requireFields } from '../lib/http.ts';
import { AGENTS, decideApproval } from '../agents/team.ts';
import { requestApproval, runDue, enqueuePeriodic } from '../agents/runtime.ts';
import { handleInbound } from '../whatsapp/bot.ts';
import { answerTicket } from '../domain/support.ts';
import { DAY, IST_OFFSET_MIN, MIN, istDayKey } from '../lib/time.ts';
import { REFUND_APPROVAL_THRESHOLD_CREDITS } from '../domain/pricing.ts';
import { parseJson } from '../db/db.ts';
import { normalizePhone } from '../domain/accounts.ts';
import { setupOrg } from '../domain/campus.ts';
import { addWorkspace, runPayouts, setReferrer } from '../domain/agency.ts';
import { readiness } from '../domain/readiness.ts';

function todayStart(now: number) {
  const [y, m, d] = istDayKey(now).split('-').map(Number);
  return Date.UTC(y, m - 1, d) - IST_OFFSET_MIN * MIN;
}

export function adminRoutes(r: Router<Services>) {
  r.get('/api/admin/overview', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    const now = s.clock.now();
    const t0 = todayStart(now);
    const n = (sql: string, ...p: unknown[]) => Number(s.db.get<{ n: number }>(sql, ...p)?.n ?? 0);
    const kpis = {
      signups_today: n('SELECT COUNT(*) AS n FROM accounts WHERE created_at >= ?', t0),
      candidates: n(`SELECT COUNT(*) AS n FROM accounts WHERE type = 'candidate' AND status = 'active'`),
      employers: n(`SELECT COUNT(*) AS n FROM accounts WHERE type = 'employer' AND status = 'active'`),
      live_jobs: n(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'live'`),
      applications_today: n('SELECT COUNT(*) AS n FROM applications WHERE created_at >= ?', t0),
      interviews_today: n('SELECT COUNT(*) AS n FROM interviews WHERE starts_at >= ? AND starts_at < ?', t0, t0 + DAY),
      hires_30d: n(`SELECT COUNT(*) AS n FROM applications WHERE status = 'hired' AND updated_at >= ?`, now - 30 * DAY),
      revenue_today_paise: n(`SELECT COALESCE(SUM(amount_paise),0) AS n FROM payments WHERE status = 'captured' AND captured_at >= ?`, t0),
      wa_spend_today_paise: s.wa.spentToday(),
      ai_spend_today_paise: n('SELECT COALESCE(SUM(cost_paise),0) AS n FROM agent_usage WHERE day = ?', istDayKey(now)),
      approvals_pending: n(`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'`),
      tickets_open: n(`SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'escalated'`),
    };
    const funnel = {
      applied: n('SELECT COUNT(*) AS n FROM applications WHERE created_at >= ?', now - 30 * DAY),
      shortlisted: n(`SELECT COUNT(*) AS n FROM applications WHERE created_at >= ? AND status IN ('shortlisted','invited','booked','interviewed','hired','not_selected')`, now - 30 * DAY),
      booked: n('SELECT COUNT(*) AS n FROM interviews WHERE created_at >= ?', now - 30 * DAY),
      interviewed: n(`SELECT COUNT(*) AS n FROM interviews WHERE created_at >= ? AND status = 'completed'`, now - 30 * DAY),
      hired: n(`SELECT COUNT(*) AS n FROM applications WHERE created_at >= ? AND status = 'hired'`, now - 30 * DAY),
    };
    const interviews = s.db.all(
      `SELECT i.id, i.starts_at, i.status, j.title, o.name AS org FROM interviews i JOIN jobs j ON j.id = i.job_id JOIN organisations o ON o.id = j.org_id
       WHERE i.starts_at >= ? AND i.starts_at < ? ORDER BY i.starts_at`, t0, t0 + DAY,
    );
    const brief = s.db.get('SELECT day, body, created_at FROM briefs ORDER BY day DESC LIMIT 1') ?? null;
    return json({
      kpis, funnel, interviews, brief,
      modes: { whatsapp_dry_run: s.wa.dryRun, payments_test_mode: !s.payments.enabled, ai_provider: s.ai.name },
      alerts: s.db.all('SELECT * FROM alerts WHERE ack_at IS NULL ORDER BY created_at DESC LIMIT 20'),
    });
  });

  // ---- Agents ----
  r.get('/api/admin/agents', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    const day = istDayKey(s.clock.now());
    const rows = s.db.all<any>(
      `SELECT a.*, COALESCE(u.actions,0) AS actions_today, COALESCE(u.cost_paise,0) AS cost_today,
              (SELECT COUNT(*) FROM agent_tasks t WHERE t.agent = a.name AND t.status = 'pending') AS queued,
              (SELECT COUNT(*) FROM agent_tasks t WHERE t.agent = a.name AND t.status = 'needs_human') AS stuck
       FROM agents a LEFT JOIN agent_usage u ON u.agent = a.name AND u.day = ? ORDER BY a.department, a.title`, day,
    );
    const runs = s.db.all('SELECT * FROM agent_runs ORDER BY started_at DESC LIMIT 40');
    return json({ agents: rows, runs });
  });
  r.post('/api/admin/agents/:name', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    const b = await body(ctx);
    const ag = s.db.get('SELECT name FROM agents WHERE name = ?', ctx.params.name);
    if (!ag) throw notFound('Agent not found');
    if (typeof b.enabled === 'boolean') s.db.run(`UPDATE agents SET enabled = ?, status = CASE WHEN ? THEN 'idle' ELSE 'paused' END WHERE name = ?`, b.enabled ? 1 : 0, b.enabled ? 1 : 0, ctx.params.name);
    if (Number.isInteger(b.daily_action_budget) && b.daily_action_budget >= 0) s.db.run('UPDATE agents SET daily_action_budget = ? WHERE name = ?', b.daily_action_budget, ctx.params.name);
    if (Number.isInteger(b.daily_paise_budget) && b.daily_paise_budget >= 0) s.db.run('UPDATE agents SET daily_paise_budget = ? WHERE name = ?', b.daily_paise_budget, ctx.params.name);
    return json({ agent: s.db.get('SELECT * FROM agents WHERE name = ?', ctx.params.name) });
  });
  r.post('/api/admin/agents/:name/run', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    const def = AGENTS.find((a) => a.name === ctx.params.name);
    if (!def) throw notFound('Agent not found');
    if (def.schedule) s.enqueue(def.name, `manual:${def.name}:${s.clock.now()}`);
    const ran = await runDue(s, AGENTS);
    return json({ ran });
  });
  r.post('/api/admin/tick', async (ctx) => {
    await admin(ctx);
    enqueuePeriodic(ctx.env, AGENTS);
    const ran = await runDue(ctx.env, AGENTS);
    const sent = await ctx.env.wa.dispatchDue();
    return json({ ran, sent });
  });
  r.get('/api/admin/tasks', async (ctx) => {
    await admin(ctx);
    const status = qs(ctx, 'status');
    return json({ tasks: ctx.env.db.all(`SELECT * FROM agent_tasks ${status ? 'WHERE status = ?' : ''} ORDER BY updated_at DESC LIMIT 100`, ...(status ? [status] : [])) });
  });

  // ---- Approvals ----
  r.get('/api/admin/approvals', async (ctx) => {
    await admin(ctx);
    const status = qs(ctx, 'status') ?? 'pending';
    const rows = ctx.env.db.all<any>('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT 100', status);
    return json({ approvals: rows.map((r) => ({ ...r, payload: parseJson(r.payload, {}) })) });
  });
  r.post('/api/admin/approvals/:id', async (ctx) => {
    const a = await admin(ctx);
    const b = requireFields(await body(ctx), { approve: 'boolean', note: 'string?', needs_more: 'boolean?' });
    return json(await decideApproval(ctx.env, ctx.params.id, b.approve, a.id, b.note, { needsMore: b.needs_more }));
  });

  // ---- People and businesses ----
  r.get('/api/admin/users', async (ctx) => {
    await admin(ctx);
    const q = qs(ctx, 'q');
    const where = q ? `WHERE a.phone LIKE ? OR LOWER(a.name) LIKE ?` : '';
    const params = q ? [`%${q.replace(/\D/g, '') || q}%`, `%${q.toLowerCase()}%`] : [];
    return json({
      users: ctx.env.db.all(
        `SELECT a.id, a.type, a.phone, a.name, a.city, a.status, a.is_admin, a.created_at, a.last_seen_at,
                (SELECT COUNT(*) FROM applications WHERE candidate_account_id = a.id) AS applications
         FROM accounts a ${where} ORDER BY a.created_at DESC LIMIT 100`, ...params,
      ),
    });
  });
  r.post('/api/admin/users/:id/status', async (ctx) => {
    const me = await admin(ctx);
    const b = requireFields(await body(ctx), { status: 'string' });
    if (!['active', 'banned'].includes(b.status)) throw badRequest('invalid_status');
    if (ctx.params.id === me.id) throw badRequest('self', 'You cannot change your own status');
    ctx.env.db.run(`UPDATE accounts SET status = ? WHERE id = ? AND status != 'deleted'`, b.status, ctx.params.id);
    if (b.status === 'banned') ctx.env.db.run('UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL', ctx.env.clock.now(), ctx.params.id);
    ctx.env.track('admin_user_status', me.id, { target: ctx.params.id, status: b.status });
    return json({ ok: true });
  });
  r.get('/api/admin/orgs', async (ctx) => {
    await admin(ctx);
    return json({
      orgs: ctx.env.db.all(
        `SELECT o.*, a.phone, (SELECT COUNT(*) FROM jobs WHERE org_id = o.id) AS jobs FROM organisations o JOIN accounts a ON a.id = o.owner_account_id ORDER BY o.created_at DESC LIMIT 200`,
      ).map((o: any) => ({ ...o, balance: ctx.env.wallet.balance(o.id).total })),
    });
  });
  /** Set up a college (with departments) or an agency (with a plan). Its owner signs in on WhatsApp. */
  r.post('/api/admin/orgs/setup', async (ctx) => {
    const me = await admin(ctx);
    const b = requireFields(await body(ctx), { kind: 'string', name: 'string', city: 'string', phone: 'string', owner_name: 'string', plan: 'string?', departments: 'array?' });
    const org = setupOrg(ctx.env, me.id, { ...b, phone: normalizePhone(b.phone) });
    return json({ org }, 201);
  });
  r.post('/api/admin/orgs/:id/workspaces', async (ctx) => {
    await admin(ctx);
    const b = requireFields(await body(ctx), { name: 'string', city: 'string' });
    return json({ workspace: addWorkspace(ctx.env, ctx.params.id, b) }, 201);
  });
  r.post('/api/admin/orgs/:id/referrer', async (ctx) => {
    await admin(ctx);
    const b = requireFields(await body(ctx), { partner_org_id: 'string', share_pct: 'number?' });
    return json(setReferrer(ctx.env, ctx.params.id, b.partner_org_id, b.share_pct));
  });
  /** Work out partner payouts for a month. Each one waits in the approval queue; no money moves here. */
  r.post('/api/admin/payouts/run', async (ctx) => {
    const me = await admin(ctx);
    const b = requireFields(await body(ctx), { period: 'string' });
    return json({ payouts: runPayouts(ctx.env, me.id, b.period) });
  });
  r.get('/api/admin/jobs', async (ctx) => {
    await admin(ctx);
    const status = qs(ctx, 'status');
    return json({
      jobs: ctx.env.db.all(
        `SELECT j.id, j.title, j.city, j.salary_min, j.salary_max, j.status, j.review_note, j.created_at, o.name AS org,
                (SELECT COUNT(*) FROM applications WHERE job_id = j.id) AS applicants
         FROM jobs j JOIN organisations o ON o.id = j.org_id ${status ? 'WHERE j.status = ?' : ''} ORDER BY j.created_at DESC LIMIT 200`, ...(status ? [status] : []),
      ),
    });
  });
  r.post('/api/admin/jobs/:id/status', async (ctx) => {
    const me = await admin(ctx);
    const b = requireFields(await body(ctx), { status: 'string' });
    if (!['paused', 'closed', 'live'].includes(b.status)) throw badRequest('invalid_status');
    ctx.env.db.run('UPDATE jobs SET status = ? WHERE id = ?', b.status, ctx.params.id);
    ctx.env.track('admin_job_status', me.id, { job: ctx.params.id, status: b.status });
    return json({ ok: true });
  });

  // ---- Money ----
  r.get('/api/admin/wallets/:id', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    return json({
      balance: s.wallet.balance(ctx.params.id),
      history: s.wallet.history(ctx.params.id, 100),
      reservations: s.db.all('SELECT * FROM reservations WHERE wallet_id = ? ORDER BY created_at DESC LIMIT 50', ctx.params.id),
      payments: s.payments.list(ctx.params.id),
    });
  });
  r.post('/api/admin/wallets/:id/bonus', async (ctx) => {
    const me = await admin(ctx);
    const b = requireFields(await body(ctx), { credits: 'number', reason: 'string' });
    if (!Number.isInteger(b.credits) || b.credits <= 0 || b.credits > 500) throw badRequest('invalid_credits', 'Give 1 to 500 bonus credits at a time');
    const org = ctx.env.db.get('SELECT id FROM organisations WHERE id = ?', ctx.params.id);
    if (!org) throw notFound('Business not found');
    ctx.env.wallet.grant(ctx.params.id, 'bonus', b.credits, { source: `admin:${b.reason.slice(0, 60)}`, actor: me.id });
    return json({ balance: ctx.env.wallet.balance(ctx.params.id) });
  });
  /** Refund a captured or held charge. Above 500 credits it goes to the approval queue first. */
  r.post('/api/admin/reservations/:id/refund', async (ctx) => {
    const me = await admin(ctx);
    const b = await body(ctx);
    const s = ctx.env;
    const res = s.wallet.get(ctx.params.id);
    if (!res) throw notFound('Charge not found');
    if (res.status === 'released') throw badRequest('already_refunded', 'Already returned');
    if (res.credits > REFUND_APPROVAL_THRESHOLD_CREDITS) {
      const id = requestApproval(s, 'refund', `Refund ${res.credits} credits`, b.note || 'Refund requested from admin', { reservation_id: res.id }, me.id);
      return json({ queued_for_approval: id });
    }
    return json({ reservation: s.wallet.release(res.id, me.id, { allowCaptured: true, reason: b.note || 'admin refund' }) });
  });
  r.get('/api/admin/reconcile', async (ctx) => {
    await admin(ctx);
    return json({ mismatches: ctx.env.wallet.reconcile() });
  });
  r.get('/api/admin/payments', async (ctx) => {
    await admin(ctx);
    return json({ payments: ctx.env.db.all('SELECT p.*, o.name AS org FROM payments p LEFT JOIN organisations o ON o.id = p.wallet_id ORDER BY p.created_at DESC LIMIT 100') });
  });
  /** Test mode only: mark a local test order as paid so the credit flow can be tried end to end. */
  r.post('/api/admin/payments/:orderId/mark-paid', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    if (s.payments.enabled || (s.cfg.env === 'production' && !s.cfg.privateBeta)) throw badRequest('not_test_mode', 'Only test orders can be marked paid by hand');
    if (!ctx.params.orderId.startsWith('test_order_')) throw badRequest('not_test_order');
    return json(s.payments.capture(ctx.params.orderId, `test_pay_${ctx.params.orderId}`, null, 'admin_test'));
  });

  // ---- WhatsApp ----
  r.get('/api/admin/messages', async (ctx) => {
    await admin(ctx);
    const phone = qs(ctx, 'phone');
    return json({
      messages: ctx.env.db.all(
        `SELECT id, phone, direction, kind, template, category, body, payload, status, error, cost_paise, send_after, created_at FROM messages
         ${phone ? 'WHERE phone = ?' : ''} ORDER BY created_at DESC LIMIT 200`, ...(phone ? [phone.replace(/\D/g, '')] : []),
      ),
    });
  });
  /** WhatsApp simulator: runs the real bot as if the message came from this number. Replies stay in dry run. */
  r.post('/api/admin/simulate', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    const b = requireFields(await body(ctx), { phone: 'string', text: 'string?', file_text: 'string?', name: 'string?', action_id: 'string?' });
    const phone = b.phone.replace(/\D/g, '').replace(/^(\d{10})$/, '91$1');
    if (!s.wa.dryRun) throw badRequest('live_mode', 'The simulator only runs while WhatsApp sending is off');
    const kind = b.file_text ? 'document' : b.action_id ? 'button' : 'text';
    s.wa.recordInbound(phone, null, kind, b.text ?? '', { simulated: true }, null);
    const replies = await handleInbound(s, { phone, name: b.name, kind, text: b.text ?? '', actionId: b.action_id, simulatedFileText: b.file_text, filename: 'resume.txt' });
    await runDue(s, AGENTS);
    return json({ replies });
  });
  /** Messages waiting for a pending template or for the person to write, grouped. */
  r.get('/api/admin/messages/held', async (ctx) => {
    await admin(ctx);
    const s = ctx.env;
    return json({
      groups: s.wa.heldSummary(),
      items: s.db.all(`SELECT id, phone, template, error, body, created_at FROM messages WHERE direction = 'out' AND status = 'held' ORDER BY created_at DESC LIMIT 100`),
    });
  });
  /** Meta approved a template (added to WA_TEMPLATES_APPROVED): send what was held for it. */
  r.post('/api/admin/messages/held/release', async (ctx) => {
    await admin(ctx);
    const b = requireFields(await body(ctx), { template: 'string' });
    const r2 = await ctx.env.wa.releaseTemplate(b.template);
    if (!r2.approved) throw badRequest('not_approved', `${b.template} is not approved yet. Add it to WA_TEMPLATES_APPROVED once Meta approves it.`);
    return json(r2);
  });
  r.post('/api/admin/messages/:id/retry', async (ctx) => {
    await admin(ctx);
    const m = await ctx.env.wa.retry(ctx.params.id);
    if (!m) throw notFound('No failed message with that id');
    return json({ message: m });
  });
  r.get('/api/admin/readiness', async (ctx) => {
    await admin(ctx);
    return json(readiness(ctx.env));
  });
  r.post('/api/admin/messages/dispatch', async (ctx) => {
    await admin(ctx);
    return json({ sent: await ctx.env.wa.dispatchDue() });
  });

  // ---- Support and alerts ----
  r.get('/api/admin/support', async (ctx) => {
    await admin(ctx);
    const status = qs(ctx, 'status');
    return json({ tickets: ctx.env.db.all(`SELECT * FROM support_tickets ${status ? 'WHERE status = ?' : ''} ORDER BY created_at DESC LIMIT 100`, ...(status ? [status] : [])) });
  });
  r.post('/api/admin/support/:id', async (ctx) => {
    await admin(ctx);
    const b = requireFields(await body(ctx), { answer: 'string', close: 'boolean?' });
    return json(await answerTicket(ctx.env, ctx.params.id, b.answer, !!b.close));
  });
  r.get('/api/admin/alerts', async (ctx) => {
    await admin(ctx);
    return json({ alerts: ctx.env.db.all('SELECT * FROM alerts ORDER BY created_at DESC LIMIT 100') });
  });
  r.post('/api/admin/alerts/:id/ack', async (ctx) => {
    await admin(ctx);
    ctx.env.db.run('UPDATE alerts SET ack_at = ? WHERE id = ?', ctx.env.clock.now(), ctx.params.id);
    return json({ ok: true });
  });
  r.get('/api/admin/briefs', async (ctx) => {
    await admin(ctx);
    return json({ briefs: ctx.env.db.all('SELECT * FROM briefs ORDER BY day DESC LIMIT 14') });
  });
}
