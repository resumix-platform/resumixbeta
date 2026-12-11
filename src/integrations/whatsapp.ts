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
import { type Clock, HOUR, inQuietHours, istDayKey, quietHoursEnd, IST_OFFSET_MIN, MIN, DAY } from '../lib/time.ts';

export type Category = 'authentication' | 'utility' | 'marketing' | 'service';

/** Approximate Meta prices for India in paise, used for caps and the cost dashboard. */
export const CATEGORY_COST_PAISE: Record<Category, number> = {
  authentication: 12,
  utility: 12,
  marketing: 79,
  service: 0,
};

/**
 * Templates Resumix needs approved in WhatsApp Manager before live sending. The text here is what
 * dry run shows; the approved wording lives with Meta. Submitting them is a step for Vinoth.
 */
export const TEMPLATES: Record<string, { category: Category; text: (p: string[]) => string }> = {
  resumix_login_otp: { category: 'authentication', text: ([code]) => `${code} is your Resumix sign-in code. It expires in 10 minutes. Do not share it.` },
  resumix_application_received: { category: 'utility', text: ([name, job, org]) => `Vanakkam ${name}! Your application for ${job} at ${org} is in. We will tell you as soon as they reply.` },
  resumix_shortlisted: { category: 'utility', text: ([name, job, link]) => `Good news ${name}, you are shortlisted for ${job}. Pick an interview time here: ${link}` },
  resumix_interview_booked: { category: 'utility', text: ([job, when, place]) => `Your interview for ${job} is booked for ${when}. ${place}` },
  resumix_interview_reminder: { category: 'utility', text: ([job, when]) => `Reminder: your interview for ${job} is at ${when}. Reply 1 to confirm or 2 to reschedule.` },
  resumix_result: { category: 'utility', text: ([job, result]) => `Update on ${job}: ${result}. Thank you for interviewing with Resumix.` },
  resumix_new_applicant: { category: 'utility', text: ([job, count]) => `${count} new applicant(s) for ${job}. Open Resumix to see their cards and AI scores.` },
  resumix_job_alert: { category: 'marketing', text: ([job, city, pay]) => `New job near you: ${job} in ${city}, ${pay}. Reply APPLY to apply. Reply STOP to stop job alerts.` },
};

export type OutMessage = {
  phone: string;
  accountId?: string | null;
  /** 'reply' answers someone who wrote in the last 24 hours (free-form, no quiet hours). */
  kind: 'reply' | 'template';
  template?: keyof typeof TEMPLATES | string;
  params?: string[];
  body?: string;
  buttons?: string[];
};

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

  /** Queue a message and deliver it now if it is due. */
  async send(m: OutMessage): Promise<MessageRow> {
    const now = this.clock.now();
    const tpl = m.template ? TEMPLATES[m.template] : undefined;
    if (m.kind === 'template' && !tpl) throw new Error(`unknown template ${m.template}`);
    const category: Category = m.kind === 'reply' ? 'service' : tpl!.category;
    const body = m.kind === 'reply' ? m.body ?? '' : tpl!.text(m.params ?? []);
    let status = 'queued';
    let error: string | null = null;
    let sendAfter = now;

    if (category === 'marketing' && !this.hasConsent(m.accountId, 'marketing')) {
      status = 'blocked';
      error = 'no_marketing_consent';
    } else if (category !== 'authentication' && this.sentLastHour(m.phone) >= this.cfg.caps.waMessagesPerHourPerAccount) {
      status = 'blocked';
      error = 'hourly_cap';
    } else if (this.spentToday() + CATEGORY_COST_PAISE[category] > this.cfg.caps.waDailyPaiseCap) {
      status = 'blocked';
      error = 'daily_spend_cap';
      this.onAlert('critical', `WhatsApp daily spend cap reached (₹${this.cfg.caps.waDailyPaiseCap / 100}). Sending stopped until tomorrow.`);
    } else if (m.kind === 'template' && category !== 'authentication' && inQuietHours(now)) {
      sendAfter = quietHoursEnd(now);
    }

    const row: MessageRow = {
      id: randomId('msg_'),
      phone: m.phone,
      account_id: m.accountId ?? null,
      direction: 'out',
      kind: m.kind,
      template: m.template ?? null,
      category,
      body,
      payload: JSON.stringify({ params: m.params ?? [], buttons: m.buttons ?? [] }),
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
    const cost = CATEGORY_COST_PAISE[(row.category as Category) ?? 'service'] ?? 0;
    if (this.dryRun) {
      this.db.run(`UPDATE messages SET status = 'dry_run', cost_paise = ? WHERE id = ?`, cost, row.id);
      return;
    }
    const w = this.cfg.whatsapp;
    const payload = JSON.parse(row.payload ?? '{}');
    const to = row.phone;
    let body: any;
    if (row.kind === 'template') {
      body = {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: row.template,
          language: { code: 'en' },
          components: payload.params?.length
            ? [{ type: 'body', parameters: payload.params.map((t: string) => ({ type: 'text', text: t })) }]
            : [],
        },
      };
    } else if (payload.buttons?.length) {
      body = {
        messaging_product: 'whatsapp',
        to,
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: row.body },
          action: { buttons: payload.buttons.slice(0, 3).map((t: string, i: number) => ({ type: 'reply', reply: { id: `b${i + 1}`, title: t.slice(0, 20) } })) },
        },
      };
    } else {
      body = { messaging_product: 'whatsapp', to, type: 'text', text: { body: row.body } };
    }
    try {
      const res = await this.fetchImpl(`https://graph.facebook.com/${w.graphVersion}/${w.phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${w.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.db.run(`UPDATE messages SET status = 'failed', error = ? WHERE id = ?`, JSON.stringify(data?.error ?? res.status).slice(0, 500), row.id);
        return;
      }
      this.db.run(`UPDATE messages SET status = 'sent', wa_message_id = ?, cost_paise = ? WHERE id = ?`, data?.messages?.[0]?.id ?? null, cost, row.id);
    } catch (e: any) {
      this.db.run(`UPDATE messages SET status = 'failed', error = ? WHERE id = ?`, String(e?.message ?? e).slice(0, 500), row.id);
    }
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

/** Meta signs webhook bodies with the app secret: X-Hub-Signature-256: sha256=<hex>. */
export async function verifyMetaSignature(appSecret: string, rawBody: string, header: string | null): Promise<boolean> {
  if (!appSecret || !header?.startsWith('sha256=')) return false;
  const expected = await hmacHex(appSecret, rawBody);
  return safeEqual(expected, header.slice(7));
}

export type Inbound =
  | { type: 'message'; phone: string; id: string; name?: string; kind: 'text' | 'button' | 'document' | 'other'; text: string; mediaId?: string; mime?: string; filename?: string }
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
        else if (m.type === 'interactive')
          out.push({ ...base, kind: 'button', text: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '' });
        else if (m.type === 'button') out.push({ ...base, kind: 'button', text: m.button?.text ?? '' });
        else if (m.type === 'document')
          out.push({ ...base, kind: 'document', text: m.document?.caption ?? '', mediaId: m.document?.id, mime: m.document?.mime_type, filename: m.document?.filename });
        else out.push({ ...base, kind: 'other', text: '' });
      }
      for (const s of v.statuses ?? []) out.push({ type: 'status', id: String(s.id), status: String(s.status) });
    }
  }
  return out;
}
