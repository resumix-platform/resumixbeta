// Employer actions on candidate cards, driven by button and list ids (see ids.ts):
// see cards for a job, open a card, skip, unlock contact (quote, then confirm), book an interview.
// Every action looks the application up again under the employer's own organisation, so an id
// typed or forged by someone else finds nothing.
import type { Services } from '../services.ts';
import type { Account } from '../domain/accounts.ts';
import type { Button, List } from '../integrations/whatsapp.ts';
import { applicants, addSlots, bookForCandidate, listSlots, quoteAction, unlockCard } from '../domain/hiring.ts';
import { activeWorkspace, employerCardView, type OrgRow } from '../domain/profiles.ts';
import { notFound } from '../lib/http.ts';
import { parseJson } from '../db/db.ts';
import { DAY, IST_OFFSET_MIN, MIN, fmtIst } from '../lib/time.ts';

/** Book all books at most this many top candidates in one go. */
export const BOOK_ALL_MAX = 5;

export type Say = (body: string, buttons?: (string | Button)[], list?: List) => void;

type OwnedApp = { id: string; job_id: string; card_id: string; status: string; title: string; screen_score: number | null; screen_reasons: string | null; candidate_account_id: string; candidate_phone: string };

/** Who pays: the employer's business, or the agency itself (its client workspaces share its wallet). */
export function payerOrg(svc: Services, emp: Account | null): OrgRow {
  const kind = emp?.type === 'employer' ? 'employer' : emp?.type === 'agency' ? 'agency' : null;
  const org = kind ? svc.db.get<OrgRow>('SELECT * FROM organisations WHERE owner_account_id = ? AND kind = ?', emp!.id, kind) : undefined;
  if (!org) throw notFound('Business not found');
  return org;
}

export function employerOrg(svc: Services, emp: Account | null): OrgRow {
  // An agency hires inside the client workspace it is working in; it pays from the agency wallet.
  const org = emp?.type === 'employer' ? svc.db.get<OrgRow>(`SELECT * FROM organisations WHERE owner_account_id = ? AND kind = 'employer'`, emp.id)
    : emp?.type === 'agency' ? (activeWorkspace(svc, emp) as OrgRow | undefined) : undefined;
  if (!org) throw notFound('Application not found');
  return org;
}

function ownedApp(svc: Services, emp: Account | null, appId: string): { org: OrgRow; app: OwnedApp } {
  const org = employerOrg(svc, emp);
  const app = svc.db.get<OwnedApp & { org_id: string }>(
    `SELECT ap.*, j.title, j.org_id, a.phone AS candidate_phone FROM applications ap JOIN jobs j ON j.id = ap.job_id
     JOIN accounts a ON a.id = ap.candidate_account_id WHERE ap.id = ?`, appId,
  );
  if (!app || app.org_id !== org.id) throw notFound('Application not found');
  return { org, app };
}

export const shortName = (n: string | null) => (n ?? 'Candidate').slice(0, 24);

/** Jobs list for an employer who taps Hire staff and already has jobs. */
export function jobsMenu(svc: Services, emp: Account, say: Say): boolean {
  let org: OrgRow;
  try { org = employerOrg(svc, emp); } catch { return false; }
  const jobs = svc.db.all<{ id: string; title: string; status: string; n: number }>(
    `SELECT j.id, j.title, j.status, (SELECT COUNT(*) FROM applications ap WHERE ap.job_id = j.id AND ap.status IN ('applied','shortlisted','invited') AND ap.employer_skipped_at IS NULL) AS n
     FROM jobs j WHERE j.org_id = ? AND j.status IN ('live','review','paused') ORDER BY j.created_at DESC LIMIT 9`, org.id,
  );
  if (!jobs.length) return false;
  say(
    `Your jobs at ${org.name}. Tap a job to see its candidates, or post a new one.`,
    undefined,
    { button: 'See jobs', rows: [...jobs.map((j) => ({ id: `emp:cards:${j.id}`, title: j.title.slice(0, 24), description: `${j.n} to review · ${j.status}` })), { id: 'emp:newjob', title: 'Post a new job' }] },
  );
  return true;
}

/** Top 10 candidates for a job, best AI score first, skipped ones left out. */
export function cardsList(svc: Services, emp: Account | null, jobId: string, say: Say, intro = '') {
  employerOrg(svc, emp);
  const all = applicants(svc, emp!, jobId);
  const skipped = new Set(svc.db.all<{ id: string }>('SELECT id FROM applications WHERE job_id = ? AND employer_skipped_at IS NOT NULL', jobId).map((r) => r.id));
  const openAll = all.applicants.filter((a) => ['applied', 'shortlisted', 'invited'].includes(a.status) && !skipped.has(a.id));
  const open = openAll.slice(0, 8);
  const head = intro ? `${intro}\n\n` : '';
  if (!open.length) return say(`${head}No candidates to review for ${all.job.title} right now. We will message you when someone applies.`, [{ id: `emp:job:${jobId}`, title: 'Manage this job' }]);
  // Two extra rows: book the top few in one go, and pause or close the job.
  const extra = [
    ...(openAll.length >= 2 ? [{ id: `emp:bookall:${jobId}`, title: `Book top ${Math.min(BOOK_ALL_MAX, openAll.length)} interviews`, description: 'One quote, then book them all' }] : []),
    { id: `emp:job:${jobId}`, title: 'Manage this job', description: 'Pause or close it' },
  ];
  say(
    `${head}${open.length} candidate${open.length > 1 ? 's' : ''} for ${all.job.title}. Tap one to see the card.`,
    undefined,
    {
      button: 'See candidates',
      rows: open.map((a) => ({
        id: `card:open:${a.id}`,
        title: shortName(a.card.name),
        description: [a.ai_score != null ? `Match ${a.ai_score}%` : null, a.card.skills.slice(0, 3).join(', ')].filter(Boolean).join(' · '),
      })).concat(extra),
    },
  );
}

export function openCard(svc: Services, emp: Account | null, appId: string, say: Say) {
  const { org, app } = ownedApp(svc, emp, appId);
  const c = employerCardView(svc, org.id, app.card_id);
  const reasons = parseJson<string[]>(app.screen_reasons, []);
  const lines = [
    `${c.name ?? 'Candidate'}${c.unlocked && c.phone ? `, ${c.phone}` : ''}`,
    [c.area, c.city].filter(Boolean).join(', '),
    c.years_exp != null ? `${c.years_exp} years experience` : null,
    c.skills.length ? `Skills: ${c.skills.slice(0, 8).join(', ')}` : null,
    c.expected_salary ? `Expects ₹${Number(c.expected_salary).toLocaleString('en-IN')} a month` : null,
    app.screen_score != null ? `AI match for ${app.title}: ${app.screen_score}%${reasons.length ? `. ${reasons.slice(0, 2).join('. ')}` : ''}` : null,
  ].filter(Boolean);
  say(lines.join('\n'), [
    { id: `card:book:${app.id}`, title: 'Book interview' },
    { id: `card:skip:${app.id}`, title: 'Skip' },
    { id: `card:unlock:${app.id}`, title: c.unlocked ? 'Show contact' : 'Unlock contact' },
  ]);
}

export function skipCard(svc: Services, emp: Account | null, appId: string, say: Say) {
  const { app } = ownedApp(svc, emp, appId);
  svc.db.run('UPDATE applications SET employer_skipped_at = ? WHERE id = ? AND employer_skipped_at IS NULL', svc.clock.now(), app.id);
  svc.track('card_skipped', emp!.id, { application_id: app.id });
  return cardsList(svc, emp, app.job_id, say, 'Skipped. The candidate is not told.');
}

/** First tap: show what unlocking costs. Nothing is charged until the confirm button. */
export function unlockQuote(svc: Services, emp: Account | null, appId: string, say: Say) {
  const { org, app } = ownedApp(svc, emp, appId);
  const c = employerCardView(svc, org.id, app.card_id);
  if (c.unlocked) return say(`${c.name}: ${c.phone}`, [{ id: `card:book:${app.id}`, title: 'Book interview' }]);
  const q = quoteAction(svc, emp!, 'card_unlock');
  const back = { id: `card:open:${app.id}`, title: 'Not now' };
  if (q.free_units > 0) return say(`Unlocking ${c.name}'s phone number is free, from your free unlocks this month.`, [{ id: `card:unlock_ok:${app.id}`, title: 'Yes, unlock' }, back]);
  if (!q.enough) return say(`Unlocking costs ${q.credits} credits and your balance is ${q.balance_before}. Tap Top up to buy credits.`, [{ id: 'pay:packs', title: 'Top up' }, back]);
  say(`Unlocking ${c.name}'s phone number costs ${q.credits} credits. Balance after: ${q.balance_after} credits.`, [{ id: `card:unlock_ok:${app.id}`, title: 'Yes, unlock' }, back]);
}

export async function unlockConfirm(svc: Services, emp: Account | null, appId: string, say: Say) {
  const { org, app } = ownedApp(svc, emp, appId);
  const already = !!svc.db.get('SELECT 1 FROM unlocks WHERE org_id = ? AND card_id = ?', org.id, app.card_id);
  const r = unlockCard(svc, emp!, app.card_id);
  if (!already) {
    await svc.wa.send({
      phone: app.candidate_phone, accountId: app.candidate_account_id, kind: 'template', template: 'resumix_card_unlocked',
      params: [org.name, app.title], buttonIds: [`job:see:${app.job_id}`],
    });
  }
  const cost = already ? 'Already unlocked, no charge.' : r.charged ? `${r.charged} credits used.` : 'From your free unlocks.';
  say(`${r.card.name}: ${r.card.phone}\n${cost}`, [{ id: `card:book:${app.id}`, title: 'Book interview' }, { id: `emp:cards:${app.job_id}`, title: 'Next candidate' }]);
}

/** IST start of a window: today at `hour` if it is at least 30 minutes away, else tomorrow. */
export function windowStart(now: number, hour: number, tomorrow = false): number {
  const ist = new Date(now + IST_OFFSET_MIN * MIN);
  const today = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hour) - IST_OFFSET_MIN * MIN;
  return tomorrow || today < now + 30 * MIN ? today + DAY : today;
}

export const WINDOWS: Record<string, { hour: number; tomorrow?: boolean; title: string }> = {
  '14': { hour: 14, title: '2 to 4 PM' },
  '16': { hour: 16, title: '4 to 6 PM' },
  t11: { hour: 11, tomorrow: true, title: 'Tomorrow 11 to 1' },
};

export function bookStart(svc: Services, emp: Account | null, appId: string, say: Say) {
  const { org, app } = ownedApp(svc, emp, appId);
  const c = employerCardView(svc, org.id, app.card_id);
  const slots = listSlots(svc, app.job_id).slice(0, 2) as any[];
  if (slots.length) {
    return say(`Pick a time for ${c.name}.`, [
      ...slots.map((s) => ({ id: `card:slot:${app.id}:${s.id}`, title: timeTitle(s.starts_at, svc.clock.now()) })),
      { id: `slotwin:${app.id}:14`, title: 'Other time' },
    ]);
  }
  const now = svc.clock.now();
  say(
    `What time should ${c.name} come? Pick a 2-hour window and I will make 30-minute slots in it.`,
    Object.entries(WINDOWS).map(([k, w]) => ({ id: `slotwin:${app.id}:${k}`, title: k === 't11' ? w.title : `${dayWord(windowStart(now, w.hour), now)} ${w.title}`.slice(0, 20) })),
  );
}

export function slotWindow(svc: Services, emp: Account | null, appId: string, key: string, say: Say) {
  const { app } = ownedApp(svc, emp, appId);
  const w = WINDOWS[key];
  if (!w) throw notFound('Window not found');
  const start = windowStart(svc.clock.now(), w.hour, w.tomorrow);
  addSlots(svc, emp!, app.job_id, [0, 1, 2, 3].map((i) => ({ starts_at: start + i * 30 * MIN, duration_min: 30 })));
  const slots = (listSlots(svc, app.job_id) as any[]).filter((s) => s.starts_at >= start && s.starts_at < start + 2 * 60 * MIN).slice(0, 3);
  say(`Slots made for ${fmtIst(start).replace(/,? \d.*$/, '')}. Pick one.`, slots.map((s) => ({ id: `card:slot:${app.id}:${s.id}`, title: timeTitle(s.starts_at, svc.clock.now()) })));
}

export async function bookSlot(svc: Services, emp: Account | null, appId: string, slotId: string, say: Say) {
  const { org, app } = ownedApp(svc, emp, appId);
  const iv = await bookForCandidate(svc, emp!, app.id, slotId);
  const c = employerCardView(svc, org.id, app.card_id);
  say(`Booked: ${c.name} for ${app.title}, ${fmtIst(iv.starts_at)}. We sent them the details and will remind them.`, [{ id: `emp:cards:${app.job_id}`, title: 'Next candidate' }]);
}

export function dayWord(ms: number, now: number) {
  return Math.floor((ms + IST_OFFSET_MIN * MIN) / DAY) === Math.floor((now + IST_OFFSET_MIN * MIN) / DAY) ? 'Today' : 'Tomorrow';
}
export function timeTitle(ms: number, now: number) {
  const t = fmtIst(ms).match(/\d{1,2}:\d{2} [AP]M/)?.[0] ?? fmtIst(ms);
  return (dayWord(ms, now) === 'Today' ? t : `${fmtIst(ms).split(',')[0]} ${t}`).slice(0, 20);
}
