// Sprint 5: hardening and launch prep. Agencies hire inside a client workspace, held messages go
// when the person writes or the template is approved, failed sends retry with backoff, a failed
// resume does not leave a bulk screen stuck, a launch readiness check, and a load test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, ADMIN_PHONE } from './helpers.ts';
import { handleInbound } from '../src/whatsapp/bot.ts';
import { requestApproval } from '../src/agents/runtime.ts';
import { readiness } from '../src/domain/readiness.ts';
import { HOUR, MIN } from '../src/lib/time.ts';
import { loadTest } from '../scripts/load-test.ts';

type T = ReturnType<typeof setup>;
const AGY = '919600000001';
const outs = (t: T, phone: string) => t.db.all<any>(`SELECT * FROM messages WHERE phone = ? AND direction = 'out' ORDER BY rowid`, phone);
const lastOut = (t: T, phone: string) => outs(t, phone).at(-1);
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
  t.clock.t += 2 * MIN;
  return tok;
}
async function agencyWithClients(t: T, admin: string, names: string[], phone = AGY) {
  const r = await t.call('POST', '/api/admin/orgs/setup', { kind: 'agency', name: 'TopHire Agency', city: 'Chennai', phone, owner_name: 'Ravi', plan: 'starter' }, admin);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const ws = [];
  for (const name of names) ws.push((await t.call('POST', `/api/admin/orgs/${r.data.org.id}/workspaces`, { name, city: 'Chennai' }, admin)).data.workspace);
  return { agy: r.data.org, ws };
}
function clientJob(t: T, wsId: string, title: string, cardPhones: string[], screen = 'done') {
  const now = t.clock.t;
  const jobId = `job_${title.replace(/\W/g, '').toLowerCase()}`;
  t.db.run(
    `INSERT INTO jobs (id, org_id, title, description, city, salary_min, salary_max, skills, status, created_at, live_at)
     VALUES (?, ?, ?, 'Client job', 'Chennai', 15000, 20000, '["billing","tally"]', 'live', ?, ?)`, jobId, wsId, title, now, now,
  );
  const apps: string[] = [];
  for (const p of cardPhones) {
    const a = t.db.get<any>('SELECT a.id, c.id AS card FROM accounts a JOIN cards c ON c.account_id = a.id WHERE a.phone = ?', p);
    const id = `app_${jobId}_${p.slice(-3)}`;
    t.db.run(
      `INSERT INTO applications (id, job_id, candidate_account_id, card_id, screen_status, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'applied', ?, ?)`,
      id, jobId, a.id, a.card, screen, now, now,
    );
    apps.push(id);
  }
  return { jobId, apps };
}

test('agency hires inside a client: jobs, cards and unlocks charged to the agency wallet, auto-switch on a tap', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const { agy, ws: [a, b] } = await agencyWithClients(t, admin, ['Kumar Traders', 'Lakshmi Silks']);
  for (const [i, n] of ['Anand', 'Bala', 'Chitra'].entries()) await candidate(t, `91983330000${i + 1}`, n);
  const ja = clientJob(t, a.id, 'Billing clerk', ['919833300001', '919833300002']);
  const jb = clientJob(t, b.id, 'Sales girl', ['919833300003']);
  t.svc.wallet.grant(agy.id, 'paid', 100, { source: 'test', actor: 't' });
  assert.equal(t.svc.wallet.balance(a.id).total, 100, 'a client spends from the agency wallet');

  const ag = person(t, AGY, 'Ravi');
  await ag('Kumar Traders', `ws:use:${a.id}`);
  await ag('Jobs', `ws:jobs:${a.id}`);
  assert.deepEqual(ids(lastOut(t, AGY)), [`emp:cards:${ja.jobId}`, 'emp:newjob'], 'only this client\'s jobs');
  assert.match(await ag('Billing clerk', `emp:cards:${ja.jobId}`), /2 candidates for Billing clerk/);
  await ag('Unlock', `card:unlock_ok:${ja.apps[0]}`);
  const unl = t.db.get<any>('SELECT u.org_id, r.wallet_id FROM unlocks u JOIN reservations r ON r.id = u.reservation_id');
  assert.deepEqual([unl.org_id, unl.wallet_id], [a.id, agy.id], 'unlock is for the client, paid by the agency');

  // A tap on the other client's candidate moves the agency into that client.
  assert.match(await ag('Open', `card:open:${jb.apps[0]}`), /Chitra/);
  assert.equal(t.db.get<any>('SELECT org_id FROM active_workspace WHERE account_id = (SELECT id FROM accounts WHERE phone = ?)', AGY).org_id, b.id);

  // An agency posting a job posts it for the active client.
  await ag('Post a job', 'emp:newjob');
  await ag('Cashier');
  await ag('15000-18000');
  const posted = t.db.get<any>(`SELECT org_id, status FROM jobs WHERE title = 'Cashier'`);
  assert.equal(posted.org_id, b.id);

  // Another agency cannot reach these candidates and is not switched.
  t.clock.t += 2 * MIN;
  await agencyWithClients(t, admin, ['Own client'], '919600000002');
  const other = person(t, '919600000002');
  assert.match(await other('x', `card:open:${ja.apps[1]}`), /not found|pick a client/i);
  assert.notEqual(t.db.get<any>('SELECT org_id FROM active_workspace WHERE account_id = (SELECT id FROM accounts WHERE phone = ?)', '919600000002')?.org_id, a.id);
});

test('held messages go when the person writes; stale ones expire', async () => {
  const t = setup();
  const P = '919833300009';
  const acc = (await candidate(t, P, 'Divya'), t.db.get<any>('SELECT id FROM accounts WHERE phone = ?', P));
  t.clock.t += 25 * HOUR; // window closed
  const stale = await t.svc.wa.send({ phone: P, accountId: acc.id, kind: 'reply', body: 'Old note' });
  assert.equal(stale.status, 'held');
  t.clock.t += 25 * HOUR;
  const reply = await t.svc.wa.send({ phone: P, accountId: acc.id, kind: 'reply', body: 'Your interview moved', buttons: [{ id: 'iv:ok:1', title: 'OK' }] });
  const pend = await t.svc.wa.send({ phone: P, accountId: acc.id, kind: 'template', template: 'resumix_interview_details', params: ['Billing', 'Priya Stores', 'Anna Nagar, 4 PM'], buttonIds: ['iv:change:1'] });
  assert.deepEqual([reply.status, pend.status, pend.error], ['held', 'held', 'template_pending']);

  await person(t, P)('Hi');
  const row = (id: string) => t.db.get<any>('SELECT * FROM messages WHERE id = ?', id);
  assert.equal(row(stale.id).status, 'expired');
  assert.equal(row(reply.id).status, 'dry_run');
  assert.deepEqual([row(pend.id).status, row(pend.id).kind], ['dry_run', 'reply']);
  assert.deepEqual(JSON.parse(row(pend.id).payload).buttons, [{ id: 'iv:change:1', title: 'Change time' }], 'same button, same id');
  assert.equal(t.db.get<any>(`SELECT COUNT(*) AS n FROM messages WHERE phone = ? AND status = 'held'`, P).n, 0);
});

test('founder sees held messages and sends them once Meta approves the template', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const P = '919833300010';
  await candidate(t, P, 'Elango');
  t.clock.t += 25 * HOUR;
  const m = await t.svc.wa.send({ phone: P, kind: 'template', template: 'resumix_offer_confirm', params: ['Priya Stores', 'Billing', '1 Jan'], buttonIds: ['offer:accept:o1', 'offer:decline:o1'] });
  assert.equal(m.status, 'held');
  const held = await t.call('GET', '/api/admin/messages/held', undefined, admin);
  assert.deepEqual(held.data.groups.map((g: any) => [g.error, g.template, g.n]), [['template_pending', 'resumix_offer_confirm', 1]]);
  const early = await t.call('POST', '/api/admin/messages/held/release', { template: 'resumix_offer_confirm' }, admin);
  assert.equal(early.status, 400);
  t.svc.cfg.whatsapp.extraApproved.push('resumix_offer_confirm');
  const ok = await t.call('POST', '/api/admin/messages/held/release', { template: 'resumix_offer_confirm' }, admin);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.sent, 1);
  const after = t.db.get<any>('SELECT status, kind FROM messages WHERE id = ?', m.id);
  assert.deepEqual([after.status, after.kind], ['dry_run', 'template']);
  const emp = await t.signIn('919800000077', 'employer', 'Not admin');
  assert.equal((await t.call('GET', '/api/admin/messages/held', undefined, emp)).status, 403);
});

test('failed sends retry after 1, 5 and 30 minutes, then fail with an alert; 4xx fails at once', async () => {
  const t = setup({ WHATSAPP_SEND_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123' });
  let status = 503;
  (t.svc.wa as any).fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'down' }, messages: [{ id: 'wamid.ok' }] }), { status });
  const P = '919833300011';
  t.svc.wa.recordInbound(P, null, 'text', 'Hi', null, null);
  const m = await t.svc.wa.send({ phone: P, kind: 'reply', body: 'Hello' });
  const row = () => t.db.get<any>('SELECT * FROM messages WHERE id = ?', m.id);
  assert.deepEqual([row().status, row().attempts, row().send_after - t.clock.t], ['queued', 1, MIN]);
  for (const [wait, attempts, next] of [[MIN, 2, 5 * MIN], [5 * MIN, 3, 30 * MIN]]) {
    t.clock.t += wait - 1;
    await t.svc.wa.dispatchDue();
    assert.equal(row().attempts, attempts - 1, 'not before its time');
    t.clock.t += 1;
    await t.svc.wa.dispatchDue();
    assert.deepEqual([row().status, row().attempts, row().send_after - t.clock.t], ['queued', attempts, next]);
  }
  t.clock.t += 30 * MIN;
  await t.svc.wa.dispatchDue();
  assert.deepEqual([row().status, row().attempts], ['failed', 4]);
  assert.match(t.db.get<any>(`SELECT message FROM alerts WHERE source = 'whatsapp' ORDER BY created_at DESC`).message, /\.\.\.0011 failed after 4 tries/);

  status = 200;
  const r = await t.svc.wa.retry(m.id);
  assert.deepEqual([r!.status, r!.wa_message_id], ['sent', 'wamid.ok']);
  assert.equal(await t.svc.wa.retry(m.id), null, 'only failed messages can be retried');

  status = 400;
  const bad = await t.svc.wa.send({ phone: P, kind: 'reply', body: 'Bad' });
  assert.deepEqual([bad.status, bad.attempts], ['failed', 1]);
});

test('a resume that cannot be screened does not leave a bulk screen stuck, and is not charged', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const { agy, ws: [a] } = await agencyWithClients(t, admin, ['Kumar Traders']);
  for (const [i, n] of ['Anand', 'Bala'].entries()) await candidate(t, `91983330000${i + 1}`, n);
  const j = clientJob(t, a.id, 'Billing clerk', ['919833300001', '919833300002'], 'skipped');
  t.svc.wallet.grant(agy.id, 'paid', 100, { source: 'test', actor: 't' });
  const ag = person(t, AGY, 'Ravi');
  await ag('Yes', `ws:screen_ok:${a.id}`);
  assert.equal(t.svc.wallet.balance(agy.id).total, 90);
  // The second resume's screen fails twice and waits for the founder.
  const task = t.db.get<any>(`SELECT * FROM agent_tasks WHERE task_key = ?`, `screen:${j.apps[1]}:paid`);
  t.db.run(`UPDATE agent_tasks SET status = 'needs_human' WHERE id = ?`, task.id);
  const apId = requestApproval(t.svc, 'task_failed', 'Screener could not finish a task', 'Failed twice: test', { task_id: task.id, task_key: task.task_key }, 'screener');
  await t.agents();
  assert.equal(t.db.get<any>('SELECT status FROM screen_batches').status, 'running', 'waits for the founder');
  const r = await t.call('POST', `/api/admin/approvals/${apId}`, { approve: false }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(t.db.get<any>('SELECT status FROM screen_batches').status, 'done');
  assert.match(t.db.get<any>(`SELECT body FROM reports WHERE kind = 'bulk_screen'`).body, /1 resumes screened for Kumar Traders \(1 could not be screened and were not charged\)/);
  assert.equal(t.svc.wallet.balance(agy.id).total, 95);
});

test('readiness lists what blocks launch and never shows a secret', async () => {
  const t = setup();
  const admin = await adminToken(t);
  const r = await t.call('GET', '/api/admin/readiness', undefined, admin);
  assert.equal(r.status, 200);
  assert.equal(r.data.ready, false);
  for (const k of ['wa_send', 'wa_phone_id', 'payments', 'https', 'session', 'otp_screen']) assert.ok(r.data.blockers.includes(k), k);
  assert.match(r.data.checks.find((c: any) => c.key === 'templates').detail, /resumix_report_ready/);

  const secrets = { WHATSAPP_ACCESS_TOKEN: 'EAAsecret-token', WHATSAPP_APP_SECRET: 'app-secret-xyz', WHATSAPP_VERIFY_TOKEN: 'verify-xyz', RAZORPAY_KEY_SECRET: 'rzp-secret-xyz', RAZORPAY_WEBHOOK_SECRET: 'rzp-hook-xyz', SESSION_SECRET: 'x'.repeat(40) };
  const live = setup({ ...secrets, WHATSAPP_SEND_ENABLED: 'true', WHATSAPP_PHONE_NUMBER_ID: '123', RAZORPAY_KEY_ID: 'rzp_test_abc', BASE_URL: 'https://resumix.in' });
  const rd = readiness(live.svc);
  assert.deepEqual(rd.blockers, []);
  assert.equal(rd.ready, true);
  assert.match(rd.checks.find((c) => c.key === 'payments')!.detail, /mode test/);
  const text = JSON.stringify(rd);
  for (const v of Object.values(secrets)) assert.ok(!text.includes(v), 'secret leaked');
});

test('load: 100 job seekers sign up at the same time with no errors', async () => {
  const t = setup({ WA_MAX_PER_HOUR: '1000' });
  const r = await loadTest(t.svc, 100);
  assert.equal(r.errors, 0);
  assert.equal(r.onboarded, 100);
  assert.equal(r.failed_sends, 0);
  assert.equal(r.messages, 800);
  assert.ok(r.total_ms < 30_000, `took ${r.total_ms} ms`);
});
