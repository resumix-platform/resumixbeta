// Sprint 4 of the WhatsApp bot: colleges and agencies. The founder sets up a college or agency,
// students join their college, employers ask colleges for a campus drive, colleges approve and book
// a drive, placement and client reports, agency client workspaces with bulk screening, and partner
// payouts that wait for the founder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, employerWithLiveJob, ADMIN_PHONE } from './helpers.ts';
import { handleInbound } from '../src/whatsapp/bot.ts';
import { tick } from '../src/agents/runtime.ts';
import { AGENTS } from '../src/agents/team.ts';
import { DAY, MIN } from '../src/lib/time.ts';

type T = ReturnType<typeof setup>;
const EMP = '919800000001';
const COL = '919700000001';
const AGY = '919600000001';
const outs = (t: T, phone: string) => t.db.all<any>(`SELECT * FROM messages WHERE phone = ? AND direction = 'out' ORDER BY rowid`, phone);
const lastOut = (t: T, phone: string) => outs(t, phone).at(-1);
const tpl = (t: T, phone: string, name: string) => outs(t, phone).filter((m: any) => m.template === name);
// Buttons of a reply, or the button ids of a template (held or sent as a template).
const ids = (m: any) => { const p = JSON.parse(m.payload); return p.list ? p.list.rows.map((b: any) => b.id) : p.buttons.length ? p.buttons.map((b: any) => b.id) : p.buttonIds; };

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

async function adminToken(t: T) {
  const tok = await t.signIn(ADMIN_PHONE, 'employer', 'Founder');
  t.clock.t += 2 * MIN; // the next sign-in of the same number is after the 1 a minute OTP limit
  return tok;
}

async function college(t: T, admin: string) {
  const r = await t.call('POST', '/api/admin/orgs/setup', { kind: 'college', name: 'Anna College', city: 'Chennai', phone: COL, owner_name: 'Meena', departments: ['B.Com', 'BCA'] }, admin);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.org;
}

async function agency(t: T, admin: string, plan = 'starter', phone = AGY) {
  const r = await t.call('POST', '/api/admin/orgs/setup', { kind: 'agency', name: 'TopHire Agency', city: 'Chennai', phone, owner_name: 'Ravi', plan }, admin);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.org;
}

/** A live job in a client workspace with applicants whose free screen was skipped. */
function clientJob(t: T, wsId: string, title: string, cardPhones: string[]) {
  const now = t.clock.t;
  const jobId = `job_${title.replace(/\W/g, '').toLowerCase()}`;
  t.db.run(
    `INSERT INTO jobs (id, org_id, title, description, city, salary_min, salary_max, skills, status, created_at, live_at)
     VALUES (?, ?, ?, 'Client job', 'Chennai', 15000, 20000, '["billing","tally"]', 'live', ?, ?)`,
    jobId, wsId, title, now, now,
  );
  for (const p of cardPhones) {
    const a = t.db.get<any>('SELECT a.id, c.id AS card FROM accounts a JOIN cards c ON c.account_id = a.id WHERE a.phone = ?', p);
    t.db.run(
      `INSERT INTO applications (id, job_id, candidate_account_id, card_id, screen_status, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'skipped', 'applied', ?, ?)`,
      `app_${jobId}_${p.slice(-3)}`, jobId, a.id, a.card, now, now,
    );
  }
  return jobId;
}

test('founder sets up a college and an agency; plan limits on client workspaces', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const col = await college(t, admin);
  assert.equal(col.kind, 'college');
  assert.equal(col.verification, 'verified');
  assert.match(col.invite_code, /^[A-Z0-9]{6}$/);
  assert.equal(t.db.get<any>('SELECT type FROM accounts WHERE phone = ?', COL).type, 'college');
  assert.equal(t.db.get<any>('SELECT COUNT(*) AS n FROM departments WHERE org_id = ?', col.id).n, 2);
  const agy = await agency(t, admin);
  for (let i = 1; i <= 5; i++) {
    const w = await t.call('POST', `/api/admin/orgs/${agy.id}/workspaces`, { name: `Client ${i}`, city: 'Chennai' }, admin);
    assert.equal(w.status, 201, JSON.stringify(w.data));
  }
  const sixth = await t.call('POST', `/api/admin/orgs/${agy.id}/workspaces`, { name: 'Client 6', city: 'Chennai' }, admin);
  assert.equal(sixth.status, 409);
  assert.match(sixth.data.message, /5 client workspaces/);
  // A phone that already belongs to an employer cannot become a college.
  await t.signIn(EMP, 'employer', 'Priya');
  const clash = await t.call('POST', '/api/admin/orgs/setup', { kind: 'college', name: 'X', city: 'Chennai', phone: EMP, owner_name: 'X' }, admin);
  assert.equal(clash.status, 409);
  // Only admins can set up.
  const emp = await t.signIn('919800000009', 'employer', 'Other');
  assert.equal((await t.call('POST', '/api/admin/orgs/setup', { kind: 'college', name: 'Y', city: 'Chennai', phone: '919700000099', owner_name: 'Y' }, emp)).status, 403);
  // The college owner gets their own menu.
  await person(t, COL)('Hi');
  assert.deepEqual(ids(lastOut(t, COL)), ['college:depts', 'college:requests', 'college:report']);
});

test('students join their college by code and the college sees them by department', async () => {
  const t = setup();
  const col = await college(t, await adminToken(t));
  const stranger = person(t, '919833300009');
  assert.match(await stranger(`JOIN ${col.invite_code}`), /make your job seeker card first/i);
  const s1 = await candidate(t, '919833300001', 'Anand Kumar');
  assert.match(await s1('JOIN ZZZZZZ'), /no college with that code/i);
  await s1(`join ${col.invite_code.toLowerCase()}`);
  const depts = ids(lastOut(t, '919833300001'));
  assert.equal(depts.length, 2);
  assert.match(depts[0], /^campus:dept:/);
  assert.match(await s1('B.Com', depts[0]), /You are in Anna College, B\.Com/);
  const s2 = await candidate(t, '919833300002', 'Bala');
  await s2(`JOIN ${col.invite_code}`);
  await s2('BCA', ids(lastOut(t, '919833300002'))[1]);
  // Joining twice keeps one row and moves the department.
  await s1(`JOIN ${col.invite_code}`);
  await s1('BCA', ids(lastOut(t, '919833300001'))[1]);
  assert.equal(t.db.get<any>('SELECT COUNT(*) AS n FROM college_students WHERE org_id = ?', col.id).n, 2);

  const officer = person(t, COL, 'Meena');
  await officer('Hi');
  await officer('Students', 'college:depts');
  const m = lastOut(t, COL);
  const rows = JSON.parse(m.payload).list.rows;
  assert.deepEqual(rows.map((r: any) => r.title), ['B.Com (0)', 'BCA (2)']);
  const r = await officer('BCA', rows[1].id);
  assert.match(r, /Anand Kumar/);
  assert.match(r, /Bala/);
  // A tampered department id from someone else's college shows nothing.
  assert.match(await person(t, EMP)('x', rows[1].id), /not found/i);
});

test('employer asks a college for a campus drive; college approves and books a drive date', async () => {
  const t = setup();
  const admin = await adminToken(t);
  await college(t, admin);
  await employerWithLiveJob(t, EMP);
  const emp = person(t, EMP, 'Priya');
  const officer = person(t, COL, 'Meena');
  await officer('Hi');
  await emp('Hi');
  await emp('CAMPUS');
  const list = ids(lastOut(t, EMP));
  assert.equal(list.length, 1);
  assert.match(list[0], /^campus:ask:/);
  assert.match(await emp('Anna College', list[0]), /sent to Anna College/i);
  assert.match(await emp('Anna College', list[0]), /already asked/i);
  const req = t.db.get<any>('SELECT * FROM campus_requests');
  assert.equal(req.status, 'pending');
  const ask = tpl(t, COL, 'resumix_campus_employer_request');
  assert.equal(ask.length, 1);
  assert.deepEqual(JSON.parse(ask[0].payload).params, ['Priya Stores', 'Billing executive']);
  assert.deepEqual(ids(ask[0]), [`campus:approve:${req.id}`, `campus:reject:${req.id}`]);
  // The employer cannot approve their own request.
  assert.match(await emp('Approve', `campus:approve:${req.id}`), /not found/i);

  await officer('Approve', `campus:approve:${req.id}`);
  assert.equal(t.db.get<any>('SELECT status FROM campus_requests').status, 'approved');
  const dates = ids(lastOut(t, COL));
  assert.equal(dates.length, 3);
  assert.match(dates[0], new RegExp(`^drive:new:${req.id}:\\d{8}$`));
  assert.match(lastOut(t, EMP).body, /Anna College approved/);

  await officer('Mon 21 Dec', dates[0]);
  const drive = t.db.get<any>('SELECT * FROM drives');
  assert.equal(drive.drive_date, '2026-12-21');
  assert.match(await officer('again', dates[0]), /already booked/i);
  const alert = tpl(t, EMP, 'resumix_campus_drive');
  assert.equal(alert.length, 1);
  assert.deepEqual(JSON.parse(alert[0].payload).params, ['Anna College', 'Mon 21 Dec', '0']);
  assert.deepEqual(ids(alert[0]), [`drive:book:${drive.id}`, `drive:no:${drive.id}`]);
  await emp('Book slot', `drive:book:${drive.id}`);
  assert.equal(t.db.get<any>('SELECT status FROM drive_slots WHERE drive_id = ?', drive.id).status, 'booked');
  assert.match(lastOut(t, COL).body, /Priya Stores booked a slot in your drive on Mon 21 Dec/);
  // Someone else cannot book this drive.
  t.clock.t += 2 * MIN;
  await employerWithLiveJob(t, '919800000002');
  assert.match(await person(t, '919800000002')('Book', `drive:book:${drive.id}`), /not found/i);
});

test('college rejects a request and the employer is told', async () => {
  const t = setup();
  await college(t, await adminToken(t));
  await employerWithLiveJob(t, EMP);
  const emp = person(t, EMP, 'Priya');
  await emp('Hi');
  await person(t, COL)('Hi');
  await emp('CAMPUS');
  await emp('Anna College', ids(lastOut(t, EMP))[0]);
  const req = t.db.get<any>('SELECT * FROM campus_requests');
  await person(t, COL)('Reject', `campus:reject:${req.id}`);
  assert.equal(t.db.get<any>('SELECT status FROM campus_requests').status, 'rejected');
  assert.match(lastOut(t, EMP).body, /Anna College is not taking your request/);
});

test('placement report on ask, and every Monday after a full week', async () => {
  const t = setup();
  const col = await college(t, await adminToken(t));
  const s1 = await candidate(t, '919833300001', 'Anand Kumar');
  await s1(`JOIN ${col.invite_code}`);
  await s1('B.Com', ids(lastOut(t, '919833300001'))[0]);
  const officer = person(t, COL, 'Meena');
  await officer('Hi');
  const r = await officer('Report', 'college:report');
  assert.match(r, /Placement report for Anna College/);
  assert.match(r, /Students: 1/);
  assert.match(r, /B\.Com: 1/);
  // Week one: no weekly report yet. A week later on Monday at 9:30 AM it is sent.
  await tick(t.svc, AGENTS);
  assert.equal(tpl(t, COL, 'resumix_report_ready').length, 0);
  t.clock.t += 7 * DAY - 30 * MIN;
  await tick(t.svc, AGENTS);
  const ready = tpl(t, COL, 'resumix_report_ready');
  assert.equal(ready.length, 1);
  assert.deepEqual(JSON.parse(ready[0].payload).params, ['placement', 'Anna College']);
  const rep = ids(ready[0])[0];
  assert.match(rep, /^rep:open:/);
  t.clock.t += 15 * MIN;
  await tick(t.svc, AGENTS);
  assert.equal(tpl(t, COL, 'resumix_report_ready').length, 1, 'once a week');
  assert.match(await officer('See report', rep), /Placement report for Anna College/);
  assert.match(await person(t, EMP)('x', rep), /not found/i);
});

test('agency switches client workspace, bulk screens at 5 credits a resume and gets the report', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const agy = await agency(t, admin);
  const a = (await t.call('POST', `/api/admin/orgs/${agy.id}/workspaces`, { name: 'Kumar Traders', city: 'Chennai' }, admin)).data.workspace;
  const b = (await t.call('POST', `/api/admin/orgs/${agy.id}/workspaces`, { name: 'Lakshmi Silks', city: 'Chennai' }, admin)).data.workspace;
  for (const [i, n] of ['Anand', 'Bala', 'Chitra'].entries()) await candidate(t, `91983330000${i + 1}`, n);
  clientJob(t, a.id, 'Billing clerk', ['919833300001', '919833300002']);
  clientJob(t, b.id, 'Sales girl', ['919833300003']);
  t.svc.wallet.grant(agy.id, 'paid', 100, { source: 'test', actor: 't' });

  const ag = person(t, AGY, 'Ravi');
  await ag('Hi');
  assert.deepEqual(ids(lastOut(t, AGY)), ['ws:list', 'pay:packs', 'partner:earnings']);
  await ag('Clients', 'ws:list');
  const rows = JSON.parse(lastOut(t, AGY).payload).list.rows;
  assert.deepEqual(rows.map((r: any) => r.title), ['Kumar Traders', 'Lakshmi Silks']);
  assert.match(await ag('Kumar Traders', rows[0].id), /Kumar Traders: 1 live job, 2 applicants/);
  assert.deepEqual(ids(lastOut(t, AGY)), [`ws:jobs:${a.id}`, 'emp:newjob', `ws:screen:${a.id}`, `ws:report:${a.id}`, 'ws:list']);

  const q = await ag('Bulk screen', `ws:screen:${a.id}`);
  assert.match(q, /Screen 2 resumes for 10 credits\? Balance: 100 credits/);
  assert.equal(t.db.get<any>('SELECT COUNT(*) AS n FROM reservations').n, 0, 'quote first');
  await ag('Yes', `ws:screen_ok:${a.id}`);
  assert.equal(t.svc.wallet.balance(agy.id).total, 90);
  assert.match(await ag('Yes', `ws:screen_ok:${a.id}`), /nothing to screen/i);
  await t.agents();
  await t.agents();
  const done = t.db.all<any>(`SELECT screen_status FROM applications WHERE job_id = 'job_billingclerk'`);
  assert.deepEqual(done.map((d: any) => d.screen_status), ['done', 'done']);
  assert.equal(t.db.get<any>(`SELECT screen_status FROM applications WHERE job_id = 'job_salesgirl'`).screen_status, 'skipped', 'other client untouched');
  assert.equal(t.db.get<any>('SELECT status FROM screen_batches').status, 'done');
  const ready = outs(t, AGY).filter((m: any) => m.template === 'resumix_report_ready');
  assert.equal(ready.length, 1);
  assert.deepEqual(JSON.parse(ready[0].payload).params, ['bulk screening', 'Kumar Traders']);
  assert.match(await ag('See report', ids(ready[0])[0]), /2 resumes screened for Kumar Traders/);
  assert.equal(t.svc.wallet.balance(agy.id).total, 90, 'captured, not charged twice');

  // Another agency cannot open or screen this workspace.
  t.clock.t += 2 * MIN;
  await agency(t, admin, 'starter', '919600000002');
  const other = person(t, '919600000002');
  assert.match(await other('x', `ws:use:${a.id}`), /not found/i);
  assert.match(await other('x', `ws:screen_ok:${a.id}`), /not found/i);
});

test('client report covers only that client', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const agy = await agency(t, admin);
  const a = (await t.call('POST', `/api/admin/orgs/${agy.id}/workspaces`, { name: 'Kumar Traders', city: 'Chennai' }, admin)).data.workspace;
  const b = (await t.call('POST', `/api/admin/orgs/${agy.id}/workspaces`, { name: 'Lakshmi Silks', city: 'Chennai' }, admin)).data.workspace;
  for (const [i, n] of ['Anand', 'Bala', 'Chitra'].entries()) await candidate(t, `91983330000${i + 1}`, n);
  clientJob(t, a.id, 'Billing clerk', ['919833300001']);
  clientJob(t, b.id, 'Sales girl', ['919833300002', '919833300003']);
  t.db.run(`UPDATE applications SET status = 'hired' WHERE id = 'app_job_salesgirl_002'`);
  const ag = person(t, AGY, 'Ravi');
  await ag('Hi');
  const r = await ag('Report', `ws:report:${b.id}`);
  assert.match(r, /Client report for Lakshmi Silks/);
  assert.match(r, /Applicants: 2/);
  assert.match(r, /Hired: 1/);
  assert.doesNotMatch(r, /Billing clerk/);
  assert.equal(t.db.get<any>(`SELECT COUNT(*) AS n FROM reports WHERE org_id = ? AND kind = 'client'`, b.id).n, 1);
});

test('partner payout waits for the founder, then the partner is told once', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const partner = await agency(t, admin, 'referral');
  const { orgId } = await employerWithLiveJob(t, EMP);
  const ref = await t.call('POST', `/api/admin/orgs/${orgId}/referrer`, { partner_org_id: partner.id }, admin);
  assert.equal(ref.status, 200, JSON.stringify(ref.data));
  // The referred business pays for the Starter pack: ₹1,000 before GST. 15% is ₹150.
  const o = await t.svc.payments.createOrder(orgId, 'starter');
  await t.call('POST', `/api/admin/payments/${t.db.get<any>('SELECT gateway_order_id FROM payments WHERE id = ?', o.payment_id).gateway_order_id}/mark-paid`, {}, admin);
  await person(t, AGY)('Hi');
  const run = await t.call('POST', '/api/admin/payouts/run', { period: '2026-12' }, admin);
  assert.equal(run.status, 200, JSON.stringify(run.data));
  assert.equal(run.data.payouts.length, 1);
  assert.equal(run.data.payouts[0].amount_paise, 150_00);
  assert.equal(tpl(t, AGY, 'resumix_partner_payout').length, 0, 'waits for the founder');
  assert.equal((await t.call('POST', '/api/admin/payouts/run', { period: '2026-12' }, admin)).data.payouts.length, 0, 'no duplicate');
  const ap = (await t.call('GET', '/api/admin/approvals', undefined, admin)).data.approvals.find((x: any) => x.kind === 'partner_payout');
  assert.match(ap.title, /₹150 to TopHire Agency for December 2026/);
  await t.call('POST', `/api/admin/approvals/${ap.id}`, { approve: true }, admin);
  const m = tpl(t, AGY, 'resumix_partner_payout');
  assert.equal(m.length, 1);
  assert.deepEqual(JSON.parse(m[0].payload).params, ['₹150', 'December 2026']);
  assert.deepEqual(ids(m[0]), ['partner:earnings']);
  assert.equal(t.db.get<any>('SELECT status FROM payouts').status, 'approved');
  assert.match(await person(t, AGY)('Earnings', 'partner:earnings'), /December 2026: ₹150, approved/);
  assert.equal((await t.call('POST', '/api/admin/payouts/run', { period: '2026-13' }, admin)).status, 400);
});
