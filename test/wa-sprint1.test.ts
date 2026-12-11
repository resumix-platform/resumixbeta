// Sprint 1 of the WhatsApp bot: template registry, 24-hour window, button ids, Vezly webhook,
// keywords and handoff, and employer candidate cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, employerWithLiveJob } from './helpers.ts';
import { handleInbound } from '../src/whatsapp/bot.ts';
import { TEMPLATES } from '../src/whatsapp/templates.ts';
import { parseWebhook } from '../src/integrations/whatsapp.ts';
import { answerTicket } from '../src/domain/support.ts';
import { HOUR } from '../src/lib/time.ts';

const lastOut = (t: ReturnType<typeof setup>, phone: string) =>
  t.db.get<any>(`SELECT * FROM messages WHERE phone = ? AND direction = 'out' ORDER BY rowid DESC LIMIT 1`, phone);

/** Simulates a person writing (records the inbound like the webhook does, then runs the bot). */
function person(t: ReturnType<typeof setup>, phone: string, name?: string) {
  return async (text: string, actionId?: string) => {
    t.svc.wa.recordInbound(phone, null, actionId ? 'button' : 'text', text, null, null);
    return (await handleInbound(t.svc, { phone, name, kind: actionId ? 'button' : 'text', text, actionId })).join('\n');
  };
}

test('template registry matches the 22 templates in WhatsApp Manager', () => {
  const names = Object.keys(TEMPLATES);
  assert.equal(names.length, 22);
  assert.ok(names.every((n) => n.startsWith('resumix_')));
  assert.equal(TEMPLATES.resumix_interview_booked.status, 'approved');
  assert.deepEqual(TEMPLATES.resumix_interview_booked.params, ['employer', 'role', 'time']);
  assert.equal(TEMPLATES.resumix_new_applicants.status, 'pending');
  assert.equal(TEMPLATES.resumix_result_selected.category, 'marketing');
  assert.equal(names.filter((n) => TEMPLATES[n].status === 'approved').length, 14);
  for (const old of ['resumix_shortlisted', 'resumix_result', 'resumix_new_applicant', 'resumix_job_alert', 'resumix_application_received'])
    assert.equal(TEMPLATES[old], undefined, old);
});

test('a template Meta has not approved is held outside the 24-hour window and sent as a reply inside it', async () => {
  const t = setup();
  const phone = '919811100001';
  const held = await t.svc.wa.send({ phone, kind: 'template', template: 'resumix_new_applicants', params: ['3', 'Accountant'] });
  assert.equal(held.status, 'held');
  assert.equal(held.error, 'template_pending');
  t.svc.wa.recordInbound(phone, 'wamid.in1', 'text', 'hi', null, null);
  const sent = await t.svc.wa.send({ phone, kind: 'template', template: 'resumix_new_applicants', params: ['3', 'Accountant'] });
  assert.equal(sent.status, 'dry_run');
  assert.equal(sent.kind, 'reply');
  assert.equal(sent.category, 'service');
  assert.match(sent.body, /3 new/);
});

test('approved templates go out at any time and an approval can be switched on by config', async () => {
  const t = setup({ WA_TEMPLATES_APPROVED: 'resumix_new_applicants' });
  const a = await t.svc.wa.send({ phone: '919811100002', kind: 'template', template: 'resumix_new_applicants', params: ['2', 'Driver'] });
  assert.equal(a.status, 'dry_run');
  assert.equal(a.kind, 'template');
  await assert.rejects(() => t.svc.wa.send({ phone: '919811100002', kind: 'template', template: 'resumix_shortlisted', params: [] }), /unknown template/);
});

test('free-form replies are held once the 24-hour window has closed', async () => {
  const t = setup();
  const phone = '919811100003';
  t.svc.wa.recordInbound(phone, 'wamid.in2', 'text', 'hi', null, null);
  t.clock.t += 25 * HOUR;
  const m = await t.svc.wa.send({ phone, kind: 'reply', body: 'Hello again' });
  assert.equal(m.status, 'held');
  assert.equal(m.error, 'outside_24h_window');
});

test('live payloads carry button ids, list rows and template button payloads', async () => {
  const t = setup({ WHATSAPP_SEND_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123' });
  const phone = '919811100004';
  t.svc.wa.recordInbound(phone, 'wamid.in3', 'text', 'hi', null, null);
  await t.svc.wa.send({ phone, kind: 'reply', body: 'Pick one', buttons: [{ id: 'card:skip:app_1', title: 'Skip' }] });
  await t.svc.wa.send({ phone, kind: 'reply', body: 'Your jobs', list: { button: 'See jobs', rows: [{ id: 'emp:cards:job_1', title: 'Accountant', description: '3 new' }] } });
  await t.svc.wa.send({ phone, kind: 'template', template: 'resumix_interview_booked', params: ['Priya Stores', 'Billing executive', 'Mon 15 Dec, 2:00 PM'], buttonIds: ['iv:change:int_1'] });
  const [btn, list, tpl] = t.sent.slice(-3).map((s) => s.body);
  assert.equal(btn.interactive.action.buttons[0].reply.id, 'card:skip:app_1');
  assert.equal(list.interactive.type, 'list');
  assert.equal(list.interactive.action.sections[0].rows[0].id, 'emp:cards:job_1');
  const b = tpl.template.components.find((c: any) => c.type === 'button');
  assert.equal(b.parameters[0].payload, 'iv:change:int_1');
});

test('parseWebhook reads the ids of tapped buttons, list rows and template buttons', () => {
  const body = { entry: [{ changes: [{ value: { messages: [
    { from: '91981', id: 'w1', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'card:skip:a1', title: 'Skip' } } },
    { from: '91981', id: 'w2', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'emp:cards:j1', title: 'Accountant' } } },
    { from: '91981', id: 'w3', type: 'button', button: { text: 'Change time', payload: 'iv:change:i1' } },
  ] } }] }] };
  const ev = parseWebhook(body) as any[];
  assert.deepEqual(ev.map((e) => e.actionId), ['card:skip:a1', 'emp:cards:j1', 'iv:change:i1']);
  assert.equal(ev[2].text, 'Change time');
});

test('the Vezly forward webhook needs the shared key and answers each message once', async () => {
  const payload = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: '919811100005', id: 'wamid.V1', type: 'text', text: { body: 'hi' } }] } }] }] });
  const off = setup();
  assert.equal((await off.call('POST', '/webhooks/vezly?key=x', payload)).status, 403, 'closed until a secret is set');
  const t = setup({ VEZLY_WEBHOOK_SECRET: 'vz-secret' });
  assert.equal((await t.call('POST', '/webhooks/vezly?key=wrong', payload)).status, 403);
  assert.equal((await t.call('POST', '/webhooks/vezly?key=vz-secret', payload)).status, 200);
  assert.equal((await t.call('POST', '/webhooks/vezly', payload, undefined, { 'x-vezly-key': 'vz-secret' })).status, 200);
  const out = t.db.all(`SELECT * FROM messages WHERE phone = '919811100005' AND direction = 'out'`);
  assert.equal(out.length, 1);
});

test('first message shows four roles as a list', async () => {
  const t = setup();
  const say = person(t, '919811100006');
  const r = await say('Hi');
  assert.match(r, /Vanakkam/);
  const m = lastOut(t, '919811100006');
  const p = JSON.parse(m.payload);
  assert.deepEqual(p.list.rows.map((x: any) => x.id), ['role:job', 'role:hire', 'role:college', 'role:agency']);
  assert.match(await say('Hi, I want a job'), /full name/i);
});

test('PERSON hands the chat to the team, the bot stays quiet, and a team reply ends the handoff', async () => {
  const t = setup();
  const phone = '919811100007';
  const say = person(t, phone);
  await say('hi');
  assert.match(await say('PERSON'), /team/i);
  const ticket = t.db.get<any>(`SELECT * FROM support_tickets WHERE phone = ?`, phone);
  assert.ok(ticket);
  assert.equal(await say('hello?'), '', 'bot stays quiet during a handoff');
  await answerTicket(t.svc, ticket.id, 'Hi, this is Vinoth from Resumix.', true);
  assert.match(await say('thanks'), /Vanakkam|menu|pick/i, 'bot is back after the team replied');
});

test('two messages the bot does not understand open a handoff', async () => {
  const t = setup();
  const say = person(t, '919811100008');
  await say('hi');
  assert.match(await say('qwerty'), /Sorry, I didn't get that\. Tap Menu, or send PERSON to reach our team\./);
  assert.match(await say('zxcv'), /team/i);
  assert.ok(t.db.get(`SELECT 1 FROM support_tickets WHERE phone = '919811100008'`));
});

test('job seekers asking about fees are told Resumix never asks for money', async () => {
  const t = setup();
  const say = person(t, '919811100009');
  await say('hi');
  assert.match(await say('fee'), /Resumix never asks you for money for a job\. If someone did, send REPORT\./);
});

async function candidateApplied(t: ReturnType<typeof setup>, phone: string, name: string) {
  const say = person(t, phone, name);
  await say('Hi');
  await say('Find a job');
  await say(name);
  await say('Chennai, Velachery');
  await say('Billing, Tally, Excel');
  await say('SKIP');
  await say('1');
  return t.db.get<any>(`SELECT ap.* FROM applications ap JOIN accounts a ON a.id = ap.candidate_account_id WHERE a.phone = ?`, phone);
}

test('employer opens candidate cards, skips one, unlocks one and books an interview on WhatsApp', async () => {
  const t = setup();
  const { jobId } = await employerWithLiveJob(t, '919800000001');
  const app1 = await candidateApplied(t, '919822200001', 'Anand Kumar');
  const app2 = await candidateApplied(t, '919822200002', 'Bala Murugan');
  await t.agents();
  const emp = person(t, '919800000001');

  const jobs = await emp('Hire staff');
  assert.match(jobs, /Billing executive/);
  assert.ok(JSON.parse(lastOut(t, '919800000001').payload).list.rows.some((r: any) => r.id === `emp:cards:${jobId}`));

  const list = await emp('Billing executive', `emp:cards:${jobId}`);
  assert.match(list, /Anand K\./);
  assert.doesNotMatch(list, /919822200001/, 'no phone before unlock');
  const rows = JSON.parse(lastOut(t, '919800000001').payload).list.rows.map((r: any) => r.id);
  assert.ok(rows.includes(`card:open:${app1.id}`) && rows.includes(`card:open:${app2.id}`));

  const card = await emp('Anand K.', `card:open:${app1.id}`);
  assert.match(card, /Billing|Tally/);
  assert.deepEqual(JSON.parse(lastOut(t, '919800000001').payload).buttons.map((b: any) => b.id), [`card:book:${app1.id}`, `card:skip:${app1.id}`, `card:unlock:${app1.id}`]);

  const next = await emp('Skip', `card:skip:${app2.id}`);
  assert.ok(t.db.get<any>('SELECT employer_skipped_at FROM applications WHERE id = ?', app2.id).employer_skipped_at);
  assert.ok(next.length > 0);

  const quote = await emp('Unlock contact', `card:unlock:${app1.id}`);
  assert.match(quote, /free|5 credits/);
  assert.equal(t.db.all('SELECT * FROM unlocks').length, 0, 'nothing charged before the confirm');
  const unlocked = await emp('Yes, unlock', `card:unlock_ok:${app1.id}`);
  assert.match(unlocked, /Anand Kumar/);
  assert.match(unlocked, /\+919822200001/);
  assert.equal(lastOut(t, '919822200001').template, 'resumix_card_unlocked');
  await emp('Yes, unlock', `card:unlock_ok:${app1.id}`);
  assert.equal(t.db.all('SELECT * FROM unlocks').length, 1, 'tapping twice never charges twice');

  const when = await emp('Book interview', `card:book:${app1.id}`);
  assert.match(when, /time/i);
  const win = JSON.parse(lastOut(t, '919800000001').payload).buttons.map((b: any) => b.id);
  assert.ok(win.includes(`slotwin:${app1.id}:14`));
  await emp('2 to 4 PM', `slotwin:${app1.id}:14`);
  const slotIds = JSON.parse(lastOut(t, '919800000001').payload).buttons.map((b: any) => b.id);
  assert.match(slotIds[0], new RegExp(`^card:slot:${app1.id}:`));
  const booked = await emp('2:00 PM', slotIds[0]);
  assert.match(booked, /Booked/);
  const iv = t.db.get<any>('SELECT * FROM interviews WHERE application_id = ?', app1.id);
  assert.equal(iv.status, 'booked');
  const msg = lastOut(t, '919822200001');
  assert.equal(msg.template, 'resumix_interview_booked');
  const p = JSON.parse(msg.payload);
  assert.equal(p.params[0], 'Priya Stores');
  assert.equal(p.params[1], 'Billing executive');
  assert.deepEqual(p.buttonIds, [`iv:change:${iv.id}`]);
});

test('another employer cannot open, unlock or book a card by sending its id', async () => {
  const t = setup();
  await employerWithLiveJob(t, '919800000001');
  const app = await candidateApplied(t, '919822200003', 'Chitra Devi');
  await t.signIn('919800000009', 'employer', 'Other Shop');
  const other = person(t, '919800000009');
  await other('hi');
  for (const id of [`card:open:${app.id}`, `card:unlock_ok:${app.id}`, `card:book:${app.id}`])
    assert.match(await other('x', id), /not found|not available/i, id);
  assert.equal(t.db.all('SELECT * FROM unlocks').length, 0);
});
