// One container for everything a request or an agent needs. Built once at start-up.
import type { Db } from './db/db.ts';
import type { Config } from './config.ts';
import { type Clock, istDayKey, systemClock } from './lib/time.ts';
import { Wallet } from './domain/wallet.ts';
import { WhatsApp } from './integrations/whatsapp.ts';
import { Payments } from './integrations/razorpay.ts';
import { type AiProvider, createAi } from './integrations/ai.ts';
import type { KybProvider } from './integrations/kyb.ts';
import { randomId } from './lib/crypto.ts';
import { tooMany } from './lib/http.ts';

export type Services = {
  db: Db;
  cfg: Config;
  clock: Clock;
  wallet: Wallet;
  wa: WhatsApp;
  payments: Payments;
  ai: AiProvider;
  /** Paid GST lookup. Null until the founder picks a vendor; then businesses that match verify without a person. */
  kyb: KybProvider | null;
  track: (name: string, accountId?: string | null, props?: Record<string, unknown>) => void;
  alert: (level: 'info' | 'warn' | 'critical', source: string, message: string) => void;
  /** Fixed-window rate limit. Throws 429 when over. */
  limit: (key: string, max: number, windowMs: number) => void;
  /** Queue work for an agent. task_key makes it idempotent. */
  enqueue: (agent: string, taskKey: string, payload?: Record<string, unknown>, runAfter?: number) => void;
};

export function createServices(db: Db, cfg: Config, opts: { clock?: Clock; ai?: AiProvider; fetchImpl?: typeof fetch; kyb?: KybProvider | null } = {}): Services {
  const clock = opts.clock ?? systemClock;
  const wallet = new Wallet(db, clock);
  const wa = new WhatsApp(db, clock, cfg, opts.fetchImpl);
  const payments = new Payments(db, clock, cfg, wallet, opts.fetchImpl);
  const ai = opts.ai ?? createAi(cfg.ai);

  const alert: Services['alert'] = (level, source, message) => {
    // Same message from the same source within 6 hours is not repeated.
    const recent = db.get(
      'SELECT 1 FROM alerts WHERE source = ? AND message = ? AND created_at > ?',
      source, message, clock.now() - 6 * 3600_000,
    );
    if (!recent) db.run('INSERT INTO alerts (id, level, source, message, created_at) VALUES (?, ?, ?, ?, ?)', randomId('alr_'), level, source, message, clock.now());
  };
  wa.onAlert = (level, message) => alert(level, 'whatsapp', message);
  const enqueue: Services['enqueue'] = (agent, taskKey, payload = {}, runAfter) => {
    const now = clock.now();
    db.run(
      `INSERT OR IGNORE INTO agent_tasks (id, agent, task_key, payload, status, attempts, run_after, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      randomId('tsk_'), agent, taskKey, JSON.stringify(payload), runAfter ?? now, now, now,
    );
  };

  // Money notices: one receipt per payment, at most one low-credits notice per wallet a day.
  payments.onGranted = (p) => enqueue('notifier', `receipt:${p.id}`, { payment_id: p.id });
  wallet.onLow = (walletId) => enqueue('notifier', `low_credits:${walletId}:${istDayKey(clock.now())}`, { wallet_id: walletId });

  return {
    db, cfg, clock, wallet, wa, payments, ai, kyb: opts.kyb ?? null, alert, enqueue,
    track(name, accountId = null, props = {}) {
      db.run('INSERT INTO events (id, name, account_id, props, created_at) VALUES (?, ?, ?, ?, ?)', randomId('evt_'), name, accountId, JSON.stringify(props), clock.now());
    },
    limit(key, max, windowMs) {
      const win = Math.floor(clock.now() / windowMs);
      db.run(
        `INSERT INTO rate_limits (key, window, count) VALUES (?, ?, 1)
         ON CONFLICT (key, window) DO UPDATE SET count = count + 1`,
        key, win,
      );
      const row = db.get<{ count: number }>('SELECT count FROM rate_limits WHERE key = ? AND window = ?', key, win)!;
      if (row.count > max) throw tooMany();
    },
  };
}
