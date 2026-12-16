// Public, candidate and employer API.
import type { Router } from '../lib/router.ts';
import type { Services } from '../services.ts';
import { body, candidate, employer, maybeMe, me, qs, type C } from './common.ts';
import { badRequest, clientIp, json, requireFields } from '../lib/http.ts';
import {
  deleteAccount, exportData, publicAccount, requestOtp, sessionCookie, setConsent, signOut, verifyOtp, consents,
} from '../domain/accounts.ts';
import { attachResume, ownCardView, publicCardView, updateCard, upsertOrg, orgFor, employerCardView } from '../domain/profiles.ts';
import {
  addSlots, applicants, apply, book, createJob, draftJd, employerJobs, getAiInterview, getJob, inviteAiInterview, listSlots,
  myApplications, quoteAction, recordOutcome, checkIn, reject, searchJobs, shortlist, startPractice, submitAiInterview, unlockCard,
  updateJobStatus, withdraw,
} from '../domain/hiring.ts';
import { PACKS, priceList, FREE_MONTHLY_QUOTA, GST_RATE } from '../domain/pricing.ts';
import { myTickets, openTicket } from '../domain/support.ts';
import { DAY } from '../lib/time.ts';

export function apiRoutes(r: Router<Services>) {
  r.get('/api/health', (ctx) => json({ ok: true, time: ctx.env.clock.now() }));

  r.get('/api/config', (ctx) => {
    const s = ctx.env;
    return json({
      whatsapp_number: s.cfg.whatsapp.displayNumber,
      whatsapp_dry_run: s.wa.dryRun,
      payments_test_mode: !s.payments.enabled,
      razorpay_key_id: s.payments.enabled ? s.cfg.razorpay.keyId : null,
      ai_provider: s.ai.name,
      prices: priceList(),
      free_monthly: FREE_MONTHLY_QUOTA,
      packs: PACKS.map((p) => ({ ...p, gst_paise: Math.round(p.pricePaise * GST_RATE) })),
      dev_otp: s.cfg.devShowOtp,
    });
  });

  // ---- Auth ----
  r.post('/api/auth/otp', async (ctx) => {
    const b = requireFields(await body(ctx), { phone: 'string' });
    return json(await requestOtp(ctx.env, b.phone, clientIp(ctx.req)));
  });
  r.post('/api/auth/verify', async (ctx) => {
    const b = requireFields(await body(ctx), { phone: 'string', code: 'string', type: 'string?', name: 'string?' });
    const type = b.type === 'employer' ? 'employer' : 'candidate';
    const out = await verifyOtp(ctx.env, b.phone, b.code, type, b.name);
    return json(out, 200, { 'set-cookie': sessionCookie(ctx.env, out.token, 30 * DAY / 1000) });
  });
  r.post('/api/auth/logout', async (ctx) => {
    await signOut(ctx.env, ctx.req);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(ctx.env, '', 0) });
  });
  r.get('/api/me', async (ctx) => {
    const a = await maybeMe(ctx);
    return json({ account: a ? publicAccount(ctx.env, a) : null });
  });
  r.put('/api/me', async (ctx) => {
    const a = await me(ctx);
    const b = await body(ctx);
    ctx.env.db.run('UPDATE accounts SET name = COALESCE(?, name), city = COALESCE(?, city), area = COALESCE(?, area) WHERE id = ?', b.name ?? null, b.city ?? null, b.area ?? null, a.id);
    return json({ ok: true });
  });
  r.get('/api/me/consents', async (ctx) => json(consents(ctx.env, (await me(ctx)).id)));
  r.put('/api/me/consents', async (ctx) => {
    const a = await me(ctx);
    const b = await body(ctx);
    for (const p of ['show_card', 'marketing', 'calls'] as const) if (typeof b[p] === 'boolean') setConsent(ctx.env, a.id, p, b[p]);
    return json(consents(ctx.env, a.id));
  });
  r.get('/api/me/export', async (ctx) => {
    const a = await me(ctx);
    return json(exportData(ctx.env, a), 200, { 'content-disposition': 'attachment; filename="resumix-my-data.json"' });
  });
  r.delete('/api/me', async (ctx) => {
    const a = await me(ctx);
    const b = await body(ctx);
    if (b.confirm !== 'DELETE') throw badRequest('confirm_needed', 'Type DELETE to confirm');
    deleteAccount(ctx.env, a);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(ctx.env, '', 0) });
  });

  // ---- Public ----
  r.get('/api/jobs', (ctx) =>
    json({ jobs: searchJobs(ctx.env, { city: qs(ctx, 'city'), q: qs(ctx, 'q'), salary_min: Number(qs(ctx, 'salary_min')) || undefined, page: Number(qs(ctx, 'page')) || 1 }) }),
  );
  r.get('/api/jobs/:id', (ctx) => json({ job: getJob(ctx.env, ctx.params.id) }));
  r.get('/api/cards/:id', (ctx) => json({ card: publicCardView(ctx.env, ctx.params.id) }));

  // ---- Candidate ----
  r.get('/api/candidate/card', async (ctx) => {
    const a = await candidate(ctx);
    return json({ card: ownCardView(ctx.env, a) });
  });
  r.put('/api/candidate/card', async (ctx) => json({ card: updateCard(ctx.env, await candidate(ctx), await body(ctx)) }));
  r.post('/api/candidate/resume', async (ctx) => {
    const a = await candidate(ctx);
    const bytes = new Uint8Array(await ctx.req.arrayBuffer());
    const name = ctx.req.headers.get('x-filename') || ctx.req.headers.get('content-type') || 'resume.pdf';
    return json(await attachResume(ctx.env, a, bytes, name));
  });
  r.post('/api/jobs/:id/apply', async (ctx) => json(await apply(ctx.env, await candidate(ctx), ctx.params.id, 'web')));
  r.get('/api/candidate/applications', async (ctx) => json({ applications: myApplications(ctx.env, await candidate(ctx)) }));
  r.post('/api/candidate/applications/:id/withdraw', async (ctx) => json(withdraw(ctx.env, await candidate(ctx), ctx.params.id)));
  r.get('/api/candidate/applications/:id/slots', async (ctx) => {
    const a = await candidate(ctx);
    const app = ctx.env.db.get<{ job_id: string; status: string }>('SELECT job_id, status FROM applications WHERE id = ? AND candidate_account_id = ?', ctx.params.id, a.id);
    if (!app) throw badRequest('not_found', 'Application not found');
    const job = ctx.env.db.get<{ title: string }>('SELECT title FROM jobs WHERE id = ?', app.job_id);
    return json({ status: app.status, job_title: job?.title, slots: listSlots(ctx.env, app.job_id) });
  });
  r.post('/api/candidate/applications/:id/book', async (ctx) => {
    const b = requireFields(await body(ctx), { slot_id: 'string' });
    return json({ interview: await book(ctx.env, await candidate(ctx), ctx.params.id, b.slot_id) });
  });
  r.post('/api/candidate/practice', async (ctx) => json(await startPractice(ctx.env, await candidate(ctx), (await body(ctx)).role ?? '')));
  r.get('/api/ai-interviews/:id', async (ctx) => json(getAiInterview(ctx.env, await candidate(ctx), ctx.params.id)));
  r.post('/api/ai-interviews/:id/submit', async (ctx) => {
    const b = requireFields(await body(ctx), { answers: 'array' });
    return json(await submitAiInterview(ctx.env, await candidate(ctx), ctx.params.id, b.answers));
  });

  // ---- Employer ----
  r.get('/api/employer/org', async (ctx) => {
    const a = await employer(ctx);
    const org = ctx.env.db.get('SELECT * FROM organisations WHERE owner_account_id = ?', a.id) ?? null;
    return json({ org });
  });
  r.put('/api/employer/org', async (ctx) => json({ org: upsertOrg(ctx.env, await employer(ctx), await body(ctx)) }));
  r.get('/api/employer/jobs', async (ctx) => json({ jobs: employerJobs(ctx.env, await employer(ctx)) }));
  r.post('/api/employer/jobs/draft', async (ctx) => json({ description: await draftJd(ctx.env, await employer(ctx), await body(ctx)) }));
  r.post('/api/employer/jobs', async (ctx) => json({ job: await createJob(ctx.env, await employer(ctx), await body(ctx)) }, 201));
  r.patch('/api/employer/jobs/:id', async (ctx) => {
    const b = requireFields(await body(ctx), { status: 'string' });
    if (!['paused', 'live', 'closed'].includes(b.status)) throw badRequest('invalid_status');
    return json({ job: updateJobStatus(ctx.env, await employer(ctx), ctx.params.id, b.status) });
  });
  r.get('/api/employer/jobs/:id/applicants', async (ctx) => json(applicants(ctx.env, await employer(ctx), ctx.params.id)));
  r.get('/api/employer/jobs/:id/slots', async (ctx) => {
    const a = await employer(ctx);
    orgFor(ctx.env, a);
    return json({ slots: listSlots(ctx.env, ctx.params.id, true) });
  });
  r.post('/api/employer/jobs/:id/slots', async (ctx) => {
    const b = requireFields(await body(ctx), { slots: 'array' });
    return json({ slots: addSlots(ctx.env, await employer(ctx), ctx.params.id, b.slots) });
  });
  /** Paid AI screening of applicants the free allowance did not cover. Needs confirm after a quote. */
  r.post('/api/employer/jobs/:id/screen', async (ctx) => {
    const a = await employer(ctx);
    const org = orgFor(ctx.env, a);
    const b = await body(ctx);
    const s = ctx.env;
    const job = s.db.get('SELECT id FROM jobs WHERE id = ? AND org_id = ?', ctx.params.id, org.id);
    if (!job) throw badRequest('not_found', 'Job not found');
    const pending = s.db.all<{ id: string }>(`SELECT id FROM applications WHERE job_id = ? AND screen_status IN ('skipped','failed')`, ctx.params.id);
    const quote = s.wallet.quote(org.id, 'ai_screen', pending.length);
    if (!b.confirm || !pending.length) return json({ quote, count: pending.length, confirmed: false });
    if (!quote.enough) throw badRequest('insufficient_credits', `This needs ${quote.credits} credits and you have ${quote.balance_before}. Top up first.`);
    for (const ap of pending) {
      s.wallet.reserve(org.id, 'ai_screen', { idemKey: `screen:${ap.id}:paid`, actor: a.id, ref: ap.id });
      s.db.run(`UPDATE applications SET screen_status = 'pending' WHERE id = ?`, ap.id);
      s.enqueue('screener', `screen:${ap.id}:paid`, { application_id: ap.id });
    }
    return json({ quote, count: pending.length, confirmed: true });
  });
  r.get('/api/employer/quote', async (ctx) => json(quoteAction(ctx.env, await employer(ctx), (qs(ctx, 'action') ?? '') as any, Number(qs(ctx, 'units')) || 1)));
  r.get('/api/employer/cards/:id', async (ctx) => json({ card: employerCardView(ctx.env, orgFor(ctx.env, await employer(ctx)).id, ctx.params.id) }));
  r.post('/api/employer/cards/:id/unlock', async (ctx) => {
    const a = await employer(ctx);
    const b = await body(ctx);
    if (!b.confirm) return json({ quote: quoteAction(ctx.env, a, 'card_unlock'), confirmed: false });
    return json(unlockCard(ctx.env, a, ctx.params.id));
  });
  r.post('/api/employer/applications/:id/shortlist', async (ctx) => json(await shortlist(ctx.env, await employer(ctx), ctx.params.id)));
  r.post('/api/employer/applications/:id/reject', async (ctx) => json(reject(ctx.env, await employer(ctx), ctx.params.id)));
  r.post('/api/employer/applications/:id/ai-interview', async (ctx) => {
    const a = await employer(ctx);
    const b = await body(ctx);
    if (!b.confirm) return json({ quote: quoteAction(ctx.env, a, 'ai_interview_text'), confirmed: false });
    return json(await inviteAiInterview(ctx.env, a, ctx.params.id));
  });
  r.post('/api/employer/interviews/:id/outcome', async (ctx) => {
    const b = requireFields(await body(ctx), { outcome: 'string' });
    if (!['hired', 'not_selected', 'no_show'].includes(b.outcome)) throw badRequest('invalid_outcome');
    return json(recordOutcome(ctx.env, await employer(ctx), ctx.params.id, b.outcome));
  });
  r.post('/api/employer/interviews/:id/checkin', async (ctx) => {
    const b = requireFields(await body(ctx), { code: 'string' });
    return json(checkIn(ctx.env, await employer(ctx), ctx.params.id, b.code));
  });
  r.get('/api/employer/interviews', async (ctx) => {
    const org = orgFor(ctx.env, await employer(ctx));
    return json({
      interviews: ctx.env.db.all(
        `SELECT i.id, i.starts_at, i.status, i.outcome, i.checked_in_at, j.title, c.fields, i.application_id FROM interviews i JOIN jobs j ON j.id = i.job_id
         JOIN applications ap ON ap.id = i.application_id JOIN cards c ON c.id = ap.card_id
         WHERE j.org_id = ? ORDER BY i.starts_at DESC LIMIT 100`, org.id,
      ).map((r: any) => ({ ...r, name: JSON.parse(r.fields || '{}').name?.split(' ')[0] ?? 'Candidate', fields: undefined })),
    });
  });
  r.get('/api/employer/wallet', async (ctx) => {
    const org = orgFor(ctx.env, await employer(ctx));
    return json({ balance: ctx.env.wallet.balance(org.id), history: ctx.env.wallet.history(org.id), payments: ctx.env.payments.list(org.id) });
  });
  r.post('/api/employer/wallet/topup', async (ctx) => {
    const org = orgFor(ctx.env, await employer(ctx));
    const b = requireFields(await body(ctx), { pack: 'string' });
    return json(await ctx.env.payments.createOrder(org.id, b.pack));
  });
  r.post('/api/employer/wallet/verify', async (ctx) => {
    const org = orgFor(ctx.env, await employer(ctx));
    const b = requireFields(await body(ctx), { order_id: 'string', payment_id: 'string', signature: 'string' });
    const ok = await ctx.env.payments.verifyCheckout(b.order_id, b.payment_id, b.signature);
    if (!ok) throw badRequest('bad_signature', 'We could not confirm this payment. If money left your account, write to support.');
    const p = ctx.env.db.get<{ wallet_id: string }>('SELECT wallet_id FROM payments WHERE gateway_order_id = ?', b.order_id);
    if (p?.wallet_id !== org.id) throw badRequest('not_found', 'Order not found');
    return json(ctx.env.payments.capture(b.order_id, b.payment_id, null, 'checkout'));
  });

  // ---- Support ----
  r.post('/api/support', async (ctx) => {
    const a = await maybeMe(ctx);
    const b = requireFields(await body(ctx), { body: 'string' });
    ctx.env.limit(`support:${a?.id ?? clientIp(ctx.req)}`, 10, DAY);
    return json(await openTicket(ctx.env, { accountId: a?.id, phone: a?.phone, channel: 'web', body: b.body }));
  });
  r.get('/api/support', async (ctx) => json({ tickets: myTickets(ctx.env, (await me(ctx)).id) }));
}
