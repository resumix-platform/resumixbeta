import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite } from '../src/db/sqlite.ts';
import { Wallet } from '../src/domain/wallet.ts';
import { DAY } from '../src/lib/time.ts';

function setup(start = Date.UTC(2026, 11, 11, 6, 0)) {
  const clock = { t: start, now() { return this.t; } };
  const db = openSqlite(':memory:');
  return { db, clock, w: new Wallet(db, clock) };
}

test('free monthly allowance is used before credits', () => {
  const { w } = setup();
  w.grant('org1', 'paid', 100, { source: 'test', actor: 't' });
  for (let i = 0; i < 50; i++) w.charge('org1', 'card_unlock', { idemKey: `u${i}`, actor: 't' });
  assert.equal(w.balance('org1').total, 100, '50 free unlocks cost nothing');
  w.charge('org1', 'card_unlock', { idemKey: 'u50', actor: 't' });
  assert.equal(w.balance('org1').total, 95, '51st unlock costs 5 credits');
});

test('idempotency key never charges twice', () => {
  const { w } = setup();
  w.grant('org1', 'paid', 100, { source: 'test', actor: 't' });
  const a = w.reserve('org1', 'ai_interview_text', { idemKey: 'k1', actor: 't' });
  const b = w.reserve('org1', 'ai_interview_text', { idemKey: 'k1', actor: 't' });
  assert.equal(a.id, b.id);
  assert.equal(w.balance('org1').total, 61);
  assert.throws(() => w.reserve('org1', 'card_unlock', { idemKey: 'k1', actor: 't' }), /different action/);
});

test('debit order: plan, then bonus, then paid; oldest expiry first', () => {
  const { w } = setup();
  w.grant('org1', 'paid', 50, { source: 'pay', actor: 't' });
  w.grant('org1', 'bonus', 20, { source: 'bonus', actor: 't' });
  w.grant('org1', 'plan', 10, { source: 'plan', actor: 't' });
  const r = w.reserve('org1', 'ai_interview_text', { idemKey: 'x', actor: 't' }); // 39 credits
  assert.deepEqual(r.allocations.map((a) => [a.bucket, a.amount]), [['plan', 10], ['bonus', 20], ['paid', 9]]);
});

test('insufficient credits throws 402 and changes nothing', () => {
  const { w } = setup();
  w.grant('org1', 'paid', 10, { source: 'pay', actor: 't' });
  assert.throws(() => w.reserve('org1', 'ai_interview_text', { idemKey: 'x', actor: 't' }), (e: any) => e.status === 402);
  assert.equal(w.balance('org1').total, 10);
  assert.deepEqual(w.reconcile(), []);
});

test('release returns credits and allowance; capture is final', () => {
  const { w } = setup();
  w.grant('org1', 'paid', 100, { source: 'pay', actor: 't' });
  const r = w.reserve('org1', 'ai_interview_text', { idemKey: 'a', actor: 't' });
  w.release(r.id, 't');
  assert.equal(w.balance('org1').total, 100);
  const s = w.reserve('org1', 'interview_slot', { idemKey: 'b', actor: 't' });
  assert.equal(s.quota_units, 1);
  w.release(s.id, 't');
  assert.equal((w.balance('org1').quotas as any).interview_slot.used, 0);
  const c = w.charge('org1', 'ai_interview_text', { idemKey: 'c', actor: 't' });
  assert.throws(() => w.release(c.id, 't'), /refund/);
  w.release(c.id, 't', { allowCaptured: true });
  assert.equal(w.balance('org1').total, 100);
});

test('expired lots are zeroed and the ledger still reconciles', () => {
  const { w, clock } = setup();
  w.grant('org1', 'bonus', 30, { source: 'bonus', actor: 't' }); // 90 days
  w.grant('org1', 'paid', 40, { source: 'pay', actor: 't' }); // 365 days
  clock.t += 91 * DAY;
  assert.equal(w.balance('org1').total, 40, 'expired bonus not spendable');
  assert.equal(w.expireLots(), 30);
  assert.deepEqual(w.reconcile(), []);
});

test('allowance resets with the IST month', () => {
  const { w, clock } = setup(Date.UTC(2026, 11, 31, 17, 0)); // 31 Dec 10:30 PM IST
  w.grant('org1', 'paid', 500, { source: 'pay', actor: 't' });
  for (let i = 0; i < 5; i++) w.charge('org1', 'ai_screen', { idemKey: `s${i}`, actor: 't' });
  w.charge('org1', 'ai_screen', { idemKey: 's5', actor: 't' });
  assert.equal(w.balance('org1').total, 497);
  clock.t += 2 * 3600_000; // now 1 Jan IST
  w.charge('org1', 'ai_screen', { idemKey: 's6', actor: 't' });
  assert.equal(w.balance('org1').total, 497, 'new month, free again');
});

test('simulation: 200 wallets, random actions for 90 days, reconciles to zero', () => {
  const { w, clock } = setup();
  const actions = ['card_unlock', 'ai_screen', 'ai_interview_text', 'interview_slot', 'job_post'] as const;
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let day = 0; day < 90; day++) {
    for (let i = 0; i < 200; i++) {
      const id = `org${i}`;
      if (rnd() < 0.05) w.grant(id, rnd() < 0.5 ? 'paid' : 'bonus', 100 + Math.floor(rnd() * 900), { source: 'sim', actor: 'sim' });
      if (rnd() < 0.5) {
        const a = actions[Math.floor(rnd() * actions.length)];
        try {
          const r = w.reserve(id, a, { idemKey: `${day}-${i}`, actor: 'sim' });
          if (rnd() < 0.2) w.release(r.id, 'sim'); else w.capture(r.id);
        } catch (e: any) {
          if (e.status !== 402) throw e;
        }
      }
    }
    clock.t += DAY;
    w.expireLots();
  }
  assert.deepEqual(w.reconcile(), []);
});
