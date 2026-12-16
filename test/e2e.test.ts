// End-to-end: the whole hiring loop through the HTTP API, agents included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, employerWithLiveJob, ADMIN_PHONE } from './helpers.ts';
import { DAY, HOUR } from '../src/lib/time.ts';

test('sign-in needs the CSRF header for cookie requests', async () => {
  const t = setup();
  const res = await t.app(new Request('http://test/api/auth/otp', { method: 'POST', body: '{"phone":"9876543210"}' }));
  assert.equal(res.status, 403);
});

test('wrong OTP is refused and locks after 5 tries', async () => {
  const t = setup();
  await t.call('POST', '/api/auth/otp', { phone: '9876543210' });
  for (let i = 0; i < 5; i++) {
    const r = await t.call('POST', '/api/auth/verify', { phone: '9876543210', code: '000000' });
    assert.equal(r.status, 400);
  }
  const r = await t.call('POST', '/api/auth/verify', { phone: '9876543210', code: '000000' });
  assert.equal(r.status, 429);
});

test('full hiring loop: post, apply, screen, unlock, shortlist, book, hire', async () => {
  const t = setup();
  const { emp, admin, orgId, jobId } = await employerWithLiveJob(t);
  const job = await t.call('GET', `/api/jobs/${jobId}`);
  assert.equal(job.data.job.status, 'live', 'job goes live after verification and checks');

  const cand = await t.signIn('919811111111', 'candidate', 'Karthik Raman');
  const card = await t.call('PUT', '/api/candidate/card', { name: 'Karthik Raman', city: 'Chennai', skills: ['Billing', 'Tally', 'Excel'], years_exp: 3, expected_salary: 18000, show_card: true }, cand);
  assert.equal(card.status, 200, JSON.stringify(card.data));
  const cardId = card.data.card.id;

  const list = await t.call('GET', '/api/jobs?city=Chennai');
  assert.ok(list.data.jobs.some((j: any) => j.id === jobId));

  const applied = await t.call('POST', `/api/jobs/${jobId}/apply`, {}, cand);
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  const again = await t.call('POST', `/api/jobs/${jobId}/apply`, {}, cand);
  assert.equal(again.data.already, true, 'applying twice returns the same application');
  await t.agents();

  // Public card never shows score, phone or salary.
  const pub = await t.call('GET', `/api/cards/${cardId}`);
  const pubText = JSON.stringify(pub.data);
  assert.ok(!pubText.includes('919811111111') && !pubText.includes('18000') && !pubText.includes('score'), pubText);

  const apps = await t.call('GET', `/api/employer/jobs/${jobId}/applicants`, undefined, emp);
  assert.equal(apps.status, 200, JSON.stringify(apps.data));
  const ap = apps.data.applicants[0];
  assert.equal(ap.screen_status, 'done');
  assert.ok(ap.ai_score > 50, 'good match scores well: ' + ap.ai_score);
  assert.equal(ap.ai_reasons.length, 3);
  assert.ok(!JSON.stringify(ap.card).includes('919811111111'), 'phone hidden before unlock');

  const q = await t.call('POST', `/api/employer/cards/${cardId}/unlock`, {}, emp);
  assert.equal(q.data.confirmed, false);
  assert.equal(q.data.quote.credits, 0, 'first unlocks come from the free allowance');
  const u1 = await t.call('POST', `/api/employer/cards/${cardId}/unlock`, { confirm: true }, emp);
  assert.equal(u1.status, 200, JSON.stringify(u1.data));
  await t.call('POST', `/api/employer/cards/${cardId}/unlock`, { confirm: true }, emp);
  const bal = await t.call('GET', '/api/employer/wallet', undefined, emp);
  assert.equal(bal.data.balance.quotas.card_unlock.used, 1, 'unlocking twice charges once');
  const full = await t.call('GET', `/api/employer/cards/${cardId}`, undefined, emp);
  assert.ok(JSON.stringify(full.data).includes('919811111111'), 'phone visible after unlock');

  const sl = await t.call('POST', `/api/employer/applications/${ap.id}/shortlist`, {}, emp);
  assert.equal(sl.status, 200, JSON.stringify(sl.data));
  const slots = await t.call('POST', `/api/employer/jobs/${jobId}/slots`, { slots: [{ starts_at: t.clock.t + DAY, capacity: 1 }] }, emp);
  assert.equal(slots.status, 200, JSON.stringify(slots.data));
  const open = await t.call('GET', `/api/candidate/applications/${ap.id}/slots`, undefined, cand);
  assert.equal(open.data.slots.length, 1);
  const booked = await t.call('POST', `/api/candidate/applications/${ap.id}/book`, { slot_id: open.data.slots[0].id }, cand);
  assert.equal(booked.status, 200, JSON.stringify(booked.data));
  const ivId = booked.data.interview.id;

  t.clock.t += DAY + 2 * HOUR;
  await t.agents();
  const out = await t.call('POST', `/api/employer/interviews/${ivId}/outcome`, { outcome: 'hired' }, emp);
  assert.equal(out.status, 200, JSON.stringify(out.data));
  const mine = await t.call('GET', '/api/candidate/applications', undefined, cand);
  assert.equal(mine.data.applications[0].status, 'hired');

  assert.deepEqual(t.svc.wallet.reconcile(), [], 'ledger matches credit lots');
  const msgs = await t.call('GET', '/api/admin/messages', undefined, admin);
  const templates = msgs.data.messages.map((m: any) => m.template).filter(Boolean);
  assert.ok(templates.includes('resumix_interview_booked'), 'interview booked template queued');
  const booking = msgs.data.messages.find((m: any) => m.template === 'resumix_interview_booked');
  assert.deepEqual(JSON.parse(booking.payload).params.slice(0, 2), ['Priya Stores', 'Billing executive'], 'employer, role, time order matches Meta');
  assert.ok(msgs.data.messages.every((m: any) => m.direction === 'in' || ['dry_run', 'queued', 'held'].includes(m.status)), 'nothing sent live in dry run');
  assert.equal(t.sent.length, 0, 'no network calls');
  void orgId;
});

test('scam job is held for review, not published', async () => {
  const t = setup();
  const { emp, admin, orgId } = await employerWithLiveJob(t);
  t.svc.wallet.grant(orgId, 'paid', 200, { source: 'test', actor: 't' }); // the free job post is used
  const bad = await t.call('POST', '/api/employer/jobs', {
    title: 'Data entry from home', city: 'Chennai', salary_min: 40000, salary_max: 90000, skills: ['typing'],
    description: 'Pay a registration fee of Rs 2000 to join. Call 9876543210 now.',
  }, emp);
  assert.equal(bad.status, 201, JSON.stringify(bad.data));
  await t.agents();
  const job = await t.call('GET', `/api/jobs/${bad.data.job.id}`);
  assert.notEqual(job.data.job?.status, 'live');
  const ap = await t.call('GET', '/api/admin/approvals', undefined, admin);
  assert.ok(ap.data.approvals.some((a: any) => a.kind === 'job_review'));
});

test('test-mode top-up grants credits once', async () => {
  const t = setup();
  const { emp, admin } = await employerWithLiveJob(t);
  const order = await t.call('POST', '/api/employer/wallet/topup', { pack: 'mini' }, emp);
  assert.equal(order.status, 200, JSON.stringify(order.data));
  const id = order.data.order_id;
  assert.ok(id.startsWith('test_order_'));
  const p1 = await t.call('POST', `/api/admin/payments/${id}/mark-paid`, {}, admin);
  const p2 = await t.call('POST', `/api/admin/payments/${id}/mark-paid`, {}, admin);
  assert.equal(p1.data.granted, true);
  assert.equal(p2.data.granted, false);
  const w = await t.call('GET', '/api/employer/wallet', undefined, emp);
  assert.equal(w.data.balance.buckets.paid, 500);
});

test('admin routes refuse non-admins', async () => {
  const t = setup();
  const user = await t.signIn('919822222222', 'candidate');
  const r = await t.call('GET', '/api/admin/overview', undefined, user);
  assert.equal(r.status, 403);
  const a = await t.signIn(ADMIN_PHONE, 'employer');
  const ok = await t.call('GET', '/api/admin/overview', undefined, a);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const ag = await t.call('GET', '/api/admin/agents', undefined, a);
  assert.ok(ag.data.agents.length >= 10);
});

test('account export and delete', async () => {
  const t = setup();
  const c = await t.signIn('919833333333', 'candidate', 'Meena');
  const ex = await t.call('GET', '/api/me/export', undefined, c);
  assert.equal(ex.status, 200);
  const del = await t.call('DELETE', '/api/me', { confirm: 'DELETE' }, c);
  assert.equal(del.status, 200, JSON.stringify(del.data));
  const meAfter = await t.call('GET', '/api/me', undefined, c);
  assert.equal(meAfter.data.account, null);
});
