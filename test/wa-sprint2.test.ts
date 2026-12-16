// Sprint 2 of the WhatsApp bot: job seekers finish everything in chat. Interview confirm, can't
// make it, change time and cancel; interview details; see, apply, save and skip a job; matching v1
// and job alerts; finish-screen nudge; MY DATA.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, employerWithLiveJob, ADMIN_PHONE } from './helpers.ts';
import { handleInbound } from '../src/whatsapp/bot.ts';
import { matchScore } from '../src/domain/matching.ts';
import { addSlots, bookForCandidate, inviteAiInterview } from '../src/domain/hiring.ts';
import { setConsent } from '../src/domain/accounts.ts';
import { DAY, HOUR, MIN } from '../src/lib/time.ts';

type T = ReturnType<typeof setup>;
const EMP = '919800000001';
const outs = (t: T, phone: string) => t.db.all<any>(`SELECT * FROM messages WHERE phone = ? AND direction = 'out' ORDER BY rowid`, phone);
const lastOut = (t: T, phone: string) => outs(t, phone).at(-1);
const acct = (t: T, phone: string) => t.db.get<any>('SELECT * FROM accounts WHERE phone = ?', phone);

function person(t: T, phone: string, name?: string) {
  return async (text: string, actionId?: string) => {
    t.svc.wa.recordInbound(phone, null, actionId ? 'button' : 'text', text, null, null);
    return (await handleInbound(t.svc, { phone, name, kind: actionId ? 'button' : 'text', text, actionId })).join('\n');
  };
}

async function candidate(t: T, phone: string, name: string, skills = 'Billing, Tally, Excel', apply = true) {
  const say = person(t, phone, name);
  await say('Hi');
  await say('Find a job');
  await say(name);
  await say('Chennai, Velachery');
  await say(skills);
  await say('SKIP');
  if (apply) await say('1');
  return say;
}

/** Employer with a live job, a candidate who applied, and an interview booked tomorrow 11 AM with a spare slot at 12. */
async function booked(t: T) {
  const { jobId } = await employerWithLiveJob(t, EMP);
  const say = await candidate(t, '919833300001', 'Anand Kumar');
  const app = t.db.get<any>(`SELECT * FROM applications WHERE job_id = ?`, jobId);
  const emp = acct(t, EMP);
  const start = t.clock.t + DAY + HOUR;
  addSlots(t.svc, emp, jobId, [{ starts_at: start, duration_min: 30 }, { starts_at: start + HOUR, duration_min: 30 }, { starts_at: start + 2 * HOUR, duration_min: 30 }]);
  const slots = t.db.all<any>('SELECT * FROM slots WHERE job_id = ? ORDER BY starts_at', jobId);
  const iv = await bookForCandidate(t.svc, emp, app.id, slots[0].id);
  return { jobId, app, iv, slots, say, emp };
}

test('matching v1 scores skills 50, city 15, area 5, salary 15 and experience 15', () => {
  const job = { skills: '["billing","tally","excel"]', city: 'Chennai', area: 'Velachery', salary_min: 15000, salary_max: 20000, min_years: 1 };
  assert.equal(matchScore(job, { skills: '["Billing","Tally"]', city: 'chennai', area: 'Velachery', expected_salary: 18000, years_exp: 2 }), 83);
  assert.equal(matchScore(job, { skills: '["cooking"]', city: 'Madurai', area: null, expected_salary: 50000, years_exp: 0 }), 0);
  assert.equal(matchScore(job, { skills: '["billing","tally","excel"]', city: 'Chennai', area: null, expected_salary: null, years_exp: null }), 95, 'unknown salary and experience count as a fit');
});

test("I'm ready confirms the interview and tells the employer", async () => {
  const t = setup();
  const { iv, app, say } = await booked(t);
  assert.match(await say("I'm ready", `iv:ready:${iv.id}`), /see you/i);
  assert.ok(t.db.get<any>('SELECT confirmed_at FROM interviews WHERE id = ?', iv.id).confirmed_at);
  const m = lastOut(t, EMP);
  assert.equal(m.template, 'resumix_candidate_confirmed');
  const p = JSON.parse(m.payload);
  assert.deepEqual(p.params.slice(0, 2), ['Anand K.', 'Billing executive']);
  assert.equal(p.buttonIds[0], `card:open:${app.id}`);
});

test("can't make it frees the slot, returns the credits and lets the employer book again", async () => {
  const t = setup();
  const { iv, app, slots, say, emp } = await booked(t);
  assert.match(await say("I can't make it", `iv:cant:${iv.id}`), /told/i);
  assert.equal(t.db.get<any>('SELECT status FROM interviews WHERE id = ?', iv.id).status, 'cancelled');
  assert.equal(t.db.get<any>('SELECT booked FROM slots WHERE id = ?', slots[0].id).booked, 0);
  assert.equal(t.db.get<any>('SELECT status FROM applications WHERE id = ?', app.id).status, 'shortlisted');
  const m = lastOut(t, EMP);
  assert.equal(m.template, 'resumix_candidate_cant_make_it');
  assert.equal(JSON.parse(m.payload).buttonIds[0], `card:book:${app.id}`);
  const again = await bookForCandidate(t.svc, emp, app.id, slots[1].id);
  assert.equal(t.db.get<any>('SELECT status FROM interviews WHERE id = ?', again.id).status, 'booked');
  assert.deepEqual(t.svc.wallet.reconcile(), []);
});

test('change time moves the interview twice at most, and cancel works from chat', async () => {
  const t = setup();
  const { iv, slots, say } = await booked(t);
  await say('Change time', `iv:change:${iv.id}`);
  const ids = JSON.parse(lastOut(t, '919833300001').payload).buttons.map((b: any) => b.id);
  assert.deepEqual(ids, [`iv:move:${iv.id}:${slots[1].id}`, `iv:move:${iv.id}:${slots[2].id}`, `iv:cancel:${iv.id}`]);
  await say('12:00 PM', `iv:move:${iv.id}:${slots[1].id}`);
  const moved = t.db.get<any>('SELECT * FROM interviews WHERE id = ?', iv.id);
  assert.equal(moved.slot_id, slots[1].id);
  assert.equal(moved.reschedule_count, 1);
  assert.equal(t.db.get<any>('SELECT booked FROM slots WHERE id = ?', slots[0].id).booked, 0);
  assert.equal(outs(t, '919833300001').filter((m: any) => m.template === 'resumix_interview_booked').length, 2, 'new time sent');
  await say('x', `iv:move:${iv.id}:${slots[2].id}`);
  assert.match(await say('x', `iv:move:${iv.id}:${slots[0].id}`), /PERSON/);
  assert.equal(t.db.get<any>('SELECT reschedule_count FROM interviews WHERE id = ?', iv.id).reschedule_count, 2);
  assert.match(await say('Cancel interview', `iv:cancel:${iv.id}`), /cancelled/i);
  assert.equal(t.db.get<any>('SELECT status FROM interviews WHERE id = ?', iv.id).status, 'cancelled');
  assert.deepEqual(t.svc.wallet.reconcile(), []);
});

test('another candidate cannot move or cancel an interview by its id', async () => {
  const t = setup();
  const { iv, slots } = await booked(t);
  const other = await candidate(t, '919833300009', 'Other Person', 'cooking', false);
  assert.match(await other('x', `iv:cancel:${iv.id}`), /not found/i);
  assert.match(await other('x', `iv:move:${iv.id}:${slots[1].id}`), /not found/i);
  assert.equal(t.db.get<any>('SELECT status FROM interviews WHERE id = ?', iv.id).status, 'booked');
});

test('interview details go out two hours before', async () => {
  const t = setup();
  const { iv } = await booked(t);
  t.clock.t = iv.starts_at - 2 * HOUR + MIN;
  await t.agents();
  const m = t.db.get<any>(`SELECT * FROM messages WHERE template = 'resumix_interview_details'`);
  assert.ok(m, 'details message queued');
  const p = JSON.parse(m.payload);
  assert.deepEqual(p.params.slice(0, 2), ['Billing executive', 'Priya Stores']);
  assert.deepEqual(p.buttonIds, [`iv:change:${iv.id}`]);
});

test('job seeker sees a job, saves it, skips it and applies from buttons', async () => {
  const t = setup();
  const { jobId } = await employerWithLiveJob(t, EMP);
  const say = await candidate(t, '919833300002', 'Bala', 'Billing, Tally', false);
  const seen = await say('See job', `job:see:${jobId}`);
  assert.match(seen, /Billing executive/);
  assert.doesNotMatch(seen, /score|match \d/i, 'no AI score for job seekers');
  assert.deepEqual(JSON.parse(lastOut(t, '919833300002').payload).buttons.map((b: any) => b.id), [`job:apply:${jobId}`, `job:save:${jobId}`, `job:skip:${jobId}`]);
  await say('Save', `job:save:${jobId}`);
  await say('Save', `job:save:${jobId}`);
  assert.equal(t.db.all('SELECT * FROM saved_jobs').length, 1);
  assert.match(await say('SAVED'), /Billing executive/);
  await say('Not interested', `job:skip:${jobId}`);
  assert.ok(t.db.get<any>('SELECT dismissed_at FROM job_matches WHERE job_id = ?', jobId).dismissed_at);
  assert.match(await say('Apply', `job:apply:${jobId}`), /Applied/);
  assert.equal(t.db.get<any>('SELECT source FROM applications WHERE job_id = ?', jobId).source, 'whatsapp');
});

test('job alerts go only to good matches who opted in, once a day, after the founder approves', async () => {
  const t = setup();
  // Candidates exist before the job goes live.
  await candidate(t, '919833300003', 'Good Match', 'Billing, Tally, Excel', false);
  await candidate(t, '919833300004', 'Weak Match', 'Cooking', false);
  await candidate(t, '919833300005', 'No Consent', 'Billing, Tally, Excel', false);
  for (const p of ['919833300003', '919833300004']) setConsent(t.svc, acct(t, p).id, 'marketing', true);
  const { jobId, admin, orgId } = await employerWithLiveJob(t, EMP);
  t.svc.wallet.grant(orgId, 'paid', 200, { source: 'test', actor: 't' }); // second job post is paid
  t.clock.t += 6 * MIN;
  await t.agents();
  const ap = (await t.call('GET', '/api/admin/approvals', undefined, admin)).data.approvals.find((a: any) => a.kind === 'outreach_send');
  assert.ok(ap, 'alert waits for the founder');
  assert.deepEqual(ap.payload.account_ids, [acct(t, '919833300003').id]);
  await t.call('POST', `/api/admin/approvals/${ap.id}`, { approve: true }, admin);
  const m = lastOut(t, '919833300003');
  assert.equal(m.template, 'resumix_new_job_match');
  assert.deepEqual(JSON.parse(m.payload).buttonIds, [`job:see:${jobId}`, 'alerts:stop']);
  assert.ok(t.db.get<any>('SELECT alerted_at FROM job_matches WHERE job_id = ? AND account_id = ?', jobId, acct(t, '919833300003').id).alerted_at);
  // A second job the same day: the same person is not alerted again.
  const job2 = await t.call('POST', '/api/employer/jobs', { title: 'Cashier', city: 'Chennai', salary_min: 15000, salary_max: 18000, skills: ['billing', 'tally'], description: 'Cashier at our Anna Nagar store, day shift.' }, (await t.signIn(EMP, 'employer')));
  assert.equal(job2.status, 201, JSON.stringify(job2.data));
  await t.agents();
  t.clock.t += 6 * MIN;
  await t.agents();
  const ap2 = (await t.call('GET', '/api/admin/approvals', undefined, admin)).data.approvals.filter((a: any) => a.kind === 'outreach_send' && a.status === 'pending');
  assert.equal(ap2.length, 0, 'nobody left to alert today');
  void ADMIN_PHONE;
});

test('finish-screen nudge after a day, and the buttons start or decline it', async () => {
  const t = setup();
  const { jobId, orgId } = await employerWithLiveJob(t, EMP);
  t.svc.wallet.grant(orgId, 'paid', 100, { source: 'test', actor: 't' });
  const say = await candidate(t, '919833300006', 'Chitra');
  const app = t.db.get<any>('SELECT * FROM applications WHERE job_id = ?', jobId);
  const ai = await inviteAiInterview(t.svc, acct(t, EMP), app.id);
  t.clock.t += DAY + MIN;
  await t.agents();
  const nudge = t.db.get<any>(`SELECT * FROM messages WHERE template = 'resumix_finish_screen'`);
  assert.ok(nudge);
  assert.deepEqual(JSON.parse(nudge.payload).buttonIds, [`ai:start:${ai.id}`, `ai:decline:${ai.id}`]);
  assert.match(await say('Start screen', `ai:start:${ai.id}`), new RegExp(`/app#/ai/${ai.id}`));
  assert.match(await say('Not interested', `ai:decline:${ai.id}`), /employer/i);
  assert.equal(t.db.get<any>('SELECT status FROM ai_interviews WHERE id = ?', ai.id).status, 'abandoned');
  assert.deepEqual(t.svc.wallet.reconcile(), []);
});

test('MY DATA says what Resumix holds and how to download or delete it', async () => {
  const t = setup();
  await employerWithLiveJob(t, EMP);
  const say = await candidate(t, '919833300007', 'Devi');
  const r = await say('MY DATA');
  assert.match(r, /1 application/);
  assert.match(r, /DELETE MY DATA/);
});
