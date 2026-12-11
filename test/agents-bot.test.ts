// WhatsApp bot, webhooks and agent guardrails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, employerWithLiveJob } from './helpers.ts';
import { handleInbound } from '../src/whatsapp/bot.ts';
import { hmacHex } from '../src/lib/crypto.ts';
import { runDue, MAX_ATTEMPTS } from '../src/agents/runtime.ts';
import type { AgentDef } from '../src/agents/runtime.ts';
import { stripProtected } from '../src/integrations/ai.ts';
import { MIN } from '../src/lib/time.ts';

test('candidate signs up and applies entirely on WhatsApp', async () => {
  const t = setup();
  const { jobId } = await employerWithLiveJob(t);
  const phone = '919844444444';
  const say = (text: string) => handleInbound(t.svc, { phone, kind: 'text', text, name: 'Anand' });
  assert.match((await say('Hi')).join(' '), /Vanakkam/);
  await say('Find a job');
  await say('Anand Kumar');
  await say('Chennai, Velachery');
  await say('Billing, Tally, Excel');
  const list = (await say('SKIP')).join('\n');
  assert.match(list, /Billing executive/);
  const applied = (await say('1')).join(' ');
  assert.match(applied, /Applied/);
  const app = t.db.get<any>('SELECT * FROM applications WHERE job_id = ?', jobId);
  assert.equal(app.source, 'whatsapp');
  assert.match((await say('STATUS')).join(' '), /Billing executive/);
});

test('employer posts a job on WhatsApp', async () => {
  const t = setup();
  const phone = '919855555555';
  const say = (text: string) => handleInbound(t.svc, { phone, kind: 'text', text });
  await say('hello');
  await say('Hire staff');
  await say('Murugan Traders');
  await say('Coimbatore');
  await say('SKIP');
  await say('Accountant');
  const done = (await say('18000-25000')).join(' ');
  assert.ok(t.db.get(`SELECT 1 FROM jobs WHERE title LIKE '%Accountant%'`), done);
});

test('WhatsApp webhook checks the signature and ignores repeats', async () => {
  const t = setup({ WHATSAPP_APP_SECRET: 'app-secret' });
  const payload = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: '919866666666', profile: { name: 'Ravi' } }], messages: [{ from: '919866666666', id: 'wamid.X1', type: 'text', text: { body: 'hi' } }] } }] }] });
  const bad = await t.call('POST', '/webhooks/whatsapp', payload, undefined, { 'x-hub-signature-256': 'sha256=00' });
  assert.equal(bad.status, 401);
  const sig = 'sha256=' + (await hmacHex('app-secret', payload));
  const ok1 = await t.call('POST', '/webhooks/whatsapp', payload, undefined, { 'x-hub-signature-256': sig });
  const ok2 = await t.call('POST', '/webhooks/whatsapp', payload, undefined, { 'x-hub-signature-256': sig });
  assert.equal(ok1.status, 200);
  assert.equal(ok2.status, 200);
  const replies = t.db.all(`SELECT * FROM messages WHERE phone = '919866666666' AND direction = 'out'`);
  assert.equal(replies.length, 1, 'answered once although Meta sent it twice');
  const verify = await t.call('GET', '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=dev-verify-token&hub.challenge=42');
  assert.equal(verify.data, 42);
});

test('Razorpay webhook needs a valid signature', async () => {
  const t = setup({ RAZORPAY_WEBHOOK_SECRET: 'wh' });
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: 'order_x', amount: 100 } } } });
  const bad = await t.call('POST', '/webhooks/razorpay', body, undefined, { 'x-razorpay-signature': 'nope' });
  assert.equal(bad.status, 401);
});

test('an agent that fails twice stops and asks a person', async () => {
  const t = setup();
  let calls = 0;
  const flaky: AgentDef = { name: 'flaky', title: 'Flaky', department: 'Test', director: 'Test', description: '', dailyActions: 10, dailyPaise: 0, run: async () => { calls++; throw new Error('boom'); } };
  t.db.run(`INSERT INTO agents (name, title, department, director, description, daily_action_budget, daily_paise_budget) VALUES ('flaky','Flaky','Test','Test','',10,0)`);
  t.svc.enqueue('flaky', 'job1');
  await runDue(t.svc, [flaky]);
  t.clock.t += 10 * MIN;
  await runDue(t.svc, [flaky]);
  t.clock.t += 10 * MIN;
  await runDue(t.svc, [flaky]);
  assert.equal(calls, MAX_ATTEMPTS);
  assert.equal(t.db.get<any>(`SELECT status FROM agent_tasks WHERE task_key = 'job1'`).status, 'needs_human');
  assert.ok(t.db.get(`SELECT 1 FROM approvals WHERE kind = 'task_failed'`));
});

test('an agent stops at its daily action budget and paused agents do nothing', async () => {
  const t = setup();
  let calls = 0;
  const a: AgentDef = { name: 'busy', title: 'Busy', department: 'Test', director: 'Test', description: '', dailyActions: 2, dailyPaise: 0, run: async () => { calls++; } };
  t.db.run(`INSERT INTO agents (name, title, department, director, description, daily_action_budget, daily_paise_budget) VALUES ('busy','Busy','Test','Test','',2,0)`);
  for (let i = 0; i < 5; i++) t.svc.enqueue('busy', 'k' + i);
  await runDue(t.svc, [a]);
  assert.equal(calls, 2);
  assert.ok(t.db.get(`SELECT 1 FROM alerts WHERE source = 'agent:busy'`));
  t.db.run(`UPDATE agents SET enabled = 0, daily_action_budget = 100 WHERE name = 'busy'`);
  await runDue(t.svc, [a]);
  assert.equal(calls, 2);
});

test('screener never sees protected attributes', () => {
  const out = stripProtected('Female, 24, Hindu, married. Skills: Tally and GST. Caste: XYZ');
  assert.ok(!/female|hindu|married|caste/i.test(out), out);
  assert.match(out, /Tally/);
});

test('WhatsApp quiet hours hold proactive messages until 8 AM IST', async () => {
  const t = setup();
  t.clock.t = t.clock.t + 12 * 60 * MIN; // 10 PM IST
  await t.svc.wa.send({ phone: '919877777777', kind: 'template', template: 'resumix_interview_booked', params: ['Priya Stores', 'Billing executive', '10:00 AM'] });
  const m = t.db.get<any>(`SELECT status, send_after FROM messages WHERE phone = '919877777777'`);
  assert.equal(m.status, 'queued');
  assert.ok(m.send_after > t.clock.t);
});
