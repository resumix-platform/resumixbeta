// Razorpay credit packs. Disabled until RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are set: in that
// mode orders are local test orders and only a non-production admin can mark them paid.
//
// Credits are granted exactly once per payment: payments.gateway_payment_id is UNIQUE and the grant
// happens in the same transaction that marks the payment captured, whether the webhook or the
// checkout callback arrives first, or both arrive twice.
import type { Db } from '../db/db.ts';
import type { Config } from '../config.ts';
import type { Wallet } from '../domain/wallet.ts';
import { hmacHex, randomId, safeEqual } from '../lib/crypto.ts';
import type { Clock } from '../lib/time.ts';
import { GST_RATE, packById } from '../domain/pricing.ts';
import { badRequest, notFound } from '../lib/http.ts';

export type PaymentRow = {
  id: string; wallet_id: string; pack: string; amount_paise: number; gst_paise: number; credits: number;
  gateway_order_id: string | null; gateway_payment_id: string | null; status: string; created_at: number; captured_at: number | null;
};

export class Payments {
  private db: Db; private clock: Clock; private cfg: Config; private wallet: Wallet; private fetchImpl: typeof fetch;
  constructor(db: Db, clock: Clock, cfg: Config, wallet: Wallet, fetchImpl: typeof fetch = fetch) {
    this.db = db; this.clock = clock; this.cfg = cfg; this.wallet = wallet; this.fetchImpl = fetchImpl;
  }

  /** Called inside the capture transaction after credits are granted (the receipt is queued here). */
  onGranted: (p: PaymentRow) => void = () => {};

  get enabled() { return this.cfg.razorpay.enabled; }

  get(id: string) {
    return this.db.get<PaymentRow>('SELECT * FROM payments WHERE id = ?', id);
  }

  /** Create an order for a pack. Price shown includes 18% GST. */
  async createOrder(walletId: string, packId: string) {
    const pack = packById(packId);
    if (!pack) throw badRequest('unknown_pack', 'Pick one of the listed packs');
    const gst = Math.round(pack.pricePaise * GST_RATE);
    const total = pack.pricePaise + gst;
    const id = randomId('pay_');
    let orderId: string;
    if (this.enabled) {
      const auth = btoa(`${this.cfg.razorpay.keyId}:${this.cfg.razorpay.keySecret}`);
      const res = await this.fetchImpl('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount: total, currency: 'INR', receipt: id, notes: { wallet_id: walletId, pack: pack.id } }),
      });
      const data: any = await res.json();
      if (!res.ok || !data.id) throw badRequest('payment_gateway_error', 'Could not start the payment. Try again.');
      orderId = data.id;
    } else {
      orderId = `test_order_${id}`;
    }
    this.db.run(
      `INSERT INTO payments (id, wallet_id, pack, amount_paise, gst_paise, credits, gateway_order_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'created', ?)`,
      id, walletId, pack.id, total, gst, pack.credits, orderId, this.clock.now(),
    );
    return {
      payment_id: id,
      order_id: orderId,
      amount_paise: total,
      gst_paise: gst,
      credits: pack.credits,
      key_id: this.enabled ? this.cfg.razorpay.keyId : null,
      test_mode: !this.enabled,
    };
  }

  /** Checkout callback signature: HMAC(key_secret, order_id|payment_id). */
  async verifyCheckout(orderId: string, paymentId: string, signature: string) {
    if (!this.enabled) return false;
    const expected = await hmacHex(this.cfg.razorpay.keySecret, `${orderId}|${paymentId}`);
    return safeEqual(expected, signature);
  }

  async verifyWebhook(rawBody: string, signature: string | null) {
    if (!this.cfg.razorpay.webhookSecret || !signature) return false;
    return safeEqual(await hmacHex(this.cfg.razorpay.webhookSecret, rawBody), signature);
  }

  /** Mark captured and grant credits once. Safe to call any number of times. */
  capture(orderId: string, gatewayPaymentId: string, amountPaise: number | null, actor: string): { granted: boolean; payment: PaymentRow } {
    return this.db.tx(() => {
      const p = this.db.get<PaymentRow>('SELECT * FROM payments WHERE gateway_order_id = ?', orderId);
      if (!p) throw notFound('Unknown order');
      if (p.status === 'captured') return { granted: false, payment: p };
      if (amountPaise != null && amountPaise !== p.amount_paise) throw badRequest('amount_mismatch', 'Paid amount does not match the order');
      this.db.run(
        `UPDATE payments SET status = 'captured', gateway_payment_id = ?, captured_at = ? WHERE id = ? AND status != 'captured'`,
        gatewayPaymentId, this.clock.now(), p.id,
      );
      this.wallet.grant(p.wallet_id, 'paid', p.credits, { source: `pack:${p.pack}`, actor, ref: p.id });
      const paid = this.db.get<PaymentRow>('SELECT * FROM payments WHERE id = ?', p.id)!;
      this.onGranted(paid);
      return { granted: true, payment: paid };
    });
  }

  list(walletId: string) {
    return this.db.all<PaymentRow>('SELECT * FROM payments WHERE wallet_id = ? ORDER BY created_at DESC LIMIT 50', walletId);
  }
}
