// Jobs, applications, card unlocks, interview slots, interviews and AI text interviews.
//
// Money rule: every paid action shows its price and the balance after it first (quote), then
// reserves with an idempotency key, and captures only when the thing actually happened.
import type { Services } from '../services.ts';
import type { Account } from './accounts.ts';
import { cardFor, employerCardView, firstNameInitial, orgFor, type CardRow } from './profiles.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/http.ts';
import { randomId } from '../lib/crypto.ts';
import { parseJson } from '../db/db.ts';
import { DAY, HOUR, MIN, fmtIst } from '../lib/time.ts';
import { CREDIT_PRICES, NO_SHOW_RELEASE_HOURS, type Action } from './pricing.ts';
import { createDraftOffer } from './offers.ts';

export type JobRow = {
  id: string; org_id: string; title: string; description: string; city: string; area: string | null; work_mode: string;
  salary_min: number; salary_max: number; skills: string; languages: string; min_years: number; headcount: number;
  interview_type: string; status: string; review_note: string | null; boost: string | null; boost_until: number | null;
  created_at: number; live_at: number | null; expires_at: number | null;
};
export type AppRow = {
  id: string; job_id: string; candidate_account_id: string; card_id: string; source: string; screen_status: string;
  screen_score: number | null; screen_reasons: string | null; status: string; created_at: number; updated_at: number;
};

const JOB_DAYS = 30;
const clean = (s: unknown, max = 200) => (typeof s === 'string' ? s.trim().slice(0, max) : '');
const list = (v: unknown, max = 15) => (Array.isArray(v) ? [...new Set(v.map((x) => clean(x, 40).toLowerCase()).filter(Boolean))].slice(0, max) : []);

function jobView(j: JobRow, extra: Record<string, unknown> = {}) {
  return {
    id: j.id, org_id: j.org_id, title: j.title, description: j.description, city: j.city, area: j.area, work_mode: j.work_mode,
    salary_min: j.salary_min, salary_max: j.salary_max, skills: parseJson<string[]>(j.skills, []), languages: parseJson<string[]>(j.languages, []),
    min_years: j.min_years, headcount: j.headcount, interview_type: j.interview_type, status: j.status, review_note: j.review_note,
    boost: j.boost_until && j.boost_until > Date.now() ? j.boost : null, created_at: j.created_at, live_at: j.live_at, expires_at: j.expires_at,
    ...extra,
  };
}

// ---- Jobs -------------------------------------------------------------------------------------

export function quoteAction(svc: Services, a: Account, action: Action, units = 1) {
  const org = orgFor(svc, a);
  if (!(action in CREDIT_PRICES)) throw badRequest('unknown_action');
  return svc.wallet.quote(org.id, action, units);
}

export async function draftJd(svc: Services, a: Account, body: any) {
  const org = orgFor(svc, a);
  return svc.ai.writeJd({
    title: clean(body.title, 80) || 'Staff', city: clean(body.city, 60) || org.city || '', area: clean(body.area, 60),
    salary_min: Number(body.salary_min) || 0, salary_max: Number(body.salary_max) || 0, skills: list(body.skills),
    min_years: Number(body.min_years) || 0, work_mode: clean(body.work_mode, 20) || 'on site', org_name: org.name,
  });
}

/** Creates a job in review. The job checker agent puts it live (and captures the post credit). */
export async function createJob(svc: Services, a: Account, body: any) {
  const org = orgFor(svc, a);
  const title = clean(body.title, 80);
  const city = clean(body.city, 60) || org.city || '';
  const smin = Math.round(Number(body.salary_min));
  const smax = Math.round(Number(body.salary_max));
  if (!title || !city) throw badRequest('invalid_input', 'Job title and city are required');
  if (!(smin > 0 && smax >= smin)) throw badRequest('invalid_salary', 'Enter a monthly salary range, minimum first');
  const id = randomId('job_');
  const now = svc.clock.now();
  const description = clean(body.description, 3000) || (await draftJd(svc, a, body));
  // Reserve the post (free allowance first). Released if the post is rejected.
  const res = svc.wallet.reserve(org.id, 'job_post', { idemKey: `job_post:${id}`, actor: a.id, ref: id });
  svc.db.run(
    `INSERT INTO jobs (id, org_id, title, description, city, area, work_mode, salary_min, salary_max, skills, languages, min_years, headcount, interview_type, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review', ?)`,
    id, org.id, title, description, city, clean(body.area, 60) || null, ['onsite', 'remote', 'hybrid'].includes(body.work_mode) ? body.work_mode : 'onsite',
    smin, smax, JSON.stringify(list(body.skills)), JSON.stringify(list(body.languages, 6)), Math.max(0, Number(body.min_years) || 0),
    Math.max(1, Math.min(500, Number(body.headcount) || 1)), ['video', 'in_person', 'phone', 'ai_text'].includes(body.interview_type) ? body.interview_type : 'video', now,
  );
  svc.enqueue('job_checker', `check:${id}`, { job_id: id, reservation_id: res.id });
  svc.track('job_created', a.id, { job_id: id });
  return jobView(svc.db.get<JobRow>('SELECT * FROM jobs WHERE id = ?', id)!, { charge: { reservation_id: res.id, credits: res.credits, free: res.quota_units > 0 } });
}

export function updateJobStatus(svc: Services, a: Account, jobId: string, status: 'paused' | 'live' | 'closed') {
  const org = orgFor(svc, a);
  const j = svc.db.get<JobRow>('SELECT * FROM jobs WHERE id = ? AND org_id = ?', jobId, org.id);
  if (!j) throw notFound('Job not found');
  const allowed: Record<string, string[]> = { live: ['paused', 'closed'], paused: ['live', 'closed'], review: ['closed'], draft: ['closed'] };
  if (!allowed[j.status]?.includes(status)) throw conflict('bad_transition', `A ${j.status} job cannot be set to ${status}`);
  svc.db.run('UPDATE jobs SET status = ? WHERE id = ?', status, j.id);
  return jobView({ ...j, status });
}

export function employerJobs(svc: Services, a: Account) {
  const org = orgFor(svc, a);
  const rows = svc.db.all<JobRow & { apps: number; new_apps: number }>(
    `SELECT j.*, (SELECT COUNT(*) FROM applications WHERE job_id = j.id) AS apps,
            (SELECT COUNT(*) FROM applications WHERE job_id = j.id AND status = 'applied') AS new_apps
     FROM jobs j WHERE j.org_id = ? ORDER BY j.created_at DESC`, org.id,
  );
  return rows.map((j) => jobView(j, { applicants: j.apps, new_applicants: j.new_apps }));
}

export function searchJobs(svc: Services, q: { city?: string; q?: string; salary_min?: number; page?: number }) {
  const now = svc.clock.now();
  const where = [`j.status = 'live'`, `(j.expires_at IS NULL OR j.expires_at > ?)`];
  const params: unknown[] = [now];
  if (q.city) { where.push('LOWER(j.city) = LOWER(?)'); params.push(q.city); }
  if (q.salary_min) { where.push('j.salary_max >= ?'); params.push(q.salary_min); }
  if (q.q) { where.push('(LOWER(j.title) LIKE ? OR LOWER(j.skills) LIKE ? OR LOWER(j.description) LIKE ?)'); const like = `%${q.q.toLowerCase()}%`; params.push(like, like, like); }
  const page = Math.max(1, q.page ?? 1);
  const rows = svc.db.all<JobRow & { org_name: string; org_verified: string }>(
    `SELECT j.*, o.name AS org_name, o.verification AS org_verified FROM jobs j JOIN organisations o ON o.id = j.org_id
     WHERE ${where.join(' AND ')}
     ORDER BY CASE WHEN j.boost_until > ? THEN 0 ELSE 1 END, j.live_at DESC LIMIT 20 OFFSET ?`,
    ...params, now, (page - 1) * 20,
  );
  return rows.map((j) => jobView(j, { org_name: j.org_name, org_verified: j.org_verified === 'verified' }));
}

export function getJob(svc: Services, jobId: string) {
  const j = svc.db.get<JobRow & { org_name: string; org_verified: string; org_area: string | null }>(
    'SELECT j.*, o.name AS org_name, o.verification AS org_verified, o.area AS org_area FROM jobs j JOIN organisations o ON o.id = j.org_id WHERE j.id = ?', jobId,
  );
  if (!j || !['live', 'paused', 'closed'].includes(j.status)) throw notFound('Job not found');
  return jobView(j, { org_name: j.org_name, org_verified: j.org_verified === 'verified' });
}

// ---- Applications -----------------------------------------------------------------------------

export async function apply(svc: Services, a: Account, jobId: string, source = 'web') {
  if (a.type !== 'candidate') throw forbidden('Sign in as a job seeker to apply');
  svc.limit(`apply:${a.id}`, 30, DAY);
  const card = cardFor(svc, a.id);
  const job = svc.db.get<JobRow & { org_name: string; owner: string }>(
    'SELECT j.*, o.name AS org_name, o.owner_account_id AS owner FROM jobs j JOIN organisations o ON o.id = j.org_id WHERE j.id = ?', jobId,
  );
  if (!job || job.status !== 'live') throw badRequest('job_closed', 'This job is not taking applications');
  const skills = parseJson<string[]>(card.skills, []);
  if (!card.resume_text && skills.length === 0) throw badRequest('card_incomplete', 'Add your skills or upload a resume before applying');
  const existing = svc.db.get<AppRow>('SELECT * FROM applications WHERE job_id = ? AND candidate_account_id = ?', jobId, a.id);
  if (existing) return { application: existing, already: true };
  const id = randomId('app_');
  const now = svc.clock.now();
  svc.db.run(
    `INSERT INTO applications (id, job_id, candidate_account_id, card_id, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id, jobId, a.id, card.id, source, now, now,
  );
  svc.enqueue('screener', `screen:${id}`, { application_id: id });
  svc.enqueue('notifier', `new_applicants:${jobId}:${Math.floor(now / HOUR)}`, { job_id: jobId }, now + 10 * MIN);
  const name = parseJson<{ name?: string }>(card.fields, {}).name?.split(' ')[0] ?? 'there';
  // No approved template for this; the bot already confirms applications made on WhatsApp.
  if (source !== 'whatsapp' && svc.wa.windowOpen(a.phone)) {
    await svc.wa.send({ phone: a.phone, accountId: a.id, kind: 'reply', body: `Vanakkam ${name}! Your application for ${job.title} at ${job.org_name} is in. We will tell you as soon as they reply.` });
  }
  svc.track('applied', a.id, { job_id: jobId, source });
  return { application: svc.db.get<AppRow>('SELECT * FROM applications WHERE id = ?', id)!, already: false };
}

export function myApplications(svc: Services, a: Account) {
  return svc.db.all(
    `SELECT ap.id, ap.status, ap.created_at, ap.updated_at, j.id AS job_id, j.title, j.city, j.salary_min, j.salary_max, o.name AS org_name,
            i.id AS interview_id, i.starts_at AS interview_at, i.status AS interview_status,
            CASE WHEN i.status = 'booked' THEN i.checkin_code END AS interview_checkin_code,
            ai.id AS ai_interview_id, ai.status AS ai_interview_status
     FROM applications ap JOIN jobs j ON j.id = ap.job_id JOIN organisations o ON o.id = j.org_id
     LEFT JOIN interviews i ON i.application_id = ap.id
     LEFT JOIN ai_interviews ai ON ai.application_id = ap.id
     WHERE ap.candidate_account_id = ? ORDER BY ap.created_at DESC`, a.id,
  );
}

export function withdraw(svc: Services, a: Account, appId: string) {
  const app = svc.db.get<AppRow>('SELECT * FROM applications WHERE id = ? AND candidate_account_id = ?', appId, a.id);
  if (!app) throw notFound('Application not found');
  if (['hired', 'not_selected', 'withdrawn'].includes(app.status)) throw conflict('finished', 'This application is already closed');
  svc.db.run(`UPDATE applications SET status = 'withdrawn', updated_at = ? WHERE id = ?`, svc.clock.now(), app.id);
  const iv = svc.db.get<{ id: string; reservation_id: string | null; slot_id: string; status: string }>('SELECT * FROM interviews WHERE application_id = ?', app.id);
  if (iv && iv.status === 'booked') cancelInterview(svc, iv.id, a.id, 'candidate_withdrew');
  return { ok: true };
}

function ownedApp(svc: Services, a: Account, appId: string) {
  const org = orgFor(svc, a);
  const app = svc.db.get<AppRow & { org_id: string; title: string; candidate_phone: string }>(
    `SELECT ap.*, j.org_id, j.title, acc.phone AS candidate_phone FROM applications ap JOIN jobs j ON j.id = ap.job_id
     JOIN accounts acc ON acc.id = ap.candidate_account_id WHERE ap.id = ?`, appId,
  );
  if (!app || app.org_id !== org.id) throw notFound('Application not found');
  return { org, app };
}

export function applicants(svc: Services, a: Account, jobId: string) {
  const org = orgFor(svc, a);
  const job = svc.db.get<JobRow>('SELECT * FROM jobs WHERE id = ? AND org_id = ?', jobId, org.id);
  if (!job) throw notFound('Job not found');
  const apps = svc.db.all<AppRow>('SELECT * FROM applications WHERE job_id = ? ORDER BY COALESCE(screen_score, -1) DESC, created_at', jobId);
  return {
    job: jobView(job),
    applicants: apps.map((ap) => ({
      id: ap.id,
      status: ap.status,
      applied_at: ap.created_at,
      screen_status: ap.screen_status,
      ai_score: ap.screen_score,
      ai_reasons: parseJson<string[]>(ap.screen_reasons, []),
      card: employerCardView(svc, org.id, ap.card_id),
      interview: svc.db.get('SELECT id, starts_at, status, outcome, checked_in_at FROM interviews WHERE application_id = ?', ap.id) ?? null,
      ai_interview: svc.db.get('SELECT id, status, score, summary FROM ai_interviews WHERE application_id = ?', ap.id) ?? null,
    })),
  };
}

/** Unlock contact details. Idempotent per organisation and card: never charged twice. */
export function unlockCard(svc: Services, a: Account, cardId: string) {
  const org = orgFor(svc, a);
  const card = svc.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', cardId);
  if (!card) throw notFound('Card not found');
  const already = svc.db.get('SELECT 1 FROM unlocks WHERE org_id = ? AND card_id = ?', org.id, cardId);
  if (already) return { charged: 0, card: employerCardView(svc, org.id, cardId) };
  employerCardView(svc, org.id, cardId); // visibility check
  const res = svc.db.tx(() => {
    const r = svc.wallet.charge(org.id, 'card_unlock', { idemKey: `unlock:${org.id}:${cardId}`, actor: a.id, ref: cardId });
    svc.db.run('INSERT OR IGNORE INTO unlocks (id, org_id, card_id, by_account_id, reservation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', randomId('unl_'), org.id, cardId, a.id, r.id, svc.clock.now());
    return r;
  });
  svc.track('card_unlocked', a.id, { card_id: cardId, credits: res.credits });
  return { charged: res.credits, free: res.quota_units > 0, card: employerCardView(svc, org.id, cardId) };
}

export async function shortlist(svc: Services, a: Account, appId: string) {
  const { app } = ownedApp(svc, a, appId);
  if (!['applied', 'shortlisted'].includes(app.status)) throw conflict('bad_status', `Already ${app.status.replace('_', ' ')}`);
  svc.db.run(`UPDATE applications SET status = 'shortlisted', updated_at = ? WHERE id = ?`, svc.clock.now(), app.id);
  const card = svc.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', app.card_id)!;
  const name = parseJson<{ name?: string }>(card.fields, {}).name?.split(' ')[0] ?? 'there';
  // No approved "shortlisted, pick a slot" template yet (proposed in the spec). Outside the 24-hour
  // window this is held in the outbox so the admin panel shows it was not delivered.
  await svc.wa.send({ phone: app.candidate_phone, accountId: app.candidate_account_id, kind: 'reply', body: `Good news ${name}, you are shortlisted for ${app.title}. Pick an interview time here: ${svc.cfg.baseUrl}/app#/book/${app.id}` });
  svc.track('shortlisted', a.id, { application_id: app.id });
  return { ok: true };
}

export function reject(svc: Services, a: Account, appId: string) {
  const { app } = ownedApp(svc, a, appId);
  if (['hired', 'not_selected', 'withdrawn'].includes(app.status)) throw conflict('finished', 'This application is already closed');
  svc.db.run(`UPDATE applications SET status = 'not_selected', updated_at = ? WHERE id = ?`, svc.clock.now(), app.id);
  svc.enqueue('notifier', `result:${app.id}`, { application_id: app.id, outcome: 'not_selected' });
  return { ok: true };
}

// ---- Slots and interviews ---------------------------------------------------------------------

export function addSlots(svc: Services, a: Account, jobId: string, slots: { starts_at: number; duration_min?: number; capacity?: number }[]) {
  const org = orgFor(svc, a);
  const job = svc.db.get<JobRow>('SELECT * FROM jobs WHERE id = ? AND org_id = ?', jobId, org.id);
  if (!job) throw notFound('Job not found');
  if (!Array.isArray(slots) || !slots.length || slots.length > 50) throw badRequest('invalid_input', 'Send 1 to 50 slots');
  const now = svc.clock.now();
  for (const s of slots) {
    if (!(Number(s.starts_at) > now + 30 * MIN)) throw badRequest('slot_in_past', 'Slots must start at least 30 minutes from now');
  }
  for (const s of slots) {
    svc.db.run(
      'INSERT INTO slots (id, job_id, starts_at, duration_min, capacity, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      randomId('slt_'), jobId, Number(s.starts_at), Math.max(10, Math.min(120, Number(s.duration_min) || 20)), Math.max(1, Math.min(20, Number(s.capacity) || 1)), now,
    );
  }
  return listSlots(svc, jobId, true);
}

export function listSlots(svc: Services, jobId: string, includeFull = false) {
  return svc.db.all(
    `SELECT id, starts_at, duration_min, capacity, booked FROM slots WHERE job_id = ? AND starts_at > ? ${includeFull ? '' : 'AND booked < capacity'} ORDER BY starts_at`,
    jobId, svc.clock.now(),
  ).map((s: any) => ({ ...s, label: fmtIst(s.starts_at) }));
}

type BookableApp = AppRow & { title: string; org_id: string; org_name: string; interview_type: string; org_area: string | null; org_city: string | null; candidate_phone: string };
const BOOKABLE_SQL = `SELECT ap.*, j.title, j.org_id, j.interview_type, o.name AS org_name, o.area AS org_area, o.city AS org_city, acc.phone AS candidate_phone
  FROM applications ap JOIN jobs j ON j.id = ap.job_id JOIN organisations o ON o.id = j.org_id JOIN accounts acc ON acc.id = ap.candidate_account_id WHERE ap.id = ?`;

/** Candidate books a slot. Employer credits for the slot are reserved now, captured after the interview. */
export async function book(svc: Services, a: Account, appId: string, slotId: string) {
  const app = svc.db.get<BookableApp>(BOOKABLE_SQL + ' AND ap.candidate_account_id = ?', appId, a.id);
  if (!app) throw notFound('Application not found');
  if (!['shortlisted', 'invited'].includes(app.status)) throw conflict('not_invited', 'This employer has not invited you to book yet');
  return bookCore(svc, app, slotId, a.id);
}

/** Employer books an interview straight from a candidate card (WhatsApp "Book interview"). */
export async function bookForCandidate(svc: Services, emp: Account, appId: string, slotId: string) {
  const org = orgFor(svc, emp);
  const app = svc.db.get<BookableApp>(BOOKABLE_SQL, appId);
  if (!app || app.org_id !== org.id) throw notFound('Application not found');
  if (!['applied', 'shortlisted', 'invited'].includes(app.status)) throw conflict('bad_status', `This candidate is already ${statusWord(app.status)}`);
  // The check-in code is the candidate's proof they came, so the employer never gets it back.
  const { checkin_code: _code, ...iv } = await bookCore(svc, app, slotId, emp.id) as { id: string; starts_at: number; checkin_code?: string };
  return iv;
}

const statusWord = (s: string) => s.replace('_', ' ');

async function bookCore(svc: Services, app: BookableApp, slotId: string, actor: string) {
  const slot = svc.db.get<SlotRow>('SELECT * FROM slots WHERE id = ?', slotId);
  if (!slot || slot.job_id !== app.job_id) throw notFound('Slot not found');
  if (slot.starts_at < svc.clock.now() + 30 * MIN) throw conflict('slot_too_soon', 'Pick a slot at least 30 minutes away');
  // One interview row per application (UNIQUE). Booking again after a cancel reuses that row.
  const old = svc.db.get<{ id: string; status: string }>('SELECT id, status FROM interviews WHERE application_id = ?', app.id);
  if (old && old.status !== 'cancelled') throw conflict('already_booked', 'This candidate already has an interview');
  const ivId = old?.id ?? randomId('int_');
  // Each booking needs its own credit hold; a released hold is never reused.
  const holds = svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM reservations WHERE idem_key = ? OR idem_key LIKE ?', `slot:${app.id}`, `slot:${app.id}:%`)!.n;
  const idemKey = holds ? `slot:${app.id}:${holds}` : `slot:${app.id}`;
  const now = svc.clock.now();
  svc.db.tx(() => {
    const took = svc.db.run('UPDATE slots SET booked = booked + 1 WHERE id = ? AND booked < capacity', slotId);
    if (took.changes !== 1) throw conflict('slot_full', 'That slot was just taken. Pick another.');
    const res = svc.wallet.reserve(app.org_id, 'interview_slot', { idemKey, actor, ref: ivId });
    if (old) {
      svc.db.run(
        `UPDATE interviews SET slot_id = ?, starts_at = ?, status = 'booked', reservation_id = ?, confirmed_at = NULL, reschedule_count = 0, reminder_sent_at = NULL, result_sent_at = NULL, checkin_code = ?, checked_in_at = NULL WHERE id = ?`,
        slotId, slot.starts_at, res.id, checkinCode(), ivId,
      );
    } else {
      svc.db.run(
        `INSERT INTO interviews (id, application_id, job_id, candidate_account_id, slot_id, starts_at, reservation_id, checkin_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ivId, app.id, app.job_id, app.candidate_account_id, slotId, slot.starts_at, res.id, checkinCode(), now,
      );
    }
    svc.db.run(`UPDATE applications SET status = 'booked', updated_at = ? WHERE id = ?`, now, app.id);
  });
  scheduleInterviewTasks(svc, ivId, slot.starts_at);
  await svc.wa.send({
    phone: app.candidate_phone, accountId: app.candidate_account_id, kind: 'template', template: 'resumix_interview_booked',
    params: [app.org_name, app.title, fmtIst(slot.starts_at)], buttonIds: [`iv:change:${ivId}`],
  });
  svc.track('interview_booked', actor, { interview_id: ivId });
  return svc.db.get<{ id: string; starts_at: number }>('SELECT * FROM interviews WHERE id = ?', ivId)!;
}

type SlotRow = { id: string; job_id: string; starts_at: number; capacity: number; booked: number };

/** Reminders a day, two hours and thirty minutes before; details two hours before; a result nudge
 * two days after. After a reschedule or rebooking the keys get a round number so they are new tasks. */
function scheduleInterviewTasks(svc: Services, ivId: string, startsAt: number) {
  const n = svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM agent_tasks WHERE task_key LIKE ? OR task_key LIKE ? OR task_key LIKE ?`, `remind:${ivId}:%`, `details:${ivId}%`, `result_nudge:${ivId}%`)!.n;
  const r = n ? `:r${n}` : '';
  const now = svc.clock.now();
  for (const [k, before] of [[1, DAY], [2, 2 * HOUR], [3, 30 * MIN]] as const) {
    const at = startsAt - before;
    if (at > now) svc.enqueue('scheduler', `remind:${ivId}${r}:${k}`, { interview_id: ivId, kind: 'reminder' }, at);
  }
  svc.enqueue('scheduler', `details:${ivId}${r}`, { interview_id: ivId, kind: 'details' }, Math.max(now, startsAt - 2 * HOUR));
  svc.enqueue('scheduler', `result_nudge:${ivId}${r}`, { interview_id: ivId, kind: 'result_nudge' }, startsAt + 2 * DAY);
}

function cancelInterviewTasks(svc: Services, ivId: string) {
  svc.db.run(
    `UPDATE agent_tasks SET status = 'cancelled' WHERE status = 'pending' AND (task_key LIKE ? OR task_key LIKE ? OR task_key LIKE ?)`,
    `remind:${ivId}:%`, `details:${ivId}%`, `result_nudge:${ivId}%`,
  );
}

export function cancelInterview(svc: Services, interviewId: string, actor: string, reason: string) {
  const iv = svc.db.get<{ id: string; slot_id: string; reservation_id: string | null; status: string; application_id: string }>('SELECT * FROM interviews WHERE id = ?', interviewId);
  if (!iv || iv.status !== 'booked') return false;
  svc.db.tx(() => {
    svc.db.run(`UPDATE interviews SET status = 'cancelled' WHERE id = ?`, iv.id);
    svc.db.run('UPDATE slots SET booked = MAX(0, booked - 1) WHERE id = ?', iv.slot_id);
    if (iv.reservation_id) svc.wallet.release(iv.reservation_id, actor, { reason });
    cancelInterviewTasks(svc, iv.id);
  });
  return true;
}

// ---- Interview actions from the candidate on WhatsApp -----------------------------------------

type CandIv = { id: string; application_id: string; job_id: string; slot_id: string; starts_at: number; status: string; reschedule_count: number;
  title: string; org_name: string; owner_account_id: string; employer_phone: string | null; card_fields: string };
const CAND_IV_SQL = `SELECT i.*, j.title, o.name AS org_name, o.owner_account_id, oa.phone AS employer_phone, c.fields AS card_fields
  FROM interviews i JOIN jobs j ON j.id = i.job_id JOIN organisations o ON o.id = j.org_id JOIN accounts oa ON oa.id = o.owner_account_id
  JOIN applications ap ON ap.id = i.application_id JOIN cards c ON c.id = ap.card_id WHERE i.id = ? AND i.candidate_account_id = ?`;

function candIv(svc: Services, a: Account, ivId: string) {
  const iv = svc.db.get<CandIv>(CAND_IV_SQL, ivId, a.id);
  if (!iv) throw notFound('Interview not found');
  return iv;
}
const candName = (iv: CandIv) => firstNameInitial(parseJson<{ name?: string }>(iv.card_fields, {}).name) ?? 'Your candidate';

/** "I'm ready": the candidate confirms; the employer hears it. */
export async function confirmInterview(svc: Services, a: Account, ivId: string) {
  const iv = candIv(svc, a, ivId);
  if (iv.status !== 'booked') throw conflict('not_booked', 'This interview is no longer booked. Reply STATUS to see your applications.');
  svc.db.run('UPDATE interviews SET confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ?', svc.clock.now(), iv.id);
  if (iv.employer_phone) await svc.wa.send({
    phone: iv.employer_phone, accountId: iv.owner_account_id, kind: 'template', template: 'resumix_candidate_confirmed',
    params: [candName(iv), iv.title, fmtIst(iv.starts_at)], buttonIds: [`card:open:${iv.application_id}`, `card:book:${iv.application_id}`],
  });
  return iv;
}

/** "I can't make it" or "Cancel interview": frees the slot, returns the credits and tells the employer. */
export async function candidateCancel(svc: Services, a: Account, ivId: string) {
  const iv = candIv(svc, a, ivId);
  if (!cancelInterview(svc, iv.id, a.id, 'candidate cannot make it')) throw conflict('not_booked', 'This interview is no longer booked.');
  svc.db.run(`UPDATE applications SET status = 'shortlisted', updated_at = ? WHERE id = ? AND status = 'booked'`, svc.clock.now(), iv.application_id);
  if (iv.employer_phone) await svc.wa.send({
    phone: iv.employer_phone, accountId: iv.owner_account_id, kind: 'template', template: 'resumix_candidate_cant_make_it',
    params: [candName(iv), iv.title, fmtIst(iv.starts_at)], buttonIds: [`card:book:${iv.application_id}`, `card:skip:${iv.application_id}`, `emp:cards:${iv.job_id}`],
  });
  return iv;
}

/** Other open slots of the same job, for "Change time". */
export function moveOptions(svc: Services, a: Account, ivId: string) {
  const iv = candIv(svc, a, ivId);
  if (iv.status !== 'booked') throw conflict('not_booked', 'This interview is no longer booked.');
  const slots = svc.db.all<SlotRow>(
    'SELECT * FROM slots WHERE job_id = ? AND id != ? AND booked < capacity AND starts_at > ? ORDER BY starts_at LIMIT 9',
    iv.job_id, iv.slot_id, svc.clock.now() + 30 * MIN,
  );
  return { iv, slots };
}

export const MAX_RESCHEDULES = 2;

/** Move a booked interview to another slot of the same job, at most twice. Same row, same credit hold. */
export async function rescheduleInterview(svc: Services, a: Account, ivId: string, slotId: string) {
  const iv = candIv(svc, a, ivId);
  if (iv.status !== 'booked') throw conflict('not_booked', 'This interview is no longer booked.');
  if (iv.reschedule_count >= MAX_RESCHEDULES) throw conflict('too_many_changes', 'You can change the time twice. Send PERSON and our team will help.');
  const slot = svc.db.get<SlotRow>('SELECT * FROM slots WHERE id = ?', slotId);
  if (!slot || slot.job_id !== iv.job_id || slot.id === iv.slot_id) throw notFound('Slot not found');
  if (slot.starts_at < svc.clock.now() + 30 * MIN) throw conflict('slot_too_soon', 'Pick a slot at least 30 minutes away');
  svc.db.tx(() => {
    const took = svc.db.run('UPDATE slots SET booked = booked + 1 WHERE id = ? AND booked < capacity', slot.id);
    if (took.changes !== 1) throw conflict('slot_full', 'That slot was just taken. Pick another.');
    svc.db.run('UPDATE slots SET booked = MAX(0, booked - 1) WHERE id = ?', iv.slot_id);
    svc.db.run('UPDATE interviews SET slot_id = ?, starts_at = ?, reschedule_count = reschedule_count + 1, confirmed_at = NULL, reminder_sent_at = NULL WHERE id = ?', slot.id, slot.starts_at, iv.id);
    cancelInterviewTasks(svc, iv.id);
  });
  scheduleInterviewTasks(svc, iv.id, slot.starts_at);
  await svc.wa.send({
    phone: a.phone, accountId: a.id, kind: 'template', template: 'resumix_interview_booked',
    params: [iv.org_name, iv.title, fmtIst(slot.starts_at)], buttonIds: [`iv:change:${iv.id}`],
  });
  if (iv.employer_phone) await svc.wa.send({
    phone: iv.employer_phone, accountId: iv.owner_account_id, kind: 'reply',
    body: `${candName(iv)} moved the ${iv.title} interview from ${fmtIst(iv.starts_at)} to ${fmtIst(slot.starts_at)}.`,
    buttons: [{ id: `card:open:${iv.application_id}`, title: 'See card' }],
  });
  svc.track('interview_rescheduled', a.id, { interview_id: iv.id });
  return { ...iv, starts_at: slot.starts_at };
}

/** Employer records how the interview went. Hired or not selected captures the slot credits. */
export function recordOutcome(svc: Services, a: Account, interviewId: string, outcome: 'hired' | 'not_selected' | 'no_show') {
  const org = orgFor(svc, a);
  const iv = svc.db.get<{ id: string; application_id: string; job_id: string; candidate_account_id: string; reservation_id: string | null; status: string; starts_at: number; checked_in_at: number | null }>(
    'SELECT i.* FROM interviews i JOIN jobs j ON j.id = i.job_id WHERE i.id = ? AND j.org_id = ?', interviewId, org.id,
  );
  if (!iv) throw notFound('Interview not found');
  if (iv.status !== 'booked') throw conflict('already_recorded', 'The result is already recorded');
  if (iv.starts_at > svc.clock.now()) throw conflict('not_yet', 'You can record the result after the interview starts');
  if (outcome === 'no_show' && iv.checked_in_at) throw conflict('checked_in', 'The candidate checked in with their code, so they came. Pick Hired or Not selected.');
  const now = svc.clock.now();
  let offerId: string | null = null;
  svc.db.tx(() => {
    if (outcome === 'no_show') {
      svc.db.run(`UPDATE interviews SET status = 'no_show' WHERE id = ?`, iv.id);
      svc.enqueue('scheduler', `noshow_release:${iv.id}`, { interview_id: iv.id, kind: 'noshow_release' }, now + NO_SHOW_RELEASE_HOURS * HOUR);
    } else {
      svc.db.run(`UPDATE interviews SET status = 'completed', outcome = ? WHERE id = ?`, outcome, iv.id);
      svc.db.run(`UPDATE applications SET status = ?, updated_at = ? WHERE id = ?`, outcome, now, iv.application_id);
      if (iv.reservation_id) svc.wallet.capture(iv.reservation_id);
      // Hired becomes a job offer the candidate accepts or declines; it replaces the "selected" message.
      if (outcome === 'hired') offerId = createDraftOffer(svc, { id: iv.application_id, job_id: iv.job_id, candidate_account_id: iv.candidate_account_id }, org.id);
      else svc.enqueue('notifier', `result:${iv.application_id}`, { application_id: iv.application_id, outcome });
    }
  });
  svc.track('interview_outcome', a.id, { interview_id: iv.id, outcome });
  return { ok: true, offer_id: offerId };
}

// ---- AI text interviews -----------------------------------------------------------------------

/** Free practice interview for candidates. */
export async function startPractice(svc: Services, a: Account, role: string) {
  if (a.type !== 'candidate') throw forbidden('Practice interviews are for job seekers');
  svc.limit(`practice:${a.id}`, 5, DAY);
  const card = cardFor(svc, a.id);
  const qs = await svc.ai.interviewQuestions(clean(role, 60) || 'the job', parseJson<string[]>(card.skills, []), 5);
  const id = randomId('aii_');
  svc.db.run(`INSERT INTO ai_interviews (id, account_id, role, practice, questions, created_at) VALUES (?, ?, ?, 1, ?, ?)`, id, a.id, clean(role, 60) || 'the job', JSON.stringify(qs), svc.clock.now());
  return { id, questions: qs, practice: true };
}

/** Employer sends an AI text interview to an applicant (39 credits, reserved now). */
export async function inviteAiInterview(svc: Services, a: Account, appId: string) {
  const { org, app } = ownedApp(svc, a, appId);
  const exists = svc.db.get('SELECT id FROM ai_interviews WHERE application_id = ?', app.id);
  if (exists) throw conflict('already_invited', 'This applicant already has an AI interview');
  const job = svc.db.get<JobRow>('SELECT * FROM jobs WHERE id = ?', app.job_id)!;
  const id = randomId('aii_');
  const res = svc.wallet.reserve(org.id, 'ai_interview_text', { idemKey: `aiint:${app.id}`, actor: a.id, ref: id });
  const qs = await svc.ai.interviewQuestions(job.title, parseJson<string[]>(job.skills, []), 6);
  svc.db.run(
    `INSERT INTO ai_interviews (id, account_id, application_id, role, practice, questions, reservation_id, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    id, app.candidate_account_id, app.id, job.title, JSON.stringify(qs), res.id, svc.clock.now(),
  );
  svc.db.run(`UPDATE applications SET status = 'invited', updated_at = ? WHERE id = ? AND status IN ('applied','shortlisted')`, svc.clock.now(), app.id);
  svc.enqueue('scheduler', `aii_nudge:${id}`, { ai_interview_id: id, kind: 'ai_interview_nudge' }, svc.clock.now() + DAY);
  svc.enqueue('scheduler', `aii_expire:${id}`, { ai_interview_id: id, kind: 'ai_interview_expire' }, svc.clock.now() + 3 * DAY);
  await svc.wa.send({ phone: app.candidate_phone, accountId: app.candidate_account_id, kind: 'reply', body: `You are invited to a short text interview for ${job.title}. Start it here within 3 days: ${svc.cfg.baseUrl}/app#/ai/${id}` });
  return { id, credits: res.credits, free: res.quota_units > 0 };
}

export function getAiInterview(svc: Services, a: Account, id: string) {
  const row = svc.db.get<any>('SELECT * FROM ai_interviews WHERE id = ? AND account_id = ?', id, a.id);
  if (!row) throw notFound('Interview not found');
  return { id: row.id, role: row.role, practice: !!row.practice, status: row.status, questions: parseJson(row.questions, []), score: row.practice ? row.score : null, summary: row.practice ? row.summary : null };
}

export async function submitAiInterview(svc: Services, a: Account, id: string, answers: string[]) {
  const row = svc.db.get<any>('SELECT * FROM ai_interviews WHERE id = ? AND account_id = ?', id, a.id);
  if (!row) throw notFound('Interview not found');
  if (row.status !== 'in_progress') throw conflict('closed', 'This interview is already finished');
  const qs = parseJson<string[]>(row.questions, []);
  const ans = (Array.isArray(answers) ? answers : []).slice(0, qs.length).map((x) => clean(x, 1500));
  if (ans.filter(Boolean).length === 0) throw badRequest('no_answers', 'Answer at least one question');
  const grade = await svc.ai.gradeInterview(row.role, qs, ans);
  svc.db.tx(() => {
    svc.db.run(`UPDATE ai_interviews SET answers = ?, score = ?, summary = ?, status = 'completed', completed_at = ? WHERE id = ?`, JSON.stringify(ans), grade.score, grade.summary, svc.clock.now(), id);
    if (row.reservation_id) svc.wallet.capture(row.reservation_id);
  });
  svc.track('ai_interview_done', a.id, { practice: !!row.practice });
  // Candidates see their own score only on practice runs; real scores go to the employer.
  return row.practice ? { score: grade.score, summary: grade.summary } : { submitted: true };
}

/** The candidate says no to an employer's AI interview: it closes and the credits go back. */
export function declineAiInterview(svc: Services, a: Account, id: string) {
  const row = svc.db.get<any>('SELECT * FROM ai_interviews WHERE id = ? AND account_id = ? AND practice = 0', id, a.id);
  if (!row) throw notFound('Interview not found');
  if (row.status !== 'in_progress') throw conflict('closed', 'This interview is already finished');
  svc.db.tx(() => {
    svc.db.run(`UPDATE ai_interviews SET status = 'abandoned' WHERE id = ?`, id);
    if (row.reservation_id) svc.wallet.release(row.reservation_id, a.id, { reason: 'candidate declined the AI interview' });
    svc.db.run(`UPDATE agent_tasks SET status = 'cancelled' WHERE status = 'pending' AND task_key IN (?, ?)`, `aii_nudge:${id}`, `aii_expire:${id}`);
  });
  return { ok: true };
}

// ---- Interview check-in ------------------------------------------------------------------------
// The candidate gets a 4-digit code with the interview details and tells it to the employer on
// arrival. A checked-in interview cannot be marked "did not come", so the slot credit is kept
// only for real visits and both sides have proof the visit happened.

/** Check-in opens this long before the start and closes this long after it. */
export const CHECKIN_OPENS_BEFORE = HOUR;
export const CHECKIN_CLOSES_AFTER = 6 * HOUR;

export function checkinCode(): string {
  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  return String(1000 + (n[0] % 9000));
}

export function checkIn(svc: Services, a: Account, interviewId: string, code: string) {
  const org = orgFor(svc, a);
  const iv = svc.db.get<{ id: string; status: string; starts_at: number; checkin_code: string | null; checked_in_at: number | null }>(
    'SELECT i.* FROM interviews i JOIN jobs j ON j.id = i.job_id WHERE i.id = ? AND j.org_id = ?', interviewId, org.id,
  );
  if (!iv) throw notFound('Interview not found');
  if (iv.checked_in_at) return { ok: true, checked_in_at: iv.checked_in_at };
  if (iv.status !== 'booked') throw conflict('not_booked', 'This interview is not booked any more');
  const now = svc.clock.now();
  if (now < iv.starts_at - CHECKIN_OPENS_BEFORE) throw conflict('too_early', 'Check-in opens 1 hour before the interview');
  if (now > iv.starts_at + CHECKIN_CLOSES_AFTER) throw conflict('too_late', 'Check-in closed 6 hours after the interview time');
  svc.limit(`checkin:${iv.id}`, 5, HOUR);
  if (!iv.checkin_code || String(code).trim() !== iv.checkin_code) throw badRequest('wrong_code', 'That code does not match. Ask the candidate for the 4-digit code in their interview details.');
  svc.db.run('UPDATE interviews SET checked_in_at = ? WHERE id = ?', now, iv.id);
  svc.track('interview_checkin', a.id, { interview_id: iv.id });
  return { ok: true, checked_in_at: now };
}
