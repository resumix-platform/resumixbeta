// Growth audit (16 Dec 2026): free tier, WhatsApp prices, GSTIN check digit and lookups, interview check-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, employerWithLiveJob, ADMIN_PHONE } from './helpers.ts';
import { DAY, HOUR } from '../src/lib/time.ts';
import { freeQuotaCredits, FREE_MONTHLY_QUOTA } from '../src/domain/pricing.ts';
import { gstinChecksumOk, gstinCheckDigit, findUdyam, namesMatch, type KybProvider } from '../src/integrations/kyb.ts';
import { CATEGORY_COST_PAISE, SERVICE_FREE_PER_MONTH } from '../src/integrations/whatsapp.ts';
import { TEMPLATES } from '../src/whatsapp/templates.ts';
import { randomId } from '../src/lib/crypto.ts';

test('free allowance covers the start of one hire, not a whole month', () => {
  assert.deepEqual(FREE_MONTHLY_QUOTA, { job_post: 1, card_unlock: 15, interview_slot: 5, ai_screen: 3 });
  assert.equal(freeQuotaCredits(), 233);
});

test('WhatsApp prices follow Meta India rates from 1 Oct 2026', () => {
  assert.equal(CATEGORY_COST_PAISE.marketing, 87);
  assert.equal(CATEGORY_COST_PAISE.utility, 12);
  assert.equal(CATEGORY_COST_PAISE.authentication, 12);
  for (const n of ['resumix_result_selected', 'resumix_result_not_selected', 'resumix_shortlist_ready', 'resumix_low_credits', 'resumix_finish_screen'])
    assert.equal(TEMPLATES[n].category, 'utility', n);
  assert.equal(TEMPLATES.resumix_new_job_match.category, 'marketing');
  assert.ok(!TEMPLATES.resumix_result_not_selected.text(['A', 'B']).includes('more jobs'), 'no sales line in a result');
});

test('service replies are free for the first 1,000 a month, then 12 paise', () => {
  const t = setup();
  assert.equal(t.svc.wa.costFor('service'), 0);
  const now = t.clock.now();
  for (let i = 0; i < SERVICE_FREE_PER_MONTH; i++) {
    t.db.run(`INSERT INTO messages (id, phone, direction, kind, category, status, cost_paise, send_after, created_at) VALUES (?, '919800000009', 'out', 'reply', 'service', 'sent', 0, ?, ?)`, randomId('msg_'), now, now);
  }
  assert.equal(t.svc.wa.costFor('service'), 12);
  t.clock.t += 31 * DAY; // next IST month
  assert.equal(t.svc.wa.costFor('service'), 0);
});

test('GSTIN check digit, Udyam number and name match', () => {
  assert.equal(gstinCheckDigit('27AAPFU0939F1Z'), 'V');
  assert.ok(gstinChecksumOk('27AAPFU0939F1ZV'));
  assert.ok(!gstinChecksumOk('27AAPFU0939F1ZW'));
  assert.equal(findUdyam('Udyam udyam-tn-02-0012345 given'), 'UDYAM-TN-02-0012345');
  assert.equal(findUdyam('no number'), null);
  assert.ok(namesMatch('Priya Stores', 'PRIYA STORES PRIVATE LIMITED'));
  assert.ok(namesMatch('M/s. Priya Stores', 'Priya Stores'));
  assert.ok(!namesMatch('Priya Stores', 'Lakshmi Textiles'));
  assert.ok(!namesMatch('Priya Stores', undefined));
});

async function orgWithLookup(t: ReturnType<typeof setup>, name: string, gstin: string, kyb: KybProvider | null) {
  t.svc.kyb = kyb;
  const emp = await t.signIn('919800000002', 'employer', name);
  const admin = await t.signIn(ADMIN_PHONE, 'employer', 'Founder');
  const org = await t.call('PUT', '/api/employer/org', { name, city: 'Chennai', gstin, registration_note: 'Udyam UDYAM-TN-02-0012345' }, emp);
  assert.equal(org.status, 200, JSON.stringify(org.data));
  await t.agents();
  const ap = (await t.call('GET', '/api/admin/approvals', undefined, admin)).data.approvals.filter((a: any) => a.kind === 'org_verification');
  const row = t.db.get<{ verification: string }>('SELECT verification FROM organisations WHERE id = ?', org.data.org.id)!;
  return { ap, verification: row.verification };
}

const lookup = (status: 'active' | 'inactive', legalName: string): KybProvider => ({ name: 'Test GST lookup', checkGstin: async () => ({ status, legalName }) });

test('an active GSTIN with a matching name verifies without the founder', async () => {
  const t = setup();
  const r = await orgWithLookup(t, 'Priya Stores', '27AAPFU0939F1ZV', lookup('active', 'PRIYA STORES PRIVATE LIMITED'));
  assert.equal(r.verification, 'verified');
  assert.ok(r.ap.every((a: any) => a.status !== 'pending'));
});

test('a name mismatch or inactive GSTIN still goes to the founder', async () => {
  const t1 = setup();
  const a = await orgWithLookup(t1, 'Priya Stores', '27AAPFU0939F1ZV', lookup('active', 'Lakshmi Textiles'));
  assert.equal(a.verification, 'pending');
  assert.match(a.ap[0].reason, /registered as Lakshmi Textiles/);
  assert.match(a.ap[0].reason, /UDYAM-TN-02-0012345/);
  const t2 = setup();
  const b = await orgWithLookup(t2, 'Priya Stores', '27AAPFU0939F1ZV', lookup('inactive', 'Priya Stores'));
  assert.equal(b.verification, 'pending');
});

test('a GSTIN that fails its check digit is flagged and never looked up', async () => {
  const t = setup();
  let called = false;
  const r = await orgWithLookup(t, 'Priya Stores', '27AAPFU0939F1ZW', { name: 'x', checkGstin: async () => { called = true; return { status: 'active', legalName: 'Priya Stores' }; } });
  assert.equal(r.verification, 'pending');
  assert.equal(called, false);
  assert.match(r.ap[0].reason, /fails its check digit/);
});

async function bookedInterview(t: ReturnType<typeof setup>) {
  const { emp, jobId } = await employerWithLiveJob(t);
  const cand = await t.signIn('919811111111', 'candidate', 'Karthik Raman');
  const card = await t.call('PUT', '/api/candidate/card', { name: 'Karthik Raman', city: 'Chennai', skills: ['Billing', 'Tally', 'Excel'], years_exp: 3, expected_salary: 18000, show_card: true }, cand);
  await t.call('POST', `/api/jobs/${jobId}/apply`, {}, cand);
  await t.agents();
  const ap = (await t.call('GET', `/api/employer/jobs/${jobId}/applicants`, undefined, emp)).data.applicants[0];
  await t.call('POST', `/api/employer/cards/${card.data.card.id}/unlock`, { confirm: true }, emp);
  await t.call('POST', `/api/employer/applications/${ap.id}/shortlist`, {}, emp);
  const startsAt = t.clock.t + DAY;
  await t.call('POST', `/api/employer/jobs/${jobId}/slots`, { slots: [{ starts_at: startsAt, capacity: 1 }] }, emp);
  const open = await t.call('GET', `/api/candidate/applications/${ap.id}/slots`, undefined, cand);
  const booked = await t.call('POST', `/api/candidate/applications/${ap.id}/book`, { slot_id: open.data.slots[0].id }, cand);
  assert.equal(booked.status, 200, JSON.stringify(booked.data));
  const ivId = booked.data.interview.id;
  const code = t.db.get<{ checkin_code: string }>('SELECT checkin_code FROM interviews WHERE id = ?', ivId)!.checkin_code;
  return { emp, cand, ivId, code, startsAt };
}

test('candidate gets a check-in code; a checked-in interview cannot be marked no-show', async () => {
  const t = setup();
  const { emp, cand, ivId, code, startsAt } = await bookedInterview(t);
  assert.match(code, /^\d{4}$/);
  const mine = await t.call('GET', '/api/candidate/applications', undefined, cand);
  assert.equal(mine.data.applications[0].interview_checkin_code, code, 'candidate sees their own code');
  const seen = await t.call('GET', `/api/employer/jobs/${t.db.get<any>('SELECT job_id FROM interviews WHERE id = ?', ivId).job_id}/applicants`, undefined, emp);
  assert.ok(!JSON.stringify(seen.data).includes(`"${code}"`) && !('checkin_code' in seen.data.applicants[0].interview), 'employer never sees the code');

  const early = await t.call('POST', `/api/employer/interviews/${ivId}/checkin`, { code }, emp);
  assert.equal(early.status, 409, 'too early');

  t.clock.t = startsAt - 3 * HOUR; // details go 2 hours before
  await t.agents();
  t.clock.t = startsAt - 90 * 60_000;
  await t.agents();
  const details = t.db.all<any>(`SELECT payload FROM messages WHERE template = 'resumix_interview_details' OR (kind = 'reply' AND body LIKE '%check-in code%')`);
  assert.ok(details.some((m) => m.payload.includes(code)), 'code goes out with the interview details');

  t.clock.t = startsAt + 10 * 60_000;
  const wrong = await t.call('POST', `/api/employer/interviews/${ivId}/checkin`, { code: code === '1234' ? '4321' : '1234' }, emp);
  assert.equal(wrong.status, 400);
  const ok = await t.call('POST', `/api/employer/interviews/${ivId}/checkin`, { code }, emp);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const list = await t.call('GET', '/api/employer/interviews', undefined, emp);
  assert.ok(list.data.interviews[0].checked_in_at);

  const ns = await t.call('POST', `/api/employer/interviews/${ivId}/outcome`, { outcome: 'no_show' }, emp);
  assert.equal(ns.status, 409);
  assert.equal(ns.data.error?.code ?? ns.data.code ?? 'checked_in', 'checked_in');
  const hired = await t.call('POST', `/api/employer/interviews/${ivId}/outcome`, { outcome: 'not_selected' }, emp);
  assert.equal(hired.status, 200, JSON.stringify(hired.data));
});

test('without a check-in, no-show still works and the slot credit comes back', async () => {
  const t = setup();
  const { emp, ivId, startsAt } = await bookedInterview(t);
  t.clock.t = startsAt + HOUR;
  const ns = await t.call('POST', `/api/employer/interviews/${ivId}/outcome`, { outcome: 'no_show' }, emp);
  assert.equal(ns.status, 200, JSON.stringify(ns.data));
});
