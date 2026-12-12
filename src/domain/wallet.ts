// Credits wallet: lots, an append-only ledger, monthly free allowance, reserve -> capture/release.
//
// Invariant (checked by the ledger reconciler agent): for every wallet,
//   SUM(ledger_entries.amount) == SUM(credit_lots.remaining)
import type { Db } from '../db/db.ts';
import { parseJson } from '../db/db.ts';
import { conflict, notFound, paymentRequired } from '../lib/http.ts';
import { randomId } from '../lib/crypto.ts';
import { type Clock, DAY, istMonthKey } from '../lib/time.ts';
import {
  type Action,
  BONUS_EXPIRY_DAYS,
  CREDIT_PRICES,
  FREE_MONTHLY_QUOTA,
  LABELS,
  PAID_EXPIRY_DAYS,
} from './pricing.ts';

export type Bucket = 'plan' | 'bonus' | 'paid';
const BUCKET_ORDER = `CASE bucket WHEN 'plan' THEN 0 WHEN 'bonus' THEN 1 ELSE 2 END`;

export type Reservation = {
  id: string;
  wallet_id: string;
  action: Action;
  units: number;
  credits: number;
  quota_units: number;
  quota_month: string | null;
  allocations: { lot_id: string; bucket: Bucket; amount: number }[];
  status: 'reserved' | 'captured' | 'released';
  idem_key: string;
  ref: string | null;
};

export type Quote = {
  action: Action;
  label: string;
  units: number;
  credits_per_unit: number;
  free_units: number;
  paid_units: number;
  credits: number;
  balance_before: number;
  balance_after: number;
  enough: boolean;
};

/** Below this many spendable credits after a charge, the employer gets a low-credits notice. */
export const LOW_CREDITS_AT = 20;

export class Wallet {
  private db: Db;
  private clock: Clock;
  /** Called inside the reserve transaction when a charge leaves the balance under LOW_CREDITS_AT. */
  onLow: (walletId: string, balance: number) => void = () => {};
  constructor(db: Db, clock: Clock) {
    this.db = db;
    this.clock = clock;
  }

  /** An agency's client workspaces spend from the agency's own wallet. Any other id is its own wallet. */
  walletOf(id: string): string {
    return this.db.get<{ p: string | null }>(`SELECT parent_org_id AS p FROM organisations WHERE id = ? AND kind = 'client'`, id)?.p ?? id;
  }

  grant(
    walletId: string,
    bucket: Bucket,
    credits: number,
    opts: { source: string; actor: string; ref?: string; expiresAt?: number },
  ): string {
    walletId = this.walletOf(walletId);
    if (!Number.isInteger(credits) || credits <= 0) throw new Error('grant must be a positive integer');
    const now = this.clock.now();
    const expiresAt =
      opts.expiresAt ?? now + (bucket === 'paid' ? PAID_EXPIRY_DAYS : BONUS_EXPIRY_DAYS) * DAY;
    const lotId = randomId('lot_');
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO credit_lots (id, wallet_id, bucket, original, remaining, expires_at, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        lotId, walletId, bucket, credits, credits, expiresAt, opts.source, now,
      );
      this.ledger(walletId, lotId, bucket, credits, `grant:${opts.source}`, opts.ref ?? null, opts.actor);
    });
    return lotId;
  }

  balance(walletId: string) {
    walletId = this.walletOf(walletId);
    const now = this.clock.now();
    const rows = this.db.all<{ bucket: Bucket; total: number }>(
      `SELECT bucket, SUM(remaining) AS total FROM credit_lots
       WHERE wallet_id = ? AND expires_at > ? AND remaining > 0 GROUP BY bucket`,
      walletId, now,
    );
    const buckets = { plan: 0, bonus: 0, paid: 0 };
    for (const r of rows) buckets[r.bucket] = Number(r.total);
    const month = istMonthKey(now);
    const used = this.db.all<{ action: Action; used: number }>(
      'SELECT action, used FROM quota_usage WHERE wallet_id = ? AND month = ?',
      walletId, month,
    );
    const usedMap = Object.fromEntries(used.map((u) => [u.action, u.used]));
    const quotas = Object.fromEntries(
      Object.entries(FREE_MONTHLY_QUOTA).map(([a, free]) => {
        const u = usedMap[a] ?? 0;
        return [a, { free, used: u, left: Math.max(0, (free as number) - u) }];
      }),
    );
    const nextExpiry = this.db.get<{ expires_at: number; amount: number }>(
      `SELECT expires_at, SUM(remaining) AS amount FROM credit_lots
       WHERE wallet_id = ? AND expires_at > ? AND remaining > 0
       GROUP BY expires_at ORDER BY expires_at LIMIT 1`,
      walletId, now,
    );
    return {
      total: buckets.plan + buckets.bonus + buckets.paid,
      buckets,
      month,
      quotas,
      next_expiry: nextExpiry ? { at: nextExpiry.expires_at, credits: Number(nextExpiry.amount) } : null,
    };
  }

  /** Price of the next action and the balance after it. Shown before anything is charged. */
  quote(walletId: string, action: Action, units = 1, creditsPerUnit = CREDIT_PRICES[action]): Quote {
    const bal = this.balance(walletId);
    const left = (bal.quotas as any)[action]?.left ?? 0;
    const freeUnits = Math.min(units, left);
    const paidUnits = units - freeUnits;
    const credits = paidUnits * creditsPerUnit;
    return {
      action,
      label: LABELS[action],
      units,
      credits_per_unit: creditsPerUnit,
      free_units: freeUnits,
      paid_units: paidUnits,
      credits,
      balance_before: bal.total,
      balance_after: bal.total - credits,
      enough: bal.total >= credits,
    };
  }

  /**
   * Reserve credits (and free allowance) for an action. Idempotent on idemKey: a retry returns
   * the existing reservation and never charges twice.
   */
  reserve(
    walletId: string,
    action: Action,
    opts: { idemKey: string; actor: string; ref?: string; units?: number; creditsPerUnit?: number },
  ): Reservation {
    walletId = this.walletOf(walletId);
    const units = opts.units ?? 1;
    return this.db.tx(() => {
      const existing = this.getByKey(opts.idemKey);
      if (existing) {
        if (existing.wallet_id !== walletId || existing.action !== action) {
          throw conflict('idempotency_key_reused', 'This idempotency key was used for a different action');
        }
        return existing;
      }
      const now = this.clock.now();
      const q = this.quote(walletId, action, units, opts.creditsPerUnit);
      if (!q.enough) {
        throw paymentRequired(
          `${q.label} needs ${q.credits} credits and the balance is ${q.balance_before}`,
          q,
        );
      }
      const id = randomId('res_');
      const allocations: Reservation['allocations'] = [];
      let need = q.credits;
      if (need > 0) {
        const lots = this.db.all<{ id: string; bucket: Bucket; remaining: number }>(
          `SELECT id, bucket, remaining FROM credit_lots
           WHERE wallet_id = ? AND remaining > 0 AND expires_at > ?
           ORDER BY ${BUCKET_ORDER}, expires_at, created_at`,
          walletId, now,
        );
        for (const lot of lots) {
          if (need === 0) break;
          const take = Math.min(need, lot.remaining);
          const r = this.db.run(
            'UPDATE credit_lots SET remaining = remaining - ? WHERE id = ? AND remaining >= ?',
            take, lot.id, take,
          );
          if (r.changes !== 1) throw new Error('lot changed during reserve');
          this.ledger(walletId, lot.id, lot.bucket, -take, `reserve:${action}`, id, opts.actor);
          allocations.push({ lot_id: lot.id, bucket: lot.bucket, amount: take });
          need -= take;
        }
        if (need !== 0) throw new Error('allocation shortfall'); // guarded by quote, rolls back
        if (q.balance_after < LOW_CREDITS_AT) this.onLow(walletId, q.balance_after);
      }
      const month = q.free_units > 0 ? istMonthKey(now) : null;
      if (q.free_units > 0) {
        this.db.run(
          `INSERT INTO quota_usage (wallet_id, month, action, used) VALUES (?, ?, ?, ?)
           ON CONFLICT (wallet_id, month, action) DO UPDATE SET used = used + excluded.used`,
          walletId, month, action, q.free_units,
        );
      }
      this.db.run(
        `INSERT INTO reservations (id, wallet_id, action, units, credits, quota_units, quota_month, allocations,
           status, idem_key, ref, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?)`,
        id, walletId, action, units, q.credits, q.free_units, month, allocations,
        opts.idemKey, opts.ref ?? null, opts.actor, now,
      );
      return this.get(id)!;
    });
  }

  capture(reservationId: string): Reservation {
    return this.db.tx(() => {
      const r = this.get(reservationId);
      if (!r) throw notFound('Reservation not found');
      if (r.status === 'captured') return r;
      if (r.status === 'released') throw conflict('reservation_released', 'Reservation was already released');
      this.db.run(
        "UPDATE reservations SET status = 'captured', settled_at = ? WHERE id = ?",
        this.clock.now(), reservationId,
      );
      return this.get(reservationId)!;
    });
  }

  /**
   * Give reserved credits and allowance back. A captured reservation can only be released as a
   * refund (allowCaptured), which callers gate behind founder approval above the threshold.
   */
  release(reservationId: string, actor: string, opts: { allowCaptured?: boolean; reason?: string } = {}): Reservation {
    return this.db.tx(() => {
      const r = this.get(reservationId);
      if (!r) throw notFound('Reservation not found');
      if (r.status === 'released') return r;
      if (r.status === 'captured' && !opts.allowCaptured) {
        throw conflict('reservation_captured', 'Already charged; use a refund');
      }
      const reason = r.status === 'captured' ? 'refund' : 'release';
      for (const a of r.allocations) {
        this.db.run('UPDATE credit_lots SET remaining = remaining + ? WHERE id = ?', a.amount, a.lot_id);
        this.ledger(r.wallet_id, a.lot_id, a.bucket, a.amount, `${reason}:${r.action}`, r.id, actor);
      }
      if (r.quota_units > 0 && r.quota_month) {
        this.db.run(
          'UPDATE quota_usage SET used = MAX(0, used - ?) WHERE wallet_id = ? AND month = ? AND action = ?',
          r.quota_units, r.wallet_id, r.quota_month, r.action,
        );
      }
      this.db.run(
        "UPDATE reservations SET status = 'released', settled_at = ? WHERE id = ?",
        this.clock.now(), r.id,
      );
      return this.get(r.id)!;
    });
  }

  /** Reserve and capture in one step, for actions that complete immediately (card unlock). */
  charge(walletId: string, action: Action, opts: { idemKey: string; actor: string; ref?: string; units?: number }) {
    return this.db.tx(() => this.capture(this.reserve(walletId, action, opts).id));
  }

  /** Zero out expired lots, with a ledger entry each. Returns credits expired. */
  expireLots(): number {
    const now = this.clock.now();
    return this.db.tx(() => {
      const lots = this.db.all<{ id: string; wallet_id: string; bucket: Bucket; remaining: number }>(
        'SELECT id, wallet_id, bucket, remaining FROM credit_lots WHERE expires_at <= ? AND remaining > 0',
        now,
      );
      let total = 0;
      for (const l of lots) {
        this.db.run('UPDATE credit_lots SET remaining = 0 WHERE id = ?', l.id);
        this.ledger(l.wallet_id, l.id, l.bucket, -l.remaining, 'expire', null, 'system');
        total += l.remaining;
      }
      return total;
    });
  }

  /** Wallets where the ledger and the lots disagree. Should always be empty. */
  reconcile(): { wallet_id: string; ledger: number; lots: number }[] {
    return this.db.all(
      `SELECT w.wallet_id, COALESCE(l.total, 0) AS ledger, COALESCE(c.total, 0) AS lots
       FROM (SELECT wallet_id FROM ledger_entries UNION SELECT wallet_id FROM credit_lots) w
       LEFT JOIN (SELECT wallet_id, SUM(amount) AS total FROM ledger_entries GROUP BY wallet_id) l ON l.wallet_id = w.wallet_id
       LEFT JOIN (SELECT wallet_id, SUM(remaining) AS total FROM credit_lots GROUP BY wallet_id) c ON c.wallet_id = w.wallet_id
       WHERE COALESCE(l.total, 0) != COALESCE(c.total, 0)`,
    );
  }

  history(walletId: string, limit = 50) {
    walletId = this.walletOf(walletId);
    return this.db.all(
      `SELECT id, bucket, amount, reason, ref, actor, created_at FROM ledger_entries
       WHERE wallet_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      walletId, limit,
    );
  }

  get(id: string): Reservation | undefined {
    const r = this.db.get<any>('SELECT * FROM reservations WHERE id = ?', id);
    return r ? { ...r, allocations: parseJson(r.allocations, []) } : undefined;
  }

  private getByKey(key: string): Reservation | undefined {
    const r = this.db.get<any>('SELECT * FROM reservations WHERE idem_key = ?', key);
    return r ? { ...r, allocations: parseJson(r.allocations, []) } : undefined;
  }

  private ledger(walletId: string, lotId: string | null, bucket: string | null, amount: number, reason: string, ref: string | null, actor: string) {
    this.db.run(
      `INSERT INTO ledger_entries (id, wallet_id, lot_id, bucket, amount, reason, ref, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomId('le_'), walletId, lotId, bucket, amount, reason, ref, actor, this.clock.now(),
    );
  }
}
