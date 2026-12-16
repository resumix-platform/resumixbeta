// Sprint 3 of the WhatsApp bot: employers pay and close the loop. Buy credits (Razorpay test mode),
// receipt, low credits, verified and needs-more notices, manage a job, book all top candidates,
// record the result and rate, offers the candidate accepts or declines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, employerWithLiveJob, ADMIN_PHONE } from './helpers.ts';
import { handleInbound } from '../src/whatsapp/bot.ts';
import { addSlots, bookForCandidate } from '../src/domain/hiring.ts';
import { DAY, HOUR, MIN } from '../src/lib/time.ts';

type T = ReturnType<typeof setup>;
const EMP = '919800000001';
const outs = (t: T, phone: string) => t.db.all<any>(`SELECT * FROM messages WHERE phone = ? AND direction = 'out' ORDER BY rowid`, phone);
const lastOut = (t: T, phone: string) => outs(t, phone).at(-1);
const tpl = (t: T, phone: string, name: string) => outs(t, phone).filter((m: any) => m.template === name);
const acct = (t: T, phone: string) => t.db.get<any>('SELECT * FROM accounts WHERE phone = ?', phone);
const ids = (m: any) => { const p = JSON.parse(m.payload); return (p.list?.rows ?? p.buttons).map((b: any) => b.id); };

function person(t: T, phone: string, name?: string) {
  return async (text: string, actionId?: string) => {
    t.svc.wa.recordInbound(phone, null, actionId ? 'button' : 'text', text, null, null);
    return (await handleInbound(t.svc, { phone, name, kind: actionId ? 'button' : 'text', text, actionId })).join('\n');
  };
}

async function candidate(t: T, phone: string, name: string) {
  const say = person(t, phone, name);
  for (const m of ['Hi', 'Find a job', name, 'Chennai, Velachery', 'Billing, Tally, Excel', 'SKIP', '1']) await say(m);
  return say;
}

/** Employer with a live job, a candidate, and a booked interview that has already started. */
async function interviewed(t: T) {
  const base = await employerWithLiveJob(t, EMP);
  const emp = person(t, EMP, 'Priya');
  await emp('Hi');
  const cand = await candidate(t, '919833300001', 'Anand Kumar');
  const app = t.db.get<any>('SELECT * FROM applications WHERE job_id = ?', base.jobId);
  addSlots(t.svc, acct(t, EMP), base.jobId, [{ starts_at: t.clock.t + 2 * HOUR, duration_min: 30 }]);
  const slot = t.db.get<any>('SELECT * FROM slots WHERE job_id = ?', base.jobId);
  const iv = await bookForCandidate(t.svc, acct(t, EMP), app.id, slot.id);
  return { ...base, token: base.emp, emp, cand, app, iv };
}

test('PAY shows packs, a tap gives a test-mode pay link, and paying sends a receipt', async () => {
  const t = setup();
  const { orgId, admin } = await employerWithLiveJob(t, EMP);
  const emp = person(t, EMP, 'Priya');
  await emp('Hi');
  await emp('PAY');
  assert.deepEqual(ids(lastOut(t, EMP)).slice(0, 2), ['pay:pack:mini', 'pay:pack:starter']);
  const r = await emp('Mini', 'pay:pack:mini');
  const pay = t.db.get<any>('SELECT * FROM payments WHERE wallet_id = ?', orgId);
  assert.equal(pay.status, 'created');
  assert.match(r, new RegExp(`/pay/${pay.id}`));
  assert.match(r, /test mode/i);
  const page = await t.call('GET', `/pay/${pay.id}`);
  assert.equal(page.status, 200);
  assert.match(String(page.data), /500 credits/);
  assert.equal((await t.call('GET', '/pay/pay_nope')).status, 404);
  await t.call('POST', `/api/admin/payments/${pay.gateway_order_id}/mark-paid`, {}, admin);
  await t.agents();
  const rec = tpl(t, EMP, 'resumix_payment_receipt');
  assert.equal(rec.length, 1);
  assert.deepEqual(JSON.parse(rec[0].payload).params, ['₹588.82', '500', '500']);
});

test('low credits notice goes once a day when the balance drops under 20', async () => {
  const t = setup();
  const { orgId } = await employerWithLiveJob(t, EMP);
  await person(t, EMP)('Hi');
  t.svc.wallet.grant(orgId, 'paid', 80, { source: 'test', actor: 't' });
  t.svc.wallet.reserve(orgId, 'ai_interview_text', { idemKey: 'k1', actor: 't' });
  await t.agents();
  assert.equal(tpl(t, EMP, 'resumix_low_credits').length, 0, '41 left, no notice');
  t.svc.wallet.reserve(orgId, 'ai_interview_text', { idemKey: 'k2', actor: 't' });
  t.svc.wallet.reserve(orgId, 'card_unlock', { idemKey: 'k3', actor: 't', creditsPerUnit: 5 });
  await t.agents();
  const m = tpl(t, EMP, 'resumix_low_credits');
  assert.equal(m.length, 1);
  assert.deepEqual(JSON.parse(m[0].payload).params, ['2']);
  assert.deepEqual(ids(m[0]), ['pay:packs', 'pay:balance']);
  t.svc.wallet.reserve(orgId, 'ai_screen', { idemKey: 'k4', actor: 't' });
  await t.agents();
  assert.equal(tpl(t, EMP, 'resumix_low_credits').length, 1, 'once a day');
});

test('business verified and needs-more notices reach the owner', async () => {
  const t = setup();
  const emp = await t.signIn(EMP, 'employer', 'Priya Stores');
  const admin = await t.signIn(ADMIN_PHONE, 'employer', 'Founder');
  await person(t, EMP)('Hi');
  await t.call('PUT', '/api/employer/org', { name: 'Priya Stores', city: 'Chennai', gstin: '33AABCU9603R1ZM' }, emp);
  await t.agents();
  let ap = (await t.call('GET', '/api/admin/approvals', undefined, admin)).data.approvals.find((a: any) => a.kind === 'org_verification');
  const more = await t.call('POST', `/api/admin/approvals/${ap.id}`, { approve: false, needs_more: true, note: 'Shop licence photo' }, admin);
  assert.equal(more.status, 200, JSON.stringify(more.data));
  assert.equal(t.db.get<any>('SELECT verification FROM organisations').verification, 'pending');
  const nm = tpl(t, EMP, 'resumix_verification_needs_more');
  assert.deepEqual(JSON.parse(nm[0].payload).params, ['Priya Stores']);
  assert.match(await person(t, EMP)('Send again', 'verify:again'), /Shop licence photo/);
  // Sending the document again, later, puts it back in the queue.
  t.clock.t += 5 * MIN;
  await t.call('PUT', '/api/employer/org', { name: 'Priya Stores', city: 'Chennai', gstin: '33AABCU9603R1ZM', registration_note: 'Shop licence 1234' }, emp);
  await t.agents();
  ap = (await t.call('GET', '/api/admin/approvals', undefined, admin)).data.approvals.find((a: any) => a.kind === 'org_verification');
  assert.ok(ap, 'new review');
  await t.call('POST', `/api/admin/approvals/${ap.id}`, { approve: true }, admin);
  const v = tpl(t, EMP, 'resumix_employer_verified');
  assert.equal(v.length, 1);
  assert.deepEqual(ids(v[0]), ['emp:newjob']);
});

test('employer pauses, resumes and closes a job from the cards list', async () => {
  const t = setup();
  const { jobId } = await employerWithLiveJob(t, EMP);
  const emp = person(t, EMP, 'Priya');
  await emp('Hi');
  await candidate(t, '919833300002', 'Bala');
  await emp('See', `emp:cards:${jobId}`);
  assert.equal(ids(lastOut(t, EMP)).at(-1), `emp:job:${jobId}`);
  await emp('Manage', `emp:job:${jobId}`);
  assert.deepEqual(ids(lastOut(t, EMP)), [`emp:cards:${jobId}`, `emp:pause:${jobId}`, `emp:close:${jobId}`]);
  await emp('Pause', `emp:pause:${jobId}`);
  assert.equal(t.db.get<any>('SELECT status FROM jobs WHERE id = ?', jobId).status, 'paused');
  await emp('Resume', `emp:resume:${jobId}`);
  assert.equal(t.db.get<any>('SELECT status FROM jobs WHERE id = ?', jobId).status, 'live');
  assert.match(await emp('Close', `emp:close:${jobId}`), /Close Billing executive/);
  assert.equal(t.db.get<any>('SELECT status FROM jobs WHERE id = ?', jobId).status, 'live', 'asks first');
  await emp('Yes', `emp:close_ok:${jobId}`);
  assert.equal(t.db.get<any>('SELECT status FROM jobs WHERE id = ?', jobId).status, 'closed');
  // Another employer cannot touch it.
  t.clock.t += 2 * MIN;
  await employerWithLiveJob(t, '919800000002');
  assert.match(await person(t, '919800000002')('x', `emp:pause:${jobId}`), /not found/i);
});

test('book all top candidates: pick a window, see one quote, book them all', async () => {
  const t = setup();
  const { jobId, orgId } = await employerWithLiveJob(t, EMP);
  const emp = person(t, EMP, 'Priya');
  await emp('Hi');
  for (const [i, n] of ['Asha', 'Bala', 'Chitra'].entries()) await candidate(t, `91983330001${i}`, n);
  await emp('See', `emp:cards:${jobId}`);
  assert.ok(ids(lastOut(t, EMP)).includes(`emp:bookall:${jobId}`));
  await emp('Book all', `emp:bookall:${jobId}`);
  const win = ids(lastOut(t, EMP));
  assert.ok(win[0].startsWith(`bookallwin:${jobId}:`), win.join());
  const q = await emp('Tomorrow 11', win[0]);
  assert.match(q, /3 interviews/);
  assert.match(q, /free/i);
  assert.equal(t.db.all('SELECT * FROM interviews').length, 0, 'quote first');
  await emp('Yes', `emp:bookall_ok:${jobId}`);
  assert.equal(t.db.all(`SELECT * FROM interviews WHERE status = 'booked'`).length, 3);
  assert.equal(t.db.all(`SELECT * FROM messages WHERE template = 'resumix_interview_booked'`).length, 3);
  assert.deepEqual(t.svc.wallet.reconcile(), []);
  void orgId;
});

test('result nudge asks the employer, Hired sends the offer, candidate accepts, employer rates', async () => {
  const t = setup();
  const { iv, app, cand, emp } = await interviewed(t);
  t.clock.t = iv.starts_at + 2 * DAY + MIN;
  await emp('Hi');
  await t.agents();
  const ask = outs(t, EMP).find((m: any) => /How did/.test(m.body));
  assert.ok(ask, 'employer asked for the result');
  assert.deepEqual(ids(ask), [`res:${iv.id}:hired`, `res:${iv.id}:not_selected`, `res:${iv.id}:no_show`]);
  await emp('Hired', `res:${iv.id}:hired`);
  assert.equal(t.db.get<any>('SELECT status FROM applications WHERE id = ?', app.id).status, 'hired');
  const offer = t.db.get<any>('SELECT * FROM offers WHERE application_id = ?', app.id);
  assert.equal(offer.status, 'draft');
  assert.deepEqual(ids(lastOut(t, EMP)), [`offer:date:${offer.id}:tomorrow`, `offer:date:${offer.id}:monday`, `offer:date:${offer.id}:tbd`]);
  await emp('Tomorrow', `offer:date:${offer.id}:tomorrow`);
  const sent = tpl(t, '919833300001', 'resumix_offer_confirm');
  assert.equal(sent.length, 1);
  const p = JSON.parse(sent[0].payload);
  assert.deepEqual(p.params.slice(0, 2), ['Priya Stores', 'Billing executive']);
  assert.deepEqual(p.buttonIds, [`offer:accept:${offer.id}`, `offer:decline:${offer.id}`]);
  assert.equal(tpl(t, '919833300001', 'resumix_result_selected').length, 0, 'the offer replaces the selected message');
  assert.deepEqual(ids(lastOut(t, EMP)).slice(0, 2), [`rate:${iv.id}:5`, `rate:${iv.id}:4`]);
  await emp('5 stars', `rate:${iv.id}:5`);
  assert.equal(t.db.get<any>('SELECT stars FROM ratings WHERE interview_id = ?', iv.id).stars, 5);
  assert.match(await cand('Accept', `offer:accept:${offer.id}`), /Congratulations/);
  assert.equal(t.db.get<any>('SELECT status FROM offers WHERE id = ?', offer.id).status, 'accepted');
  assert.match(lastOut(t, EMP).body, /accepted/);
  await t.clock.t; await t.agents();
  assert.equal(tpl(t, '919833300001', 'resumix_offer_confirm').length, 1, 'not sent twice');
  assert.deepEqual(t.svc.wallet.reconcile(), []);
});

test('hired on the web sends the offer after 10 minutes; a decline reopens the search', async () => {
  const t = setup();
  const { iv, app, cand, token } = await interviewed(t);
  t.clock.t = iv.starts_at + 10 * MIN;
  const out = await t.call('POST', `/api/employer/interviews/${iv.id}/outcome`, { outcome: 'hired' }, token);
  assert.equal(out.status, 200, JSON.stringify(out.data));
  await t.agents();
  assert.equal(tpl(t, '919833300001', 'resumix_offer_confirm').length, 0, 'waits for a start date');
  t.clock.t += 11 * MIN;
  await t.agents();
  const sent = tpl(t, '919833300001', 'resumix_offer_confirm');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /date they will confirm/);
  const offer = t.db.get<any>('SELECT * FROM offers WHERE application_id = ?', app.id);
  assert.match(await cand('Decline', `offer:decline:${offer.id}`), /employer/i);
  assert.equal(t.db.get<any>('SELECT status FROM offers WHERE id = ?', offer.id).status, 'declined');
  assert.deepEqual(ids(lastOut(t, EMP)), [`emp:cards:${app.job_id}`]);
  // Someone else cannot answer this offer.
  const other = person(t, '919833300099');
  await other('Hi');
  assert.match(await other('x', `offer:accept:${offer.id}`), /Sorry|not found/i);
});
