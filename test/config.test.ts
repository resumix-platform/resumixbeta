import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const prod = { NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(64) };

test('an open production site never shows sign-in codes or accepts an empty verify token', () => {
  const c = loadConfig(prod);
  assert.equal(c.devShowOtp, false);
  assert.equal(c.whatsapp.verifyToken, '');
});

test('a private beta shows codes only while WhatsApp sending is really off', () => {
  assert.equal(loadConfig({ ...prod, PRIVATE_BETA: 'true' }).devShowOtp, true);
  assert.equal(loadConfig({ ...prod, PRIVATE_BETA: 'true', WHATSAPP_SEND_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 't' }).devShowOtp, false);
});

test('production refuses to start without a session secret', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }));
});
