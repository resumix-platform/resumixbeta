// The Resumix AI agent team. Each agent is a small, testable function over the task queue.
// Directors follow the landing page org chart: the founder owns the team, Claude is Chief of Staff.
import type { Services } from '../services.ts';
import type { AgentDef, Task } from './runtime.ts';
import { requestApproval } from './runtime.ts';
import { parseJson } from '../db/db.ts';
import { DAY, fmtIst, istDayKey, IST_OFFSET_MIN, MIN } from '../lib/time.ts';
import { firstNameInitial, isValidGstin } from '../domain/profiles.ts';
import { sendOffer } from '../domain/offers.ts';
import { LOW_CREDITS_AT } from '../domain/wallet.ts';
import { rupees } from '../domain/pricing.ts';
import { badRequest, notFound, conflict } from '../lib/http.ts';
import { CATEGORY_COST_PAISE } from '../integrations/whatsapp.ts';
import { findUdyam, gstinChecksumOk, namesMatch, type KybCheck } from '../integrations/kyb.ts';
import { alertedToday, scoreJob } from '../domain/matching.ts';
import { placementReport } from '../domain/campus.ts';
import { decidePayout, finishBatchIfDone } from '../domain/agency.ts';

const ALERT_MIN_SCORE = 60;

const SCAM_PATTERNS = [
  /registration\s*fee/i, /security\s*deposit/i, /pay\s*(rs\.?|₹|inr)\s*\d+/i, /processing\s*fee/i, /training\s*fee/i,
  /joining\s*fee/i, /earn\s*(rs\.?|₹)?\s*\d+\s*(per|a)\s*day\s*from\s*home/i, /no\s*interview.*guaranteed/i, /\bupi\b/i,
];
const CONTACT_PATTERN = /(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}|https?:\/\/|wa\.me|t\.me/i;

// ---- Hiring department ------------------------------------------------------------------------

/** Screener: AI fit score with 3 reasons. Uses free monthly screens; paid screens only when the employer confirmed them. */
async function screener(svc: Services, task: Task) {
  const app = svc.db.get<any>(
    `SELECT ap.*, j.title, j.description, j.skills AS job_skills, j.min_years, j.city AS job_city, j.salary_max, j.languages AS job_langs, j.org_id
     FROM applications ap JOIN jobs j ON j.id = ap.job_id WHERE ap.id = ?`, task.payload.application_id,
  );
  if (!app) return 'application gone';
  if (app.screen_status === 'done') return 'already screened';
  const idemKey = `screen:${app.id}`;
  // A paid screen the employer confirmed, or an earlier free one.
  let res =
    svc.db.get<{ id: string; status: string }>(`SELECT id, status FROM reservations WHERE idem_key = ? AND status = 'reserved'`, `${idemKey}:paid`) ??
    svc.db.get<{ id: string; status: string }>(`SELECT id, status FROM reservations WHERE idem_key = ? AND status = 'reserved'`, idemKey);
  if (!res) {
    const free = (svc.wallet.balance(app.org_id).quotas as any).ai_screen?.left ?? 0;
    if (free <= 0) {
      svc.db.run(`UPDATE applications SET screen_status = 'skipped', updated_at = ? WHERE id = ?`, svc.clock.now(), app.id);
      return 'skipped: no free screens left this month';
    }
    res = svc.wallet.reserve(app.org_id, 'ai_screen', { idemKey, actor: 'agent:screener', ref: app.id });
  }
  const card = svc.db.get<any>('SELECT * FROM cards WHERE id = ?', app.card_id)!;
  const f = parseJson<any>(card.fields, {});
  const result = await svc.ai.screen({
    job: { title: app.title, description: app.description, skills: parseJson(app.job_skills, []), min_years: app.min_years, city: app.job_city, salary_max: app.salary_max, languages: parseJson(app.job_langs, []) },
    card: { skills: parseJson(card.skills, []), years_exp: card.years_exp, city: card.city, expected_salary: card.expected_salary, resume_text: card.resume_text, languages: f.languages ?? [] },
  });
  svc.db.tx(() => {
    svc.db.run(`UPDATE applications SET screen_status = 'done', screen_score = ?, screen_reasons = ?, updated_at = ? WHERE id = ?`, result.score, JSON.stringify(result.reasons), svc.clock.now(), app.id);
    if (res!.status === 'reserved') svc.wallet.capture(res!.id);
  });
  // An agency bulk screen: the last resume in the batch writes and sends the report.
  const batch = svc.db.get<{ batch_id: string }>(`SELECT batch_id FROM screen_batch_items WHERE application_id = ? ORDER BY rowid DESC LIMIT 1`, app.id);
  if (batch) await finishBatchIfDone(svc, batch.batch_id);
  return `scored ${result.score}`;
}

/** Job checker: blocks fee-taking and contact-dodging posts, checks salary sense, waits for business verification. */
async function jobChecker(svc: Services, task: Task) {
  const job = svc.db.get<any>('SELECT j.*, o.verification FROM jobs j JOIN organisations o ON o.id = j.org_id WHERE j.id = ?', task.payload.job_id);
  if (!job) return 'job gone';
  if (job.status !== 'review') return `not in review (${job.status})`;
  const text = `${job.title}\n${job.description}`;
  const flags: string[] = [];
  if (SCAM_PATTERNS.some((r) => r.test(text))) flags.push('asks candidates for money');
  if (CONTACT_PATTERN.test(job.description)) flags.push('has a phone number or link in the description');
  if (job.salary_min < 3000) flags.push('salary below ₹3,000 a month');
  if (job.salary_max > 500000) flags.push('salary above ₹5 lakh a month');
  if (job.salary_max > job.salary_min * 4) flags.push('salary range is very wide');
  if (flags.length) {
    const already = svc.db.get(`SELECT 1 FROM approvals WHERE kind = 'job_review' AND status = 'pending' AND payload LIKE ?`, `%${job.id}%`);
    if (!already) requestApproval(svc, 'job_review', `Check job post: ${job.title}`, flags.join('; '), { job_id: job.id }, 'job_checker');
    svc.db.run('UPDATE jobs SET review_note = ? WHERE id = ?', 'Our team is checking this post', job.id);
    return `held for review: ${flags.join(', ')}`;
  }
  if (job.verification !== 'verified') {
    svc.db.run('UPDATE jobs SET review_note = ? WHERE id = ?', 'Waiting for business verification', job.id);
    return 'waiting for business verification';
  }
  publishJob(svc, job.id);
  return 'published';
}

export function publishJob(svc: Services, jobId: string) {
  const now = svc.clock.now();
  svc.db.tx(() => {
    const r = svc.db.run(`UPDATE jobs SET status = 'live', review_note = NULL, live_at = ?, expires_at = ? WHERE id = ? AND status = 'review'`, now, now + 30 * DAY, jobId);
    if (r.changes !== 1) return;
    const res = svc.db.get<{ id: string; status: string }>('SELECT id, status FROM reservations WHERE idem_key = ?', `job_post:${jobId}`);
    if (res?.status === 'reserved') svc.wallet.capture(res.id);
  });
  svc.enqueue('outreach_drafter', `alerts:${jobId}`, { job_id: jobId }, now + 5 * MIN);
}

export function rejectJob(svc: Services, jobId: string, note: string) {
  svc.db.tx(() => {
    svc.db.run(`UPDATE jobs SET status = 'rejected', review_note = ? WHERE id = ? AND status = 'review'`, note, jobId);
    const res = svc.db.get<{ id: string; status: string }>('SELECT id, status FROM reservations WHERE idem_key = ?', `job_post:${jobId}`);
    if (res?.status === 'reserved') svc.wallet.release(res.id, 'agent:job_checker', { reason: 'job rejected' });
  });
}

/**
 * Verifier: checks the GSTIN shape and check digit for free. With a GST lookup configured, an active
 * GSTIN whose name matches is verified without a person; everything else goes to the founder.
 */
async function verifier(svc: Services, task: Task) {
  const org = svc.db.get<any>('SELECT * FROM organisations WHERE id = ?', task.payload.org_id);
  if (!org || org.verification !== 'pending') return 'nothing to verify';
  const notes: string[] = [];
  let lookup: { ok: boolean; note: string } | null = null;
  if (org.gstin) {
    if (!isValidGstin(org.gstin)) notes.push(`GSTIN ${org.gstin} has a bad format`);
    else if (!gstinChecksumOk(org.gstin)) notes.push(`GSTIN ${org.gstin} fails its check digit, so it is mistyped or made up`);
    else {
      notes.push(`GSTIN ${org.gstin} has a valid format and check digit`);
      if (svc.kyb) {
        const r: KybCheck = await svc.kyb.checkGstin(org.gstin).catch((): KybCheck => ({ status: 'error' }));
        const onRecord = r.legalName ?? r.tradeName;
        const match = r.status === 'active' && (namesMatch(org.name, r.legalName) || namesMatch(org.name, r.tradeName));
        lookup = { ok: match, note: `${svc.kyb.name}: ${r.status}${onRecord ? `, registered as ${onRecord}` : ''}` };
        notes.push(lookup.note);
      } else notes.push('check it on the GST portal');
    }
  }
  const udyam = findUdyam(org.registration_note);
  if (udyam) notes.push(`Udyam number ${udyam}; check it on udyamregistration.gov.in`);
  if (org.registration_note) notes.push(`Registration given: ${org.registration_note}`);
  const already = svc.db.get<{ id: string }>(`SELECT id FROM approvals WHERE kind = 'org_verification' AND status = 'pending' AND payload LIKE ?`, `%${org.id}%`);
  const id = already?.id ?? requestApproval(svc, 'org_verification', `Verify business: ${org.name}`, notes.join('. ') || 'No documents given', { org_id: org.id }, 'verifier');
  if (lookup?.ok) {
    await decideApproval(svc, id, true, 'agent:verifier', lookup.note);
    return 'verified by GST lookup';
  }
  return 'sent to approval queue';
}

/** Notifier: batches new-applicant alerts for employers and sends results to candidates. */
async function notifier(svc: Services, task: Task) {
  if (task.task_key.startsWith('new_applicants:')) {
    const job = svc.db.get<any>('SELECT j.*, a.phone, a.id AS owner FROM jobs j JOIN organisations o ON o.id = j.org_id JOIN accounts a ON a.id = o.owner_account_id WHERE j.id = ?', task.payload.job_id);
    if (!job?.phone) return 'no employer phone';
    const n = svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM applications WHERE job_id = ? AND status = 'applied'`, job.id)!.n;
    if (!n) return 'no new applicants';
    const m = await svc.wa.send({
      phone: job.phone, accountId: job.owner, kind: 'template', template: 'resumix_new_applicants',
      params: [String(n), job.title], buttonIds: [`emp:cards:${job.id}`, `emp:cards:${job.id}`],
    });
    return `employer told about ${n} (${m.status})`;
  }
  if (task.task_key.startsWith('result:')) {
    const app = svc.db.get<any>(
      `SELECT ap.*, j.title, j.city, o.name AS org_name, a.phone FROM applications ap JOIN jobs j ON j.id = ap.job_id
       JOIN organisations o ON o.id = j.org_id JOIN accounts a ON a.id = ap.candidate_account_id WHERE ap.id = ?`, task.payload.application_id);
    if (!app?.phone) return 'candidate gone';
    // Both result templates are utility (about the candidate's own application). Inside the 24-hour
    // window sendNotice replies free-form, which costs less than a template.
    const hired = task.payload.outcome === 'hired';
    const params = [app.org_name, app.title];
    const m = await svc.wa.sendNotice({ phone: app.phone, accountId: app.candidate_account_id, kind: 'template', template: hired ? 'resumix_result_selected' : 'resumix_result_not_selected', params, buttonIds: hired ? [] : ['menu:jobs'] });
    svc.db.run(`UPDATE interviews SET result_sent_at = ? WHERE application_id = ?`, svc.clock.now(), app.id);
    return `result sent (${m.status})`;
  }
  if (task.task_key.startsWith('offer:')) {
    const r = await sendOffer(svc, task.payload.offer_id, null);
    return r.sent ? 'offer sent' : 'offer already sent';
  }
  if (task.task_key.startsWith('receipt:')) {
    const p = svc.payments.get(task.payload.payment_id);
    const owner = p && ownerOf(svc, p.wallet_id);
    if (!p || p.status !== 'captured' || !owner?.phone) return 'no receipt to send';
    const bal = svc.wallet.balance(p.wallet_id).total;
    const m = await svc.wa.send({
      phone: owner.phone, accountId: owner.id, kind: 'template', template: 'resumix_payment_receipt',
      params: [rupees(p.amount_paise), String(p.credits), String(bal)], buttonIds: ['pay:balance'],
    });
    return `receipt ${m.status}`;
  }
  if (task.task_key.startsWith('low_credits:')) {
    const owner = ownerOf(svc, task.payload.wallet_id);
    if (!owner?.phone) return 'no owner';
    const bal = svc.wallet.balance(task.payload.wallet_id).total;
    if (bal >= LOW_CREDITS_AT) return 'topped up already';
    const m = await svc.wa.sendNotice({
      phone: owner.phone, accountId: owner.id, kind: 'template', template: 'resumix_low_credits',
      params: [String(bal)], buttonIds: ['pay:packs', 'pay:balance'],
    });
    return `low credits ${m.status}`;
  }
  return 'unknown notification';
}

/** The account that owns a business wallet. */
function ownerOf(svc: Services, orgId: string) {
  return svc.db.get<{ id: string; phone: string | null }>(`SELECT a.id, a.phone FROM organisations o JOIN accounts a ON a.id = o.owner_account_id WHERE o.id = ? AND a.status = 'active'`, orgId);
}


/** Scheduler: interview reminders, result nudges, no-show credit release, AI interview expiry. */
async function scheduler(svc: Services, task: Task) {
  const kind = task.payload.kind;
  if (kind === 'ai_interview_expire') {
    const ai = svc.db.get<any>('SELECT * FROM ai_interviews WHERE id = ?', task.payload.ai_interview_id);
    if (!ai || ai.status !== 'in_progress') return 'already finished';
    svc.db.tx(() => {
      svc.db.run(`UPDATE ai_interviews SET status = 'abandoned' WHERE id = ?`, ai.id);
      if (ai.reservation_id) svc.wallet.release(ai.reservation_id, 'agent:scheduler', { reason: 'candidate did not take the AI interview' });
    });
    return 'expired, credits returned';
  }
  if (kind === 'ai_interview_nudge') {
    const ai = svc.db.get<any>(
      `SELECT ai.*, a.phone, o.name AS org_name FROM ai_interviews ai JOIN accounts a ON a.id = ai.account_id
       JOIN applications ap ON ap.id = ai.application_id JOIN jobs j ON j.id = ap.job_id JOIN organisations o ON o.id = j.org_id WHERE ai.id = ?`,
      task.payload.ai_interview_id,
    );
    if (!ai || ai.status !== 'in_progress' || !ai.phone) return 'already finished';
    const m = await svc.wa.sendNotice({
      phone: ai.phone, accountId: ai.account_id, kind: 'template', template: 'resumix_finish_screen',
      params: [ai.role, ai.org_name], buttonIds: [`ai:start:${ai.id}`, `ai:decline:${ai.id}`],
    });
    return `nudge ${m.status}`;
  }
  const iv = svc.db.get<any>(
    `SELECT i.*, j.title, j.interview_type, o.name AS org_name, o.area AS org_area, o.city AS org_city, a.phone, o.owner_account_id, oa.phone AS employer_phone, c.fields AS card_fields
     FROM interviews i JOIN jobs j ON j.id = i.job_id JOIN organisations o ON o.id = j.org_id JOIN accounts a ON a.id = i.candidate_account_id
     JOIN accounts oa ON oa.id = o.owner_account_id JOIN applications ap ON ap.id = i.application_id JOIN cards c ON c.id = ap.card_id WHERE i.id = ?`,
    task.payload.interview_id,
  );
  if (!iv) return 'interview gone';
  if (kind === 'reminder') {
    if (iv.status !== 'booked' || !iv.phone) return 'not booked any more';
    const m = await svc.wa.send({
      phone: iv.phone, accountId: iv.candidate_account_id, kind: 'template', template: 'resumix_interview_reminder',
      params: [iv.org_name, iv.title, fmtIst(iv.starts_at)], buttonIds: [`iv:ready:${iv.id}`, `iv:cant:${iv.id}`],
    });
    svc.db.run('UPDATE interviews SET reminder_sent_at = ? WHERE id = ?', svc.clock.now(), iv.id);
    return `reminder ${m.status}`;
  }
  if (kind === 'details') {
    if (iv.status !== 'booked' || !iv.phone) return 'not booked any more';
    const place = iv.interview_type === 'video' || iv.interview_type === 'phone'
      ? `the employer will share the ${iv.interview_type === 'phone' ? 'call' : 'video call'} link here`
      : [iv.org_area, iv.org_city].filter(Boolean).join(', ') || 'the employer will share the address here';
    const details = iv.checkin_code ? `${place}. Your check-in code is ${iv.checkin_code}; tell it to the employer when you arrive` : place;
    const m = await svc.wa.send({
      phone: iv.phone, accountId: iv.candidate_account_id, kind: 'template', template: 'resumix_interview_details',
      params: [iv.title, iv.org_name, details], buttonIds: [`iv:change:${iv.id}`],
    });
    return `details ${m.status}`;
  }
  if (kind === 'result_nudge') {
    if (iv.status !== 'booked') return 'result recorded';
    svc.alert('info', 'scheduler', `No result recorded for the ${iv.title} interview on ${fmtIst(iv.starts_at)}. Employers promise a result within 7 days.`);
    if (!iv.employer_phone) return 'nudged';
    // Free-form inside the employer's 24-hour window; held until they next write otherwise.
    const name = firstNameInitial(parseJson<{ name?: string }>(iv.card_fields, {}).name);
    const m = await svc.wa.send({
      phone: iv.employer_phone, accountId: iv.owner_account_id, kind: 'reply',
      body: `How did ${name}'s interview for ${iv.title} go? Tap the result and we will tell them kindly.`,
      buttons: [{ id: `res:${iv.id}:hired`, title: 'Hired' }, { id: `res:${iv.id}:not_selected`, title: 'Not selected' }, { id: `res:${iv.id}:no_show`, title: 'Did not come' }],
    });
    return `nudged (${m.status})`;
  }
  if (kind === 'noshow_release') {
    if (iv.status !== 'no_show' || !iv.reservation_id) return 'nothing to release';
    const r = svc.db.get<{ status: string }>('SELECT status FROM reservations WHERE id = ?', iv.reservation_id);
    if (r?.status === 'reserved') svc.wallet.release(iv.reservation_id, 'agent:scheduler', { reason: 'candidate no-show' });
    return 'no-show credits returned';
  }
  return 'unknown';
}

// ---- Growth department ------------------------------------------------------------------------

/** Outreach drafter: scores candidates for a new job and drafts an alert to good matches who asked
 * for alerts (score 60+, at most one alert a day, not applied, not dismissed). Never sends on its own. */
async function outreachDrafter(svc: Services, task: Task) {
  const job = svc.db.get<any>('SELECT * FROM jobs WHERE id = ?', task.payload.job_id);
  if (!job || job.status !== 'live') return 'job not live';
  const scored = scoreJob(svc, job.id).filter((r) => r.score >= ALERT_MIN_SCORE);
  const matches = scored.filter((r) =>
    svc.db.get(`SELECT 1 FROM consents WHERE account_id = ? AND purpose = 'marketing' AND withdrawn_at IS NULL`, r.account_id) &&
    !svc.db.get('SELECT 1 FROM applications WHERE job_id = ? AND candidate_account_id = ?', job.id, r.account_id) &&
    !svc.db.get('SELECT 1 FROM job_matches WHERE job_id = ? AND card_id = ? AND dismissed_at IS NOT NULL', job.id, r.card_id) &&
    !alertedToday(svc, r.account_id),
  );
  if (!matches.length) return 'no matching candidates with alerts on';
  const cost = matches.length * CATEGORY_COST_PAISE.marketing;
  requestApproval(
    svc, 'outreach_send', `Send job alert: ${job.title} in ${job.city}`,
    `${matches.length} candidates asked for alerts and match ${ALERT_MIN_SCORE}% or more. WhatsApp cost about ₹${(cost / 100).toFixed(2)}.`,
    { job_id: job.id, account_ids: matches.slice(0, 1000).map((m) => m.account_id) }, 'outreach_drafter',
  );
  return `drafted alert to ${matches.length}`;
}

// ---- Operations department --------------------------------------------------------------------

/** Ledger reconciler: daily expiry of old credits and a check that every wallet adds up. */
async function reconciler(svc: Services) {
  const expired = svc.wallet.expireLots();
  const bad = svc.wallet.reconcile();
  if (bad.length) svc.alert('critical', 'reconciler', `${bad.length} wallet(s) do not add up. Payments should be checked before any refunds.`);
  // Reservations stuck for a week are released so credits are never held forever.
  const stale = svc.db.all<{ id: string; action: string }>(`SELECT id, action FROM reservations WHERE status = 'reserved' AND created_at < ? AND action != 'interview_slot' AND action != 'job_post'`, svc.clock.now() - 7 * DAY);
  for (const r of stale) svc.wallet.release(r.id, 'agent:reconciler', { reason: 'stale reservation' });
  return `expired ${expired} lot(s), ${bad.length} mismatch(es), released ${stale.length} stale`;
}

/** Cost watchdog: watches WhatsApp and AI spend against the caps. */
async function costWatchdog(svc: Services) {
  const wa = svc.wa.spentToday();
  const waCap = svc.cfg.caps.waDailyPaiseCap;
  if (wa >= waCap * 0.8) svc.alert(wa >= waCap ? 'critical' : 'warn', 'cost_watchdog', `WhatsApp spend today is ₹${(wa / 100).toFixed(0)} of the ₹${waCap / 100} cap.`);
  const ai = svc.db.get<{ s: number | null }>('SELECT SUM(cost_paise) AS s FROM agent_usage WHERE day = ?', istDayKey(svc.clock.now()))!.s ?? 0;
  if (ai >= svc.cfg.ai.dailyPaiseCap * 0.8) svc.alert('warn', 'cost_watchdog', `AI spend today is ₹${(ai / 100).toFixed(0)} of the ₹${svc.cfg.ai.dailyPaiseCap / 100} cap.`);
  return `wa ₹${(wa / 100).toFixed(2)}, ai ₹${(ai / 100).toFixed(2)}`;
}

/** Support agent: anything escalated and unanswered for a day becomes a warning. */
async function supportAgent(svc: Services) {
  const old = svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'escalated' AND created_at < ?`, svc.clock.now() - DAY)!.n;
  if (old) svc.alert('warn', 'support', `${old} support ticket(s) have waited more than a day for a person.`);
  return `${old} overdue`;
}

/** Chief of Staff: writes the founder's morning brief from yesterday's numbers. */
async function chiefOfStaff(svc: Services) {
  const now = svc.clock.now();
  const day = istDayKey(now);
  const [y, m, d] = day.split('-').map(Number);
  const todayStart = Date.UTC(y, m - 1, d) - IST_OFFSET_MIN * MIN;
  const from = todayStart - DAY;
  const n = (sql: string, ...p: unknown[]) => Number(svc.db.get<{ n: number }>(sql, ...p)?.n ?? 0);
  const k = {
    signups: n(`SELECT COUNT(*) AS n FROM accounts WHERE created_at >= ? AND created_at < ?`, from, todayStart),
    applications: n(`SELECT COUNT(*) AS n FROM applications WHERE created_at >= ? AND created_at < ?`, from, todayStart),
    interviews: n(`SELECT COUNT(*) AS n FROM interviews WHERE created_at >= ? AND created_at < ?`, from, todayStart),
    hires: n(`SELECT COUNT(*) AS n FROM applications WHERE status = 'hired' AND updated_at >= ? AND updated_at < ?`, from, todayStart),
    revenue: n(`SELECT COALESCE(SUM(amount_paise),0) AS n FROM payments WHERE status = 'captured' AND captured_at >= ? AND captured_at < ?`, from, todayStart),
    approvals: n(`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'`),
    critical: n(`SELECT COUNT(*) AS n FROM alerts WHERE level = 'critical' AND ack_at IS NULL`),
    tickets: n(`SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'escalated'`),
  };
  const lines = [
    `Yesterday: ${k.signups} sign-ups, ${k.applications} applications, ${k.interviews} interviews booked, ${k.hires} hires, ₹${(k.revenue / 100).toLocaleString('en-IN')} in packs.`,
    k.approvals ? `${k.approvals} item(s) wait for your approval.` : 'Nothing waits for your approval.',
    k.critical ? `${k.critical} critical alert(s) are open.` : 'No critical alerts.',
    k.tickets ? `${k.tickets} support ticket(s) need a person.` : '',
  ].filter(Boolean);
  svc.db.run(`INSERT OR REPLACE INTO briefs (id, day, body, created_at) VALUES (?, ?, ?, ?)`, `brf_${day}`, day, lines.join('\n'), now);
  return 'brief written';
}

const todayStartIst = (now: number) => { const [y, m, d] = istDayKey(now).split('-').map(Number); return Date.UTC(y, m - 1, d) - IST_OFFSET_MIN * MIN; };

/** Reporter: every Monday from 9 AM, a placement report for each college set up before last Monday. */
async function reporter(svc: Services) {
  const now = svc.clock.now();
  if (new Date(now + IST_OFFSET_MIN * MIN).getUTCDay() !== 1) return 'not Monday';
  const day = istDayKey(now);
  const colleges = svc.db.all<{ id: string; name: string; phone: string; owner: string }>(
    `SELECT o.id, o.name, a.phone, a.id AS owner FROM organisations o JOIN accounts a ON a.id = o.owner_account_id
     WHERE o.kind = 'college' AND o.created_at < ? AND EXISTS (SELECT 1 FROM college_students s WHERE s.org_id = o.id)`, todayStartIst(now) - 6 * DAY,
  );
  let sent = 0;
  for (const c of colleges) {
    const r = placementReport(svc, c.id, `rep_plc_${c.id}_${day}`);
    if (!r.created) continue;
    await svc.wa.send({ phone: c.phone, accountId: c.owner, kind: 'template', template: 'resumix_report_ready', params: ['placement', c.name], buttonIds: [`rep:open:${r.id}`] });
    sent++;
  }
  return `${sent} placement reports`;
}

export const AGENTS: AgentDef[] = [
  { name: 'chief_of_staff', title: 'Chief of Staff', department: 'Office of the founder', director: 'Founder', description: 'Writes the 8 AM brief: yesterday in numbers, approvals and alerts.', dailyActions: 5, dailyPaise: 2000, schedule: 'daily@8', run: chiefOfStaff },
  { name: 'screener', title: 'Screener', department: 'Hiring', director: 'Chief of Staff', description: 'Scores each applicant 0-100 with 3 reasons. Never sees photo, gender, age, religion, caste or marital status.', dailyActions: 5000, dailyPaise: 30000, run: screener },
  { name: 'job_checker', title: 'Job checker', department: 'Trust and safety', director: 'Chief of Staff', description: 'Holds posts that ask candidates for money, hide contact details or have odd pay. Waits for business verification.', dailyActions: 2000, dailyPaise: 5000, run: jobChecker },
  { name: 'verifier', title: 'Business verifier', department: 'Trust and safety', director: 'Chief of Staff', description: 'Checks the GSTIN format and check digit, verifies matches from a GST lookup when one is set up, and sends the rest to the founder.', dailyActions: 500, dailyPaise: 0, run: verifier },
  { name: 'notifier', title: 'Notifier', department: 'Hiring', director: 'Chief of Staff', description: 'Tells employers about new applicants (batched) and candidates about results.', dailyActions: 10000, dailyPaise: 0, run: notifier },
  { name: 'scheduler', title: 'Interview scheduler', department: 'Hiring', director: 'Chief of Staff', description: 'Sends 3 interview reminders, nudges for results, returns credits after no-shows.', dailyActions: 10000, dailyPaise: 0, run: scheduler },
  { name: 'outreach_drafter', title: 'Outreach drafter', department: 'Growth', director: 'Chief of Staff', description: 'Drafts job alerts for candidates who opted in. Every send waits for the founder.', dailyActions: 500, dailyPaise: 0, run: outreachDrafter },
  { name: 'support', title: 'Support agent', department: 'Operations', director: 'Chief of Staff', description: 'Answers common questions with approved text and escalates money and complaints.', dailyActions: 50, dailyPaise: 0, schedule: 'hourly', run: supportAgent },
  { name: 'reconciler', title: 'Ledger reconciler', department: 'Finance', director: 'Chief of Staff', description: 'Expires old credits, checks every wallet adds up, releases stale holds.', dailyActions: 5, dailyPaise: 0, schedule: 'daily@2', run: reconciler },
  { name: 'reporter', title: 'Reporter', department: 'Colleges and agencies', director: 'Chief of Staff', description: 'Writes the Monday placement report for each college and sends it to the placement officer.', dailyActions: 200, dailyPaise: 0, schedule: 'daily@9', run: reporter },
  { name: 'cost_watchdog', title: 'Cost watchdog', department: 'Finance', director: 'Chief of Staff', description: 'Warns at 80% of the WhatsApp and AI daily caps.', dailyActions: 50, dailyPaise: 0, schedule: 'hourly', run: costWatchdog },
];

// ---- Approval decisions (admin only) ----------------------------------------------------------

export async function decideApproval(svc: Services, id: string, approve: boolean, adminId: string, note = '', opts: { needsMore?: boolean } = {}) {
  const a = svc.db.get<{ id: string; kind: string; payload: string; status: string }>('SELECT * FROM approvals WHERE id = ?', id);
  if (!a) throw notFound('Approval not found');
  if (a.status !== 'pending') throw conflict('decided', 'Already decided');
  const p = parseJson<any>(a.payload, {});
  const now = svc.clock.now();
  let outcome = approve ? 'approved' : 'rejected';
  switch (a.kind) {
    case 'org_verification': {
      const org = svc.db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', p.org_id);
      const owner = ownerOf(svc, p.org_id);
      // Needs more: the business stays pending with a note of what is missing; sending it again
      // (the org form) puts it back in the queue.
      if (!approve && opts.needsMore) {
        if (!note) throw badRequest('note_required', 'Say what document is missing');
        svc.db.run(`UPDATE organisations SET verify_note = ? WHERE id = ?`, note, p.org_id);
        if (owner?.phone && org) {
          await svc.wa.send({ phone: owner.phone, accountId: owner.id, kind: 'template', template: 'resumix_verification_needs_more', params: [org.name], buttonIds: ['verify:again', 'person:talk'] });
        }
        outcome = 'needs more';
        break;
      }
      svc.db.run(`UPDATE organisations SET verification = ?, verify_note = ?, verified_at = ? WHERE id = ?`, approve ? 'verified' : 'rejected', note || null, approve ? now : null, p.org_id);
      if (approve && owner?.phone && org) {
        await svc.wa.send({ phone: owner.phone, accountId: owner.id, kind: 'template', template: 'resumix_employer_verified', params: [org.name], buttonIds: ['emp:newjob'] });
      }
      const jobs = svc.db.all<{ id: string }>(`SELECT id FROM jobs WHERE org_id = ? AND status = 'review'`, p.org_id);
      for (const j of jobs) {
        if (approve) svc.enqueue('job_checker', `check:${j.id}:${now}`, { job_id: j.id });
        else rejectJob(svc, j.id, 'Business could not be verified');
      }
      break;
    }
    case 'job_review':
      if (approve) publishJob(svc, p.job_id);
      else rejectJob(svc, p.job_id, note || 'This post does not meet Resumix rules');
      break;
    case 'task_failed':
      if (approve) svc.db.run(`UPDATE agent_tasks SET status = 'pending', attempts = 0, run_after = ?, updated_at = ? WHERE id = ?`, now, now, p.task_id);
      else {
        svc.db.run(`UPDATE agent_tasks SET status = 'cancelled', updated_at = ? WHERE id = ?`, now, p.task_id);
        if (String(p.task_key).startsWith('screen:')) {
          const res = svc.db.get<{ id: string; status: string }>('SELECT id, status FROM reservations WHERE idem_key = ?', p.task_key);
          if (res?.status === 'reserved') svc.wallet.release(res.id, adminId, { reason: 'screen failed' });
          const appId = String(p.task_key).split(':')[1];
          svc.db.run(`UPDATE applications SET screen_status = 'failed' WHERE id = ?`, appId);
          // A bulk screen waits for every resume; a failed one must not leave the batch stuck.
          const batch = svc.db.get<{ batch_id: string }>('SELECT batch_id FROM screen_batch_items WHERE application_id = ?', appId);
          if (batch) await finishBatchIfDone(svc, batch.batch_id);
        }
      }
      break;
    case 'outreach_send':
      if (approve) {
        const job = svc.db.get<any>('SELECT * FROM jobs WHERE id = ?', p.job_id);
        let sent = 0;
        for (const accId of p.account_ids ?? []) {
          const acc = svc.db.get<{ phone: string }>(`SELECT phone FROM accounts WHERE id = ? AND status = 'active'`, accId);
          if (!acc?.phone || !job || alertedToday(svc, accId)) continue;
          const m = await svc.wa.send({
            phone: acc.phone, accountId: accId, kind: 'template', template: 'resumix_new_job_match',
            params: [job.title, [job.area, job.city].filter(Boolean).join(', '), `₹${job.salary_min.toLocaleString('en-IN')} to ₹${job.salary_max.toLocaleString('en-IN')}`],
            buttonIds: [`job:see:${job.id}`, 'alerts:stop'],
          });
          if (m.status !== 'blocked') {
            sent++;
            svc.db.run('UPDATE job_matches SET alerted_at = ? WHERE job_id = ? AND account_id = ?', now, job.id, accId);
          }
        }
        outcome = `approved, ${sent} queued`;
      }
      break;
    case 'refund':
      if (approve) svc.wallet.release(p.reservation_id, adminId, { allowCaptured: true, reason: note || 'refund approved by founder' });
      break;
    case 'partner_payout':
      await decidePayout(svc, a.payload, approve);
      break;
  }
  svc.db.run(`UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?`, approve ? 'approved' : 'rejected', adminId, now, (opts.needsMore && !approve ? `needs more: ${note}` : note) || null, id);
  svc.db.run(`UPDATE agents SET status = 'idle' WHERE status = 'needs_human' AND name NOT IN (SELECT agent FROM agent_tasks WHERE status = 'needs_human')`);
  return { ok: true, outcome };
}

export const _patterns = { SCAM_PATTERNS, CONTACT_PATTERN };
