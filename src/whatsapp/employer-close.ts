// Sprint 3 employer taps: buy credits, manage a job, book the top candidates in one go, record the
// interview result, send the offer, rate the candidate. Every id is looked up again under the
// employer's own business, so a forged id finds nothing.
import type { Services } from '../services.ts';
import type { Account } from '../domain/accounts.ts';
import type { List } from '../integrations/whatsapp.ts';
import { addSlots, applicants, bookForCandidate, listSlots, recordOutcome, updateJobStatus } from '../domain/hiring.ts';
import { employerOffer, offerCandidateName, rateInterview, sendOffer, startDateWords } from '../domain/offers.ts';
import { firstNameInitial } from '../domain/profiles.ts';
import { GST_RATE, NO_SHOW_RELEASE_HOURS, PACKS, packById, rupees } from '../domain/pricing.ts';
import { HttpError, notFound } from '../lib/http.ts';
import { parseJson } from '../db/db.ts';
import { HOUR, MIN, fmtIst } from '../lib/time.ts';
import { BOOK_ALL_MAX, WINDOWS, dayWord, employerOrg, shortName, timeTitle, windowStart, type Say } from './employer-cards.ts';

// ---- Credits -----------------------------------------------------------------------------------

const withGst = (paise: number) => paise + Math.round(paise * GST_RATE);

export function payPacks(svc: Services, emp: Account, say: Say) {
  const org = employerOrg(svc, emp);
  const bal = svc.wallet.balance(org.id).total;
  say(`Buy credits for ${org.name}. 1 credit is ₹1 before 18% GST, and credits last 12 months. Balance now: ${bal} credits.`, undefined, {
    button: 'See packs',
    rows: PACKS.map((p) => ({ id: `pay:pack:${p.id}`, title: `${p.name}: ${p.credits} credits`.slice(0, 24), description: `${rupees(withGst(p.pricePaise))} with GST` })),
  });
}

export async function payPack(svc: Services, emp: Account, packId: string, say: Say) {
  const org = employerOrg(svc, emp);
  if (!packById(packId)) throw notFound('Pack not found');
  svc.limit(`paylink:${emp.id}`, 10, HOUR);
  const o = await svc.payments.createOrder(org.id, packId);
  const lines = [
    `Pay ${rupees(o.amount_paise)} for ${o.credits} credits (${rupees(o.amount_paise - o.gst_paise)} + ${rupees(o.gst_paise)} GST):`,
    `${svc.cfg.baseUrl}/pay/${o.payment_id}`,
    'The link works for 24 hours. We send a receipt here when it is paid.',
  ];
  if (o.test_mode) lines.push('', 'Test mode: no real money moves. Our team marks test payments as paid.');
  svc.track('pay_link', emp.id, { pack: packId });
  say(lines.join('\n'));
}

export function payBalance(svc: Services, emp: Account, say: Say) {
  const org = employerOrg(svc, emp);
  const b = svc.wallet.balance(org.id);
  const q = b.quotas as Record<string, { left: number }>;
  const exp = b.next_expiry ? ` ${b.next_expiry.credits} of them expire on ${fmtIst(b.next_expiry.at).split(',')[0]}.` : '';
  say(
    `Balance: ${b.total} credits.${exp}\nFree this month: ${q.job_post?.left ?? 0} job posts, ${q.card_unlock?.left ?? 0} contact unlocks, ${q.interview_slot?.left ?? 0} interview slots, ${q.ai_screen?.left ?? 0} AI screens.`,
    [{ id: 'pay:packs', title: 'Top up' }],
  );
}

// ---- Manage a job ------------------------------------------------------------------------------

type JobLite = { id: string; title: string; status: string };

function ownedJob(svc: Services, emp: Account | null, jobId: string): JobLite {
  const org = emp?.type === 'employer' ? svc.db.get<{ id: string }>('SELECT id FROM organisations WHERE owner_account_id = ?', emp.id) : undefined;
  const j = org && svc.db.get<JobLite>('SELECT id, title, status FROM jobs WHERE id = ? AND org_id = ?', jobId, org.id);
  if (!j) throw notFound('Job not found');
  return j;
}

export function jobManage(svc: Services, emp: Account | null, jobId: string, say: Say) {
  const j = ownedJob(svc, emp, jobId);
  if (j.status === 'closed' || j.status === 'rejected') return say(`${j.title} is ${j.status}.`, [{ id: 'emp:newjob', title: 'Post a new job' }]);
  const n = svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM applications WHERE job_id = ? AND status IN ('applied','shortlisted','invited') AND employer_skipped_at IS NULL`, j.id)!.n;
  say(`${j.title} is ${j.status === 'review' ? 'in review' : j.status}. ${n} candidate${n === 1 ? '' : 's'} to review.`, [
    { id: `emp:cards:${j.id}`, title: 'See candidates' },
    j.status === 'paused' ? { id: `emp:resume:${j.id}`, title: 'Resume' } : { id: `emp:pause:${j.id}`, title: 'Pause' },
    { id: `emp:close:${j.id}`, title: 'Close job' },
  ]);
}

export function jobSetStatus(svc: Services, emp: Account | null, jobId: string, verb: 'pause' | 'resume' | 'close' | 'close_ok', say: Say) {
  const j = ownedJob(svc, emp, jobId);
  if (verb === 'close') {
    return say(`Close ${j.title}? It stops taking applicants and cannot be opened again. Interviews already booked still go ahead.`, [
      { id: `emp:close_ok:${j.id}`, title: 'Yes, close it' },
      { id: `emp:job:${j.id}`, title: 'Keep it' },
    ]);
  }
  if (verb === 'pause') {
    updateJobStatus(svc, emp!, j.id, 'paused');
    return say(`Paused. Job seekers will not see ${j.title} until you resume it.`, [{ id: `emp:resume:${j.id}`, title: 'Resume' }]);
  }
  if (verb === 'resume') {
    updateJobStatus(svc, emp!, j.id, 'live');
    return say(`${j.title} is live again.`, [{ id: `emp:cards:${j.id}`, title: 'See candidates' }]);
  }
  updateJobStatus(svc, emp!, j.id, 'closed');
  svc.track('job_closed', emp!.id, { job_id: j.id, via: 'whatsapp' });
  say(`Closed ${j.title}.`, [{ id: 'emp:newjob', title: 'Post a new job' }]);
}

// ---- Book all top candidates -------------------------------------------------------------------

function bookAllPlan(svc: Services, emp: Account | null, jobId: string) {
  const org = employerOrg(svc, emp);
  const j = ownedJob(svc, emp, jobId);
  const skipped = new Set(svc.db.all<{ id: string }>('SELECT id FROM applications WHERE job_id = ? AND employer_skipped_at IS NOT NULL', jobId).map((r) => r.id));
  const top = applicants(svc, emp!, jobId).applicants
    .filter((a) => ['applied', 'shortlisted', 'invited'].includes(a.status) && !skipped.has(a.id))
    .slice(0, BOOK_ALL_MAX);
  const soonest = svc.clock.now() + 30 * MIN;
  const slots = (listSlots(svc, jobId) as { id: string; starts_at: number; capacity: number; booked: number }[]).filter((s) => s.starts_at >= soonest);
  // One seat per candidate, earliest first.
  const seats: { id: string; starts_at: number }[] = [];
  for (const s of slots) for (let i = s.booked; i < s.capacity; i++) seats.push(s);
  return { org, job: j, top, seats: seats.slice(0, top.length) };
}

export function bookAll(svc: Services, emp: Account | null, jobId: string, say: Say) {
  const p = bookAllPlan(svc, emp, jobId);
  if (p.top.length < 2) return say(`There are not enough candidates to book together for ${p.job.title}.`, [{ id: `emp:cards:${jobId}`, title: 'See candidates' }]);
  if (p.seats.length >= p.top.length) return bookAllQuote(svc, emp, jobId, say);
  const now = svc.clock.now();
  say(
    `When should the top ${p.top.length} come for ${p.job.title}? Pick a time and I will make 30-minute slots, one after another.`,
    Object.entries(WINDOWS).map(([k, w]) => ({ id: `bookallwin:${jobId}:${k}`, title: k === 't11' ? w.title : `${dayWord(windowStart(now, w.hour), now)} ${w.title}`.slice(0, 20) })),
  );
}

export function bookAllWindow(svc: Services, emp: Account | null, jobId: string, key: string, say: Say) {
  const p = bookAllPlan(svc, emp, jobId);
  const w = WINDOWS[key];
  if (!w) throw notFound('Window not found');
  const start = windowStart(svc.clock.now(), w.hour, w.tomorrow);
  addSlots(svc, emp!, jobId, p.top.map((_, i) => ({ starts_at: start + i * 30 * MIN, duration_min: 30 })));
  bookAllQuote(svc, emp, jobId, say);
}

function bookAllQuote(svc: Services, emp: Account | null, jobId: string, say: Say) {
  const p = bookAllPlan(svc, emp, jobId);
  const n = Math.min(p.top.length, p.seats.length);
  const q = svc.wallet.quote(p.org.id, 'interview_slot', n);
  const now = svc.clock.now();
  const lines = p.top.slice(0, n).map((a, i) => `${i + 1}. ${shortName(a.card.name)}, ${timeTitle(p.seats[i].starts_at, now)}`);
  const cost = q.credits === 0
    ? `All ${n} are free, from your monthly free interview slots.`
    : `${q.free_units ? `${q.free_units} free, then ` : ''}${q.credits} credits. Balance after: ${q.balance_after} credits.`;
  if (!q.enough) {
    return say(`Booking ${n} interviews needs ${q.credits} credits and your balance is ${q.balance_before}. Tap Top up to buy credits.`, [{ id: 'pay:packs', title: 'Top up' }, { id: `emp:cards:${jobId}`, title: 'Not now' }]);
  }
  say(`Book ${n} interviews for ${p.job.title}?\n${lines.join('\n')}\n${cost} Credits are taken only after each interview happens.`, [
    { id: `emp:bookall_ok:${jobId}`, title: `Book all ${n}` },
    { id: `emp:cards:${jobId}`, title: 'Not now' },
  ]);
}

export async function bookAllConfirm(svc: Services, emp: Account | null, jobId: string, say: Say) {
  const p = bookAllPlan(svc, emp, jobId);
  const done: string[] = [];
  const failed: string[] = [];
  for (const [i, a] of p.top.entries()) {
    const seat = p.seats[i];
    if (!seat) { failed.push(shortName(a.card.name)); continue; }
    try {
      const iv = await bookForCandidate(svc, emp!, a.id, seat.id);
      done.push(`${shortName(a.card.name)}, ${timeTitle(iv.starts_at, svc.clock.now())}`);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      failed.push(shortName(a.card.name));
    }
  }
  const head = done.length ? `Booked ${done.length} interview${done.length > 1 ? 's' : ''} for ${p.job.title}:\n${done.join('\n')}\nWe sent each candidate the details and will remind them.` : 'Nothing was booked.';
  say(`${head}${failed.length ? `\nCould not book: ${failed.join(', ')}. Open their cards to pick a time.` : ''}`, [{ id: `emp:cards:${jobId}`, title: 'See candidates' }]);
}

// ---- Result, offer, rating ---------------------------------------------------------------------

type IvLite = { id: string; job_id: string; application_id: string; card_fields: string };
function ivFor(svc: Services, emp: Account | null, ivId: string): IvLite {
  const iv = svc.db.get<IvLite & { owner_account_id: string }>(
    `SELECT i.id, i.job_id, i.application_id, c.fields AS card_fields, o.owner_account_id FROM interviews i JOIN jobs j ON j.id = i.job_id
     JOIN organisations o ON o.id = j.org_id JOIN applications ap ON ap.id = i.application_id JOIN cards c ON c.id = ap.card_id WHERE i.id = ?`, ivId,
  );
  if (!iv || !emp || iv.owner_account_id !== emp.id) throw notFound('Interview not found');
  return iv;
}
const ivName = (iv: IvLite) => firstNameInitial(parseJson<{ name?: string }>(iv.card_fields, {}).name);

const RATING: List['rows'] = [
  { id: '5', title: '5 stars', description: 'Excellent' },
  { id: '4', title: '4 stars', description: 'Good' },
  { id: '3', title: '3 stars', description: 'OK' },
  { id: '2', title: '2 stars', description: 'Weak' },
  { id: '1', title: '1 star', description: 'Poor' },
];
function askRating(iv: IvLite, say: Say) {
  say(`How would you rate ${ivName(iv)}'s interview? Only you and Resumix see this. It helps us send you better candidates.`, undefined, {
    button: 'Rate',
    rows: RATING.map((r) => ({ ...r, id: `rate:${iv.id}:${r.id}` })),
  });
}

const OUTCOMES = ['hired', 'not_selected', 'no_show'] as const;

export function resultTap(svc: Services, emp: Account | null, ivId: string, outcome: string, say: Say) {
  const iv = ivFor(svc, emp, ivId);
  if (!OUTCOMES.includes(outcome as any)) throw notFound('Result not found');
  const r = recordOutcome(svc, emp!, iv.id, outcome as (typeof OUTCOMES)[number]);
  const name = ivName(iv);
  if (outcome === 'hired' && r.offer_id) {
    return say(`Congratulations on the hire. When does ${name} start? We will send them the offer to accept.`, [
      { id: `offer:date:${r.offer_id}:tomorrow`, title: 'Tomorrow' },
      { id: `offer:date:${r.offer_id}:monday`, title: 'Next Monday' },
      { id: `offer:date:${r.offer_id}:tbd`, title: 'We will agree' },
    ]);
  }
  if (outcome === 'no_show') {
    return say(`Noted. Your interview slot comes back to you in ${NO_SHOW_RELEASE_HOURS} hours.`, [{ id: `emp:cards:${iv.job_id}`, title: 'See candidates' }]);
  }
  say(`Thanks. We will tell ${name} kindly.`);
  askRating(iv, say);
}

export async function offerDate(svc: Services, emp: Account | null, offerId: string, when: string, say: Say) {
  const o = employerOffer(svc, emp, offerId);
  if (!['tomorrow', 'monday', 'tbd'].includes(when)) throw notFound('Date not found');
  const name = offerCandidateName(o);
  const r = await sendOffer(svc, o.id, startDateWords(when, svc.clock.now()));
  if (!r.sent) return say(`The offer to ${name} was already sent, starting ${o.start_date ?? 'a date you agree'}.`);
  say(`Offer sent to ${name}, starting ${r.offer.start_date}. We will tell you when they answer.`);
  const iv = svc.db.get<{ id: string }>('SELECT id FROM interviews WHERE application_id = ?', o.application_id);
  if (iv) askRating(ivFor(svc, emp, iv.id), say);
}

export function rateTap(svc: Services, emp: Account | null, ivId: string, stars: string, say: Say) {
  const iv = ivFor(svc, emp, ivId);
  rateInterview(svc, emp, iv.id, Number(stars));
  say('Thanks, saved.', [{ id: `emp:cards:${iv.job_id}`, title: 'See candidates' }]);
}
