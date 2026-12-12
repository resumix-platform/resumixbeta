// Pay links sent on WhatsApp: /pay/<payment id> opens Razorpay Checkout for one credit pack.
// The link carries no sign-in, so the page shows only the pack, price and business name, and the
// verify call accepts only a valid Razorpay signature for that exact order. In test mode (no
// Razorpay keys) the page says no real money moves and the founder marks the order paid.
import type { Router } from '../lib/router.ts';
import type { Services } from '../services.ts';
import { badRequest, clientIp, json, notFound, requireFields } from '../lib/http.ts';
import { DAY, HOUR } from '../lib/time.ts';
import { packById, rupees } from '../domain/pricing.ts';

export const PAY_LINK_HOURS = 24;

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(title: string, inner: string, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Resumix</title><meta name="robots" content="noindex">
<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}h1{font-size:1.4rem}
.box{border:1px solid #ddd;border-radius:12px;padding:1rem 1.25rem}.muted{color:#666;font-size:.9rem}
button{font:inherit;padding:.75rem 1.25rem;border:0;border-radius:8px;background:#0b6b3a;color:#fff;width:100%;margin-top:1rem}</style>
</head><body>${inner}</body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

export function payRoutes(r: Router<Services>) {
  r.get('/pay/:id', (ctx) => {
    const s = ctx.env;
    const p = s.payments.get(ctx.params.id);
    const org = p && s.db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', p.wallet_id);
    const fresh = p && s.clock.now() - p.created_at < PAY_LINK_HOURS * HOUR;
    if (!p || !org || (p.status === 'created' && !fresh)) {
      return page('Link expired', `<h1>This pay link has expired</h1><p>Send PAY to Resumix on WhatsApp for a new link.</p>`, 404);
    }
    if (p.status === 'captured') {
      return page('Paid', `<h1>Paid</h1><div class="box"><p>${esc(p.credits)} credits were added for ${esc(org.name)}.</p></div>`);
    }
    const pack = packById(p.pack);
    const base = p.amount_paise - p.gst_paise;
    const test = !s.payments.enabled;
    return page(`Buy ${p.credits} credits`, `<h1>Buy ${esc(p.credits)} credits</h1>
<div class="box"><p><b>${esc(pack?.name ?? p.pack)} pack</b> for ${esc(org.name)}</p>
<p>${esc(rupees(base))} + ${esc(rupees(p.gst_paise))} GST = <b>${esc(rupees(p.amount_paise))}</b></p>
<p class="muted">Credits last 12 months. 1 credit is ₹1 before GST.</p>
${test
  ? `<p><b>Test mode.</b> No real money moves. Our team marks test payments as paid.</p>`
  : `<div id="pay" data-payment="${esc(p.id)}" data-key="${esc(s.cfg.razorpay.keyId)}" data-order="${esc(p.gateway_order_id)}" data-amount="${esc(p.amount_paise)}" data-name="${esc(org.name)}"></div>
<button id="pay-btn" type="button">Pay ${esc(rupees(p.amount_paise))}</button><p id="pay-msg" class="muted"></p>
<script src="https://checkout.razorpay.com/v1/checkout.js"></script><script src="/js/pay.js"></script>`}
</div><p class="muted">Resumix never asks job seekers for money. This page is only for businesses buying credits.</p>`);
  });

  /** Checkout success callback from the pay page. No sign-in: the Razorpay signature is the proof. */
  r.post('/api/pay/:id/verify', async (ctx) => {
    const s = ctx.env;
    s.limit(`payverify:${clientIp(ctx.req)}`, 20, HOUR);
    const p = s.payments.get(ctx.params.id);
    if (!p || !p.gateway_order_id || s.clock.now() - p.created_at > DAY + HOUR) throw notFound('Payment not found');
    const b = requireFields(await ctx.req.json().catch(() => ({})), { payment_id: 'string', signature: 'string' });
    const ok = await s.payments.verifyCheckout(p.gateway_order_id, b.payment_id, b.signature);
    if (!ok) throw badRequest('bad_signature', 'We could not confirm this payment. If money left your account, write to support.');
    const r = s.payments.capture(p.gateway_order_id, b.payment_id, null, 'pay_link');
    return json({ ok: true, credits: r.payment.credits });
  });
}
