// WhatsApp Cloud API and Razorpay webhooks. Both verify a signature over the raw body before
// reading it, answer 200 quickly, and are safe to receive twice.
import type { Router } from '../lib/router.ts';
import type { Services } from '../services.ts';
import { json } from '../lib/http.ts';
import { safeEqual } from '../lib/crypto.ts';
import { parseWebhook, verifyMetaSignature } from '../integrations/whatsapp.ts';
import { handleInbound } from '../whatsapp/bot.ts';

export function webhookRoutes(r: Router<Services>) {
  // Meta's one-time verification handshake.
  r.get('/webhooks/whatsapp', (ctx) => {
    const p = ctx.url.searchParams;
    if (p.get('hub.mode') === 'subscribe' && ctx.env.cfg.whatsapp.verifyToken && p.get('hub.verify_token') === ctx.env.cfg.whatsapp.verifyToken) {
      return new Response(p.get('hub.challenge') ?? '', { status: 200 });
    }
    return new Response('forbidden', { status: 403 });
  });

  r.post('/webhooks/whatsapp', async (ctx) => {
    const svc = ctx.env;
    const raw = await ctx.req.text();
    const ok = await verifyMetaSignature(svc.cfg.whatsapp.appSecret, raw, ctx.req.headers.get('x-hub-signature-256'));
    if (!ok) return json({ error: 'bad_signature' }, 401);
    return handleWebhookBody(svc, raw);
  });

  // Messages Vezly forwards from +91 82489 69287 (same Cloud API body as Meta). Vezly's signing
  // scheme is not documented, so this route takes a shared key in ?key= or X-Vezly-Key and stays
  // closed (403) until VEZLY_WEBHOOK_SECRET is set.
  r.post('/webhooks/vezly', async (ctx) => {
    const svc = ctx.env;
    const secret = svc.cfg.whatsapp.vezlyWebhookSecret;
    const key = ctx.url.searchParams.get('key') ?? ctx.req.headers.get('x-vezly-key') ?? '';
    if (!secret || !safeEqual(secret, key)) return json({ error: 'forbidden' }, 403);
    return handleWebhookBody(svc, await ctx.req.text());
  });

  async function handleWebhookBody(svc: Services, raw: string) {
    let body: any;
    try { body = JSON.parse(raw); } catch { return json({ error: 'invalid_json' }, 400); }
    for (const ev of parseWebhook(body)) {
      if (ev.type === 'status') { svc.wa.updateStatus(ev.id, ev.status); continue; }
      const acct = svc.db.get<{ id: string }>('SELECT id FROM accounts WHERE phone = ?', ev.phone);
      const fresh = svc.wa.recordInbound(ev.phone, ev.id, ev.kind, ev.text, { filename: ev.filename, mime: ev.mime, action_id: ev.actionId }, acct?.id ?? null);
      if (!fresh) continue; // Meta retries; never answer the same message twice
      try {
        svc.limit(`wa_in:${ev.phone}`, 30, 60_000);
        await handleInbound(svc, { phone: ev.phone, name: ev.name, kind: ev.kind, text: ev.text, actionId: ev.actionId, mediaId: ev.mediaId, mime: ev.mime, filename: ev.filename });
      } catch (e) {
        console.error('[wa webhook]', e);
      }
    }
    return json({ ok: true });
  }

  r.post('/webhooks/razorpay', async (ctx) => {
    const svc = ctx.env;
    const raw = await ctx.req.text();
    const ok = await svc.payments.verifyWebhook(raw, ctx.req.headers.get('x-razorpay-signature'));
    if (!ok) return json({ error: 'bad_signature' }, 401);
    const body = JSON.parse(raw);
    if (body.event === 'payment.captured' || body.event === 'order.paid') {
      const pay = body.payload?.payment?.entity;
      if (pay?.order_id && pay?.id) {
        try {
          const r = svc.payments.capture(pay.order_id, pay.id, Number(pay.amount), 'razorpay_webhook');
          svc.track('payment_captured', null, { order_id: pay.order_id, granted: r.granted });
        } catch (e: any) {
          svc.alert('critical', 'payments', `Razorpay payment ${pay.id} could not be matched: ${e?.message ?? e}`);
        }
      }
    } else if (body.event === 'payment.failed') {
      const pay = body.payload?.payment?.entity;
      if (pay?.order_id) svc.db.run(`UPDATE payments SET status = 'failed' WHERE gateway_order_id = ? AND status = 'created'`, pay.order_id);
    }
    return json({ ok: true });
  });
}
