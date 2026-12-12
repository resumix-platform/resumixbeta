// Job offers and interview ratings (WhatsApp bot sprint 3).
//
// When an employer records Hired, a draft offer is made. On WhatsApp the employer picks a start
// date and the offer goes at once; from the web, or if no date is picked, it goes after 10 minutes
// with "a date they will confirm with you". The candidate accepts or declines; the employer hears.
import type { Services } from '../services.ts';
import type { Account } from './accounts.ts';
import { firstNameInitial } from './profiles.ts';
import { conflict, notFound } from '../lib/http.ts';
import { randomId } from '../lib/crypto.ts';
import { parseJson } from '../db/db.ts';
import { DAY, IST_OFFSET_MIN, MIN } from '../lib/time.ts';

export const OFFER_AUTO_SEND_MIN = 10;
export const NO_DATE = 'a date they will confirm with you';

export type OfferRow = {
  id: string; application_id: string; org_id: string; job_id: string; candidate_account_id: string;
  start_date: string | null; status: 'draft' | 'sent' | 'accepted' | 'declined'; created_at: number; updated_at: number;
};
type OfferView = OfferRow & { title: string; org_name: string; owner_account_id: string; employer_phone: string | null; candidate_phone: string | null; card_fields: string };

const VIEW_SQL = `SELECT f.*, j.title, o.name AS org_name, o.owner_account_id, oa.phone AS employer_phone, ca.phone AS candidate_phone, c.fields AS card_fields
  FROM offers f JOIN jobs j ON j.id = f.job_id JOIN organisations o ON o.id = f.org_id JOIN accounts oa ON oa.id = o.owner_account_id
  JOIN accounts ca ON ca.id = f.candidate_account_id JOIN applications ap ON ap.id = f.application_id JOIN cards c ON c.id = ap.card_id WHERE f.id = ?`;

const view = (svc: Services, id: string) => svc.db.get<OfferView>(VIEW_SQL, id);
export const offerCandidateName = (o: { card_fields: string }) => firstNameInitial(parseJson<{ name?: string }>(o.card_fields, {}).name);

/** Called inside recordOutcome's transaction when the result is Hired. */
export function createDraftOffer(svc: Services, app: { id: string; job_id: string; candidate_account_id: string }, orgId: string): string {
  const now = svc.clock.now();
  const existing = svc.db.get<{ id: string }>('SELECT id FROM offers WHERE application_id = ?', app.id);
  if (existing) return existing.id;
  const id = randomId('ofr_');
  svc.db.run(
    `INSERT INTO offers (id, application_id, org_id, job_id, candidate_account_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`,
    id, app.id, orgId, app.job_id, app.candidate_account_id, now, now,
  );
  svc.enqueue('notifier', `offer:${id}`, { offer_id: id }, now + OFFER_AUTO_SEND_MIN * MIN);
  return id;
}

/** "tomorrow" | "monday" | "tbd" as words for the offer, in IST. */
export function startDateWords(when: string, now: number): string {
  if (when === 'tbd') return NO_DATE;
  const ist = new Date(now + IST_OFFSET_MIN * MIN);
  let days = 1;
  if (when === 'monday') days = ((8 - ist.getUTCDay()) % 7) || 7;
  const d = new Date(ist.getTime() + days * DAY);
  return d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

/** Send a draft offer to the candidate. Does nothing for an offer already sent or answered. */
export async function sendOffer(svc: Services, offerId: string, startDate: string | null) {
  const o = view(svc, offerId);
  if (!o) throw notFound('Offer not found');
  if (o.status !== 'draft') return { sent: false, offer: o };
  const date = startDate ?? NO_DATE;
  const r = svc.db.run(`UPDATE offers SET status = 'sent', start_date = ?, updated_at = ? WHERE id = ? AND status = 'draft'`, date, svc.clock.now(), o.id);
  if (r.changes !== 1) return { sent: false, offer: o };
  if (o.candidate_phone) {
    await svc.wa.send({
      phone: o.candidate_phone, accountId: o.candidate_account_id, kind: 'template', template: 'resumix_offer_confirm',
      params: [o.org_name, o.title, date], buttonIds: [`offer:accept:${o.id}`, `offer:decline:${o.id}`],
    });
  }
  svc.track('offer_sent', o.owner_account_id, { offer_id: o.id });
  return { sent: true, offer: { ...o, status: 'sent' as const, start_date: date } };
}

/** Employer side: the offer must belong to this employer's business. */
export function employerOffer(svc: Services, emp: Account | null, offerId: string): OfferView {
  const o = view(svc, offerId);
  if (!o || !emp || o.owner_account_id !== emp.id) throw notFound('Offer not found');
  return o;
}

/** Candidate accepts or declines. Tells the employer. A decline reopens the role for the employer. */
export async function answerOffer(svc: Services, a: Account, offerId: string, accept: boolean) {
  const o = view(svc, offerId);
  if (!o || o.candidate_account_id !== a.id) throw notFound('Offer not found');
  if (o.status === 'accepted' || o.status === 'declined') throw conflict('answered', `You already ${o.status} this offer.`);
  const now = svc.clock.now();
  svc.db.tx(() => {
    svc.db.run(`UPDATE offers SET status = ?, updated_at = ? WHERE id = ?`, accept ? 'accepted' : 'declined', now, o.id);
    if (!accept) svc.db.run(`UPDATE applications SET status = 'withdrawn', updated_at = ? WHERE id = ?`, now, o.application_id);
  });
  const name = offerCandidateName(o);
  if (o.employer_phone) {
    await svc.wa.send(accept
      ? { phone: o.employer_phone, accountId: o.owner_account_id, kind: 'reply', body: `${name} accepted your offer for ${o.title}, starting ${o.start_date ?? NO_DATE}. Please call them to confirm joining.` }
      : { phone: o.employer_phone, accountId: o.owner_account_id, kind: 'reply', body: `${name} declined your offer for ${o.title}. You can pick another candidate.`, buttons: [{ id: `emp:cards:${o.job_id}`, title: 'See candidates' }] });
  }
  svc.track(accept ? 'offer_accepted' : 'offer_declined', a.id, { offer_id: o.id });
  return o;
}

/** Employer's private 1 to 5 rating of a candidate after an interview. Rating again replaces it. */
export function rateInterview(svc: Services, emp: Account | null, interviewId: string, stars: number) {
  const iv = svc.db.get<{ id: string; candidate_account_id: string; org_id: string; owner_account_id: string; status: string }>(
    `SELECT i.id, i.candidate_account_id, i.status, j.org_id, o.owner_account_id FROM interviews i JOIN jobs j ON j.id = i.job_id
     JOIN organisations o ON o.id = j.org_id WHERE i.id = ?`, interviewId,
  );
  if (!iv || !emp || iv.owner_account_id !== emp.id) throw notFound('Interview not found');
  if (iv.status !== 'completed') throw conflict('not_completed', 'You can rate after the interview result is recorded');
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw notFound('Rating not found');
  svc.db.run(
    `INSERT INTO ratings (interview_id, org_id, candidate_account_id, stars, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (interview_id) DO UPDATE SET stars = excluded.stars, created_at = excluded.created_at`,
    iv.id, iv.org_id, iv.candidate_account_id, stars, svc.clock.now(),
  );
  return { ok: true };
}
