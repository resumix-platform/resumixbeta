// Launch readiness: one list of checks the founder reads before going live. It never shows a
// secret, only whether it is set and looks right.
import type { Services } from '../services.ts';
import { TEMPLATES, isApproved } from '../whatsapp/templates.ts';
import { DAY } from '../lib/time.ts';

export type Check = { key: string; label: string; ok: boolean; detail: string; blocking: boolean };

export function readiness(svc: Services) {
  const c = svc.cfg;
  const w = c.whatsapp;
  const r = c.razorpay;
  const pending = Object.keys(TEMPLATES).filter((n) => !isApproved(n, w.extraApproved));
  const n = (sql: string, ...p: unknown[]) => Number(svc.db.get<{ n: number }>(sql, ...p)?.n ?? 0);
  const held = n(`SELECT COUNT(*) AS n FROM messages WHERE direction = 'out' AND status = 'held'`);
  const failed = n(`SELECT COUNT(*) AS n FROM messages WHERE direction = 'out' AND status = 'failed' AND created_at >= ?`, svc.clock.now() - DAY);
  const mismatched = svc.wallet.reconcile().length;
  const rzpMode = r.keyId.startsWith('rzp_live_') ? 'live' : r.keyId ? 'test' : 'not set';
  const checks: Check[] = [
    { key: 'wa_send', label: 'WhatsApp sending on', ok: w.sendEnabled, blocking: true, detail: w.sendEnabled ? 'on' : 'off (dry run): set WHATSAPP_SEND_ENABLED=true with a token, after the founder says yes' },
    { key: 'wa_phone_id', label: 'WhatsApp phone number id', ok: !!w.phoneNumberId, blocking: true, detail: w.phoneNumberId ? 'set' : 'WHATSAPP_PHONE_NUMBER_ID missing' },
    { key: 'wa_inbound', label: 'Incoming messages are signed', ok: !!w.appSecret || !!w.vezlyWebhookSecret, blocking: true, detail: w.appSecret ? 'Meta app secret set' : w.vezlyWebhookSecret ? 'Vezly forwarding key set' : 'set WHATSAPP_APP_SECRET or VEZLY_WEBHOOK_SECRET' },
    { key: 'wa_verify', label: 'Webhook verify token', ok: !!w.verifyToken && w.verifyToken !== 'dev-verify-token', blocking: !w.vezlyWebhookSecret, detail: w.verifyToken && w.verifyToken !== 'dev-verify-token' ? 'set' : 'WHATSAPP_VERIFY_TOKEN missing or the dev value' },
    { key: 'templates', label: 'Templates approved by Meta', ok: pending.length === 0, blocking: false, detail: pending.length ? `${pending.length} pending: ${pending.join(', ')}. Their messages go as replies when the person has written in the last 24 hours, otherwise they wait.` : 'all approved' },
    { key: 'payments', label: 'Razorpay keys', ok: r.enabled && !!r.webhookSecret, blocking: true, detail: `mode ${rzpMode}${r.enabled && !r.webhookSecret ? ', RAZORPAY_WEBHOOK_SECRET missing' : ''}` },
    { key: 'ai', label: 'AI screening', ok: c.ai.provider !== 'anthropic' || !!c.ai.anthropicKey, blocking: false, detail: c.ai.provider === 'rules' ? 'rules only (no Claude)' : c.ai.provider === 'anthropic' ? (c.ai.anthropicKey ? `Claude on, cap ₹${c.ai.dailyPaiseCap / 100} a day` : 'ANTHROPIC_API_KEY missing') : c.ai.provider },
    { key: 'admins', label: 'Founder phones', ok: c.adminPhones.length > 0, blocking: true, detail: `${c.adminPhones.length} set` },
    { key: 'https', label: 'Public address on https', ok: c.baseUrl.startsWith('https://'), blocking: true, detail: c.baseUrl.startsWith('https://') ? 'yes' : 'BASE_URL is not https' },
    { key: 'session', label: 'Session secret', ok: c.sessionSecret.length >= 32 && !c.sessionSecret.startsWith('dev-'), blocking: true, detail: c.sessionSecret.length >= 32 && !c.sessionSecret.startsWith('dev-') ? 'strong' : 'set SESSION_SECRET to 32 or more random characters' },
    { key: 'otp_screen', label: 'Sign-in codes not shown on screen', ok: !c.devShowOtp, blocking: true, detail: c.devShowOtp ? 'codes show on screen (fine for the private beta only)' : 'codes go by WhatsApp' },
    { key: 'caps', label: 'Spend caps', ok: true, blocking: false, detail: `WhatsApp ₹${c.caps.waDailyPaiseCap / 100} a day, ${c.caps.waMessagesPerHourPerAccount} messages an hour a number` },
    { key: 'ledger', label: 'Credit ledger balances', ok: mismatched === 0, blocking: true, detail: mismatched ? `${mismatched} wallets do not match their lots` : 'all match' },
    { key: 'held', label: 'Held messages', ok: held === 0, blocking: false, detail: `${held} waiting` },
    { key: 'failed', label: 'Failed sends, last 24 hours', ok: failed === 0, blocking: false, detail: `${failed}` },
  ];
  const blockers = checks.filter((x) => x.blocking && !x.ok).map((x) => x.key);
  return { ready: blockers.length === 0, blockers, checks };
}
