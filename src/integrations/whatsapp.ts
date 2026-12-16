// WhatsApp messaging. Every outgoing message is written to the `messages` table first (the outbox),
// then delivered. Delivery is DRY RUN unless WHATSAPP_SEND_ENABLED=true and an access token is set:
// in dry run nothing leaves the server and the admin panel shows what would have been sent.
//
// Rules enforced here, not by callers:
//  - quiet hours 9 PM to 8 AM IST for proactive messages (OTP and direct replies are exempt)
//  - marketing messages need a 'marketing' consent
//  - per-number hourly cap and a daily spend cap (stops and raises an alert)
import type { Db } from '../db/db.ts';
import type { Config } from '../config.ts';
import { randomId, hmacHex, safeEqual } from '../lib/crypto.ts';
import { TEMPLATES, isApproved, type Category } from '../whatsapp/templates.ts';
import { type Clock, HOUR, inQuietHours, istDayKey, quietHoursEnd, IST_OFFSET_MIN, MIN, DAY } from '../lib/time.ts';

export type { Category } from '../whatsapp/templates.ts';
export { TEMPLATES } from '../whatsapp/templates.ts';

/**
 * Meta prices for India in paise (rounded up), used for caps and the cost dashboard.
 * From 1 Oct 2026: marketing ₹0.8631, utility and authentication ₹0.115, and utility templates are
 * charged even inside the 24-hour window. Service replies are free for the first
 * SERVICE_FREE_PER_MONTH each month per number, then cost the same as utility.
 */
export const CATEGORY_COST_PAISE: Record<Category, number> = {
  authentication: 12,
  utility: 12,
  marketing: 87,
  service: 12,
};
export const SERVICE_FREE_PER_MONTH = 1000;

/** WhatsApp limits: 3 reply buttons of 20 characters; lists of up to 10 rows of 24 characters. */
export type Button = { id: string; title: string };
export type ListRow = { id: string; title: string; description?: string };
export type List = { button: string; rows: ListRow[]; title?: string };

export type OutMessage = {
  phone: string;
  accountId?: string | null;
  /** 'reply' is free-form and only allowed within 24 hours of the person's last message. */
  kind: 'reply' | 'template';
  template?: string;
  params?: string[];
  body?: string;
  /** Reply buttons. A plain string gets an id from its position (b1, b2, b3). */
  buttons?: (string | Button)[];
  list?: List;
  /** Payload for each quick-reply button of a template, so a tap routes back to the right record. */
  buttonIds?: string[];
};

const WINDOW_MS = 24 * HOUR;
/** Network errors, 429 and 5xx are tried again after 1, 5 and 30 minutes, then marked failed. */
export const RETRY_BACKOFF_MS = [1 * MIN, 5 * MIN, 30 * MIN];
/** A held reply older than this is stale (an interview time may have passed), so it is not sent. */
export const HELD_REPLY_MAX_AGE_MS = 24 * HOUR;
/** A message held for a pending template is still sent if Meta approves it within this time. */
export const HELD_TEMPLATE_MAX_AGE_MS = 3 * DAY;

export function normButtons(buttons: (string | Button)[] = []): Button[] {
  return buttons.slice(0, 3).map((b, i) => (typeof b === 'string' ? { id: `b${i + 1}`, title: b } : b)).map((b) => ({ id: b.id.slice(0, 256), title: b.title.slice(0, 20) }));
}

export type MessageRow = {
  id: string;
  phone: string;
  account_id: string | null;
  direction: 'in' | 'out';
  kind: string;
  template: string | null;
  category: string | null;
  body: string | null;
  payload: string | null;
  wa_message_id: string | null;
  status: string;
  error: string | null;
  cost_paise: number;
  send_after: number | null;
  attempts?: number;
  created_at: number;
};

export class WhatsApp {
  private db: Db;
  private clock: Clock;
  private cfg: Config;
  private fetchImpl: typeof fetch;
  onAlert: (level: 'warn' | 'critical', message: string) => void = () => {};

  constructor(db: Db, clock: Clock, cfg: Config, fetchImpl: typeof fetch = fetch) {
    this.db = db;
    this.clock = clock;
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
  }

  get dryRun() {
    return !this.cfg.whatsapp.sendEnabled;
  }

  /** True if the person wrote to us in the last 24 hours, so free-form replies are allowed. */
  windowOpen(phone: string): boolean {
    const at = this.db.get<{ at: number | null }>(`SELECT MAX(created_at) AS at FROM messages WHERE phone = ? AND direction = 'in'`, phone)?.at ?? 0;
    return this.clock.now() - at < WINDOW_MS;
  }

  /**
   * A transactional notice whose template Meta filed as marketing (results, finish your screen,
   * low credits). Inside the 24-hour window it goes free-form, so no marketing consent is needed.
   */
  async sendNotice(m: OutMessage): Promise<MessageRow> {
    const tpl = m.template ? TEMPLATES[m.template] : undefined;
    // Inside the 24-hour window a free-form reply is a service message (free for the first 1,000 a month),
    // while a marketing or utility template is charged there since 1 Oct 2026. So reply free-form.
    if (m.kind === 'template' && (tpl?.category === 'marketing' || tpl?.category === 'utility') && this.windowOpen(m.phone)) {
      const buttons = tpl.buttons.map((title, i) => ({ id: m.buttonIds?.[i] ?? `b${i + 1}`, title }));
      return this.send({ phone: m.phone, accountId: m.accountId, kind: 'reply', template: m.template, body: tpl.text(m.params ?? []), buttons, params: m.params, buttonIds: m.buttonIds });
    }
    return this.send(m);
  }

  /** Queue a message and deliver it now if it is due. */
  async send(m: OutMessage): Promise<MessageRow> {
    const now = this.clock.now();
    let kind = m.kind;
    let tpl = m.template ? TEMPLATES[m.template] : undefined;
    if (kind === 'template' && !tpl) throw new Error(`unknown template ${m.template}`);
    let status = 'queued';
    let error: string | null = null;
    let sendAfter = now;
    let buttons: Button[] = normButtons(m.buttons);
    let body = kind === 'reply' ? m.body ?? '' : tpl!.text(m.params ?? []);
    const open = this.windowOpen(m.phone);

    // A template Meta has not approved yet cannot be sent. Inside the 24-hour window we send the
    // same words free-form with the same buttons; outside it the message is held.
    if (kind === 'template' && !isApproved(m.template!, this.cfg.whatsapp.extraApproved)) {
      if (open) {
        kind = 'reply';
        buttons = normButtons(tpl!.buttons.map((title, i) => ({ id: m.buttonIds?.[i] ?? `b${i + 1}`, title })));
      } else {
        status = 'held';
        error = 'template_pending';
      }
    }
    const category: Category = kind === 'reply' ? 'service' : tpl!.category;

    if (status === 'held') {
      // keep the hold reason
    } else if (kind === 'reply' && !open) {
      status = 'held';
      error = 'outside_24h_window';
    } else if (category === 'marketing' && !this.hasConsent(m.accountId, 'marketing')) {
      status = 'blocked';
      error = 'no_marketing_consent';
    } else if (category !== 'authentication' && this.sentLastHour(m.phone) >= this.cfg.caps.waMessagesPerHourPerAccount) {
      status = 'blocked';
      error = 'hourly_cap';
    } else if (this.spentToday() + this.costFor(category) > this.cfg.caps.waDailyPaiseCap) {
      status = 'blocked';
      error = 'daily_spend_cap';
      this.onAlert('critical', `WhatsApp daily spend cap reached (₹${this.cfg.caps.waDailyPaiseCap / 100}). Sending stopped until tomorrow.`);
    } else if (kind === 'template' && category !== 'authentication' && inQuietHours(now)) {
      sendAfter = quietHoursEnd(now);
    }

    const row: MessageRow = {
      id: randomId('msg_'),
      phone: m.phone,
      account_id: m.accountId ?? null,
      direction: 'out',
      kind,
      template: m.template ?? null,
      category,
      body,
      payload: JSON.stringify({ params: m.params ?? [], buttons, list: m.list ?? null, buttonIds: m.buttonIds ?? [] }),
      wa_message_id: null,
      status,
      error,
      cost_paise: 0,
      send_after: sendAfter,
      created_at: now,
    };
    this.db.run(
      `INSERT INTO messages (id, phone, account_id, direction, kind, template, category, body, payload, status, error, cost_paise, send_after, created_at)
       VALUES (?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      row.id, row.phone, row.account_id, row.kind, row.template, row.category, row.body, row.payload, row.status, row.error, row.send_after, row.created_at,
    );
    if (status === 'queued' && sendAfter <= now) await this.deliver(row);
    return this.db.get<MessageRow>('SELECT * FROM messages WHERE id = ?', row.id)!;
  }

  /** Deliver queued messages whose quiet-hours hold has ended. Called by the scheduler. */
  async dispatchDue(): Promise<number> {
    const due = this.db.all<MessageRow>(
      `SELECT * FROM messages WHERE direction = 'out' AND status = 'queued' AND send_after <= ? ORDER BY created_at LIMIT 100`,
      this.clock.now(),
    );
    for (const row of due) await this.deliver(row);
    return due.length;
  }

  private async deliver(row: MessageRow) {
    const cost = this.costFor((row.category as Category) ?? 'service');
    if (this.dryRun) {
      this.db.run(`UPDATE messages SET status = 'dry_run', cost_paise = ? WHERE id = ?`, cost, row.id);
      return;
    }
    const w = this.cfg.whatsapp;
    const payload = JSON.parse(row.payload ?? '{}');
    const to = row.phone;
    const body = buildPayload(row.kind, to, row.template, row.body ?? '', payload);
    try {
      const res = await this.fetchImpl(`https://graph.facebook.com/${w.graphVersion}/${w.phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${w.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) return this.failed(row, JSON.stringify(data?.error ?? res.status), res.status === 429 || res.status >= 500);
      this.db.run(`UPDATE messages SET status = 'sent', wa_message_id = ?, cost_paise = ?, error = NULL WHERE id = ?`, data?.messages?.[0]?.id ?? null, cost, row.id);
    } catch (e: any) {
      this.failed(row, String(e?.message ?? e), true);
    }
  }

  /** A failed delivery: try again later if the error may pass (network, 429, 5xx), else give up. */
  private failed(row: MessageRow, error: string, retryable: boolean) {
    const attempts = (row.attempts ?? 0) + 1;
    const err = error.slice(0, 500);
    if (retryable && attempts <= RETRY_BACKOFF_MS.length) {
      this.db.run(`UPDATE messages SET status = 'queued', attempts = ?, error = ?, send_after = ? WHERE id = ?`, attempts, err, this.clock.now() + RETRY_BACKOFF_MS[attempts - 1], row.id);
      return;
    }
    this.db.run(`UPDATE messages SET status = 'failed', attempts = ?, error = ? WHERE id = ?`, attempts, err, row.id);
    this.onAlert('warn', `WhatsApp message to ...${row.phone.slice(-4)} failed after ${attempts} ${attempts === 1 ? 'try' : 'tries'}: ${err.slice(0, 120)}`);
  }

  /** Founder retry of one failed message from the admin panel. */
  async retry(id: string): Promise<MessageRow | null> {
    const row = this.db.get<MessageRow>(`SELECT * FROM messages WHERE id = ? AND direction = 'out' AND status = 'failed'`, id);
    if (!row) return null;
    this.db.run(`UPDATE messages SET status = 'queued', attempts = 0, send_after = ? WHERE id = ?`, this.clock.now(), id);
    await this.deliver({ ...row, attempts: 0 });
    return this.db.get<MessageRow>('SELECT * FROM messages WHERE id = ?', id)!;
  }

  /**
   * The person just wrote, so the 24-hour window is open: send what was held for them as replies,
   * with the same words and buttons. Held messages older than a day are stale and marked expired.
   */
  async releaseHeld(phone: string): Promise<{ sent: number; expired: number }> {
    const out = { sent: 0, expired: 0 };
    if (!this.windowOpen(phone)) return out;
    const now = this.clock.now();
    const held = this.db.all<MessageRow>(`SELECT * FROM messages WHERE phone = ? AND direction = 'out' AND status = 'held' ORDER BY created_at, rowid`, phone);
    for (const row of held) {
      if (now - row.created_at > HELD_REPLY_MAX_AGE_MS) {
        this.db.run(`UPDATE messages SET status = 'expired' WHERE id = ?`, row.id);
        out.expired++;
        continue;
      }
      if (this.sentLastHour(phone) >= this.cfg.caps.waMessagesPerHourPerAccount) break;
      const p = JSON.parse(row.payload ?? '{}');
      const tpl = row.template ? TEMPLATES[row.template] : undefined;
      const buttons = row.kind === 'template' && tpl ? normButtons(tpl.buttons.map((title, i) => ({ id: p.buttonIds?.[i] ?? `b${i + 1}`, title }))) : p.buttons ?? [];
      const payload = JSON.stringify({ ...p, buttons });
      this.db.run(`UPDATE messages SET kind = 'reply', category = 'service', status = 'queued', error = NULL, send_after = ?, payload = ? WHERE id = ?`, now, payload, row.id);
      await this.deliver({ ...row, kind: 'reply', category: 'service', payload });
      out.sent++;
    }
    return out;
  }

  /** Meta approved a template that was pending: send what was held for it, if still fresh. */
  async releaseTemplate(name: string): Promise<{ approved: boolean; sent: number; queued: number; blocked: number; expired: number }> {
    const out = { approved: isApproved(name, this.cfg.whatsapp.extraApproved), sent: 0, queued: 0, blocked: 0, expired: 0 };
    if (!out.approved) return out;
    const now = this.clock.now();
    const held = this.db.all<MessageRow>(`SELECT * FROM messages WHERE template = ? AND direction = 'out' AND status = 'held' AND error = 'template_pending' ORDER BY created_at, rowid`, name);
    for (const row of held) {
      if (now - row.created_at > HELD_TEMPLATE_MAX_AGE_MS) {
        this.db.run(`UPDATE messages SET status = 'expired' WHERE id = ?`, row.id);
        out.expired++;
      } else if (row.category === 'marketing' && !this.hasConsent(row.account_id, 'marketing')) {
        this.db.run(`UPDATE messages SET status = 'blocked', error = 'no_marketing_consent' WHERE id = ?`, row.id);
        out.blocked++;
      } else if (row.category !== 'authentication' && inQuietHours(now)) {
        this.db.run(`UPDATE messages SET status = 'queued', error = NULL, send_after = ? WHERE id = ?`, quietHoursEnd(now), row.id);
        out.queued++;
      } else {
        this.db.run(`UPDATE messages SET status = 'queued', error = NULL, send_after = ? WHERE id = ?`, now, row.id);
        await this.deliver(row);
        out.sent++;
      }
    }
    return out;
  }

  /** Held messages grouped by reason and template, for the admin panel. */
  heldSummary() {
    return this.db.all<{ error: string; template: string | null; n: number; oldest: number }>(
      `SELECT error, template, COUNT(*) AS n, MIN(created_at) AS oldest FROM messages WHERE direction = 'out' AND status = 'held' GROUP BY error, template ORDER BY n DESC`,
    );
  }

  /** Record an inbound message. Returns false if this WhatsApp message id was already seen. */
  recordInbound(phone: string, waMessageId: string | null, kind: string, body: string, payload: unknown, accountId: string | null): boolean {
    const r = this.db.run(
      `INSERT OR IGNORE INTO messages (id, phone, account_id, direction, kind, body, payload, wa_message_id, status, created_at)
       VALUES (?, ?, ?, 'in', ?, ?, ?, ?, 'received', ?)`,
      randomId('msg_'), phone, accountId, kind, body, JSON.stringify(payload ?? null), waMessageId, this.clock.now(),
    );
    return r.changes === 1;
  }

  updateStatus(waMessageId: string, status: string) {
    this.db.run(`UPDATE messages SET status = ? WHERE wa_message_id = ? AND direction = 'out'`, status, waMessageId);
  }

  /** Download an inbound media file (resume). Only possible with live credentials. */
  async fetchMedia(mediaId: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
    if (this.dryRun) return null;
    const w = this.cfg.whatsapp;
    const meta: any = await (await this.fetchImpl(`https://graph.facebook.com/${w.graphVersion}/${mediaId}`, { headers: { authorization: `Bearer ${w.accessToken}` } })).json();
    if (!meta?.url) return null;
    const file = await this.fetchImpl(meta.url, { headers: { authorization: `Bearer ${w.accessToken}` } });
    if (!file.ok) return null;
    return { bytes: new Uint8Array(await file.arrayBuffer()), mime: meta.mime_type ?? 'application/octet-stream' };
  }

  private hasConsent(accountId: string | null | undefined, purpose: string): boolean {
    if (!accountId) return false;
    return !!this.db.get('SELECT 1 FROM consents WHERE account_id = ? AND purpose = ? AND withdrawn_at IS NULL', accountId, purpose);
  }

  private sentLastHour(phone: string): number {
    return this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM messages WHERE phone = ? AND direction = 'out' AND status IN ('sent','delivered','read','dry_run','queued') AND created_at > ?`,
      phone, this.clock.now() - HOUR,
    )!.n;
  }

  /** Cost of one more message in this category now: service replies are free until the monthly allowance is used. */
  costFor(category: Category): number {
    if (category !== 'service') return CATEGORY_COST_PAISE[category] ?? 0;
    const now = this.clock.now();
    const [y, mo] = istDayKey(now).split('-').map(Number);
    const start = Date.UTC(y, mo - 1, 1) - IST_OFFSET_MIN * MIN;
    const used = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM messages WHERE direction = 'out' AND category = 'service'
         AND status IN ('sent','delivered','read','dry_run') AND created_at >= ?`,
      start,
    )!.n;
    return used < SERVICE_FREE_PER_MONTH ? 0 : CATEGORY_COST_PAISE.service;
  }

  /** Spend today (IST day), counting dry-run estimates so the cap can be tested before launch. */
  spentToday(): number {
    const now = this.clock.now();
    const p = istDayKey(now);
    const [y, mo, d] = p.split('-').map(Number);
    const start = Date.UTC(y, mo - 1, d) - IST_OFFSET_MIN * MIN;
    return this.db.get<{ s: number | null }>(
      `SELECT SUM(cost_paise) AS s FROM messages WHERE direction = 'out' AND created_at >= ? AND created_at < ?`,
      start, start + DAY,
    )!.s ?? 0;
  }
}

/** Graph API body for one message. Exported for tests and for a Vezly send driver later. */
export function buildPayload(kind: string, to: string, template: string | null, text: string, p: { params?: string[]; buttons?: Button[]; list?: List | null; buttonIds?: string[] }): any {
  if (kind === 'template') {
    const components: any[] = [];
    if (p.params?.length) components.push({ type: 'body', parameters: p.params.map((t) => ({ type: 'text', text: t })) });
    (p.buttonIds ?? []).forEach((id, index) => {
      if (id) components.push({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload: id }] });
    });
    return { messaging_product: 'whatsapp', to, type: 'template', template: { name: template, language: { code: 'en' }, components } };
  }
  if (p.list?.rows?.length) {
    return {
      messaging_product: 'whatsapp', to, type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: text.slice(0, 1024) },
        action: {
          button: p.list.button.slice(0, 20),
          sections: [{ title: (p.list.title ?? 'Options').slice(0, 24), rows: p.list.rows.slice(0, 10).map((r) => ({ id: r.id.slice(0, 200), title: r.title.slice(0, 24), ...(r.description ? { description: r.description.slice(0, 72) } : {}) })) }],
        },
      },
    };
  }
  if (p.buttons?.length) {
    return {
      messaging_product: 'whatsapp', to, type: 'interactive',
      interactive: { type: 'button', body: { text: text.slice(0, 1024) }, action: { buttons: p.buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) } },
    };
  }
  return { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } };
}

/** Meta signs webhook bodies with the app secret: X-Hub-Signature-256: sha256=<hex>. */
export async function verifyMetaSignature(appSecret: string, rawBody: string, header: string | null): Promise<boolean> {
  if (!appSecret || !header?.startsWith('sha256=')) return false;
  const expected = await hmacHex(appSecret, rawBody);
  return safeEqual(expected, header.slice(7));
}

export type Inbound =
  | { type: 'message'; phone: string; id: string; name?: string; kind: 'text' | 'button' | 'document' | 'other'; text: string; actionId?: string; mediaId?: string; mime?: string; filename?: string }
  | { type: 'status'; id: string; status: string };

/** Flatten a Cloud API webhook body into messages and delivery statuses. */
export function parseWebhook(body: any): Inbound[] {
  const out: Inbound[] = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value ?? {};
      const names: Record<string, string> = {};
      for (const c of v.contacts ?? []) names[c.wa_id] = c.profile?.name;
      for (const m of v.messages ?? []) {
        const base = { type: 'message' as const, phone: String(m.from), id: String(m.id), name: names[m.from] };
        if (m.type === 'text') out.push({ ...base, kind: 'text', text: m.text?.body ?? '' });
        else if (m.type === 'interactive') {
          const r = m.interactive?.button_reply ?? m.interactive?.list_reply ?? {};
          out.push({ ...base, kind: 'button', text: r.title ?? '', actionId: r.id ? String(r.id) : undefined });
        } else if (m.type === 'button') out.push({ ...base, kind: 'button', text: m.button?.text ?? '', actionId: m.button?.payload ? String(m.button.payload) : undefined });
        else if (m.type === 'document')
          out.push({ ...base, kind: 'document', text: m.document?.caption ?? '', mediaId: m.document?.id, mime: m.document?.mime_type, filename: m.document?.filename });
        else out.push({ ...base, kind: 'other', text: '' });
      }
      for (const s of v.statuses ?? []) out.push({ type: 'status', id: String(s.id), status: String(s.status) });
    }
  }
  return out;
}
