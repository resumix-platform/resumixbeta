// Support tickets. The support agent answers the safe, common questions with fixed text; money,
// complaints and anything unclear go to a person (the founder) in the admin panel.
import type { Services } from '../services.ts';
import { randomId } from '../lib/crypto.ts';
import { notFound } from '../lib/http.ts';

export async function openTicket(svc: Services, t: { accountId?: string | null; phone?: string | null; channel: 'web' | 'whatsapp'; body: string }) {
  const body = t.body.trim().slice(0, 2000);
  const r = await svc.ai.support(body);
  const id = randomId('tkt_');
  const now = svc.clock.now();
  const status = r.escalate ? 'escalated' : 'answered';
  const priority = r.intent === 'payment' || r.intent === 'complaint' ? 'high' : 'normal';
  svc.db.run(
    `INSERT INTO support_tickets (id, account_id, phone, channel, body, intent, priority, status, owner, answer, created_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, t.accountId ?? null, t.phone ?? null, t.channel, body, r.intent, priority, status, r.escalate ? 'founder' : 'agent', r.answer, now, r.escalate ? null : now,
  );
  if (r.escalate) svc.alert(priority === 'high' ? 'warn' : 'info', 'support', `Support ticket needs a person: ${r.intent} (${channelLabel(t.channel)})`);
  svc.track('support_ticket', t.accountId, { intent: r.intent, escalated: r.escalate });
  return {
    id,
    status,
    answer: r.answer ?? 'Thanks, a person from Resumix will reply within one working day.',
  };
}

const channelLabel = (c: string) => (c === 'whatsapp' ? 'WhatsApp' : 'web');

export function myTickets(svc: Services, accountId: string) {
  return svc.db.all('SELECT id, body, status, answer, created_at FROM support_tickets WHERE account_id = ? ORDER BY created_at DESC LIMIT 20', accountId);
}

/** Admin answers a ticket. The reply goes to the user on WhatsApp only if they wrote in the last 24 hours. */
export async function answerTicket(svc: Services, id: string, answer: string, close: boolean) {
  const t = svc.db.get<{ id: string; phone: string | null; account_id: string | null; created_at: number }>('SELECT * FROM support_tickets WHERE id = ?', id);
  if (!t) throw notFound('Ticket not found');
  const now = svc.clock.now();
  svc.db.run(`UPDATE support_tickets SET answer = ?, status = ?, resolved_at = ? WHERE id = ?`, answer.slice(0, 2000), close ? 'closed' : 'answered', now, id);
  const lastIn = t.phone ? svc.db.get<{ at: number }>(`SELECT MAX(created_at) AS at FROM messages WHERE phone = ? AND direction = 'in'`, t.phone)?.at ?? 0 : 0;
  let sent = false;
  if (t.phone && now - lastIn < 24 * 3600_000) {
    await svc.wa.send({ phone: t.phone, accountId: t.account_id, kind: 'reply', body: answer });
    sent = true;
  }
  // The team has replied, so the bot can answer this number again.
  if (t.phone) svc.db.run('UPDATE wa_contacts SET handoff_until = NULL, misses = 0 WHERE phone = ?', t.phone);
  return { ok: true, whatsapp_reply: sent };
}
