// Job seeker taps on WhatsApp (sprint 2): interview confirm, can't make it, change time and cancel;
// see, apply, save and skip a job; start or decline an employer's AI interview; saved jobs; MY DATA.
// Every handler re-checks that the record belongs to the person tapping.
import type { Services } from '../services.ts';
import type { Account } from '../domain/accounts.ts';
import { apply, candidateCancel, confirmInterview, declineAiInterview, getJob, moveOptions, rescheduleInterview } from '../domain/hiring.ts';
import { dismissJob } from '../domain/matching.ts';
import { answerOffer, NO_DATE } from '../domain/offers.ts';
import { notFound } from '../lib/http.ts';
import { parseJson } from '../db/db.ts';
import { fmtIst } from '../lib/time.ts';
import type { Button } from '../integrations/whatsapp.ts';
import type { Say } from './employer-cards.ts';

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

/** Short button title for a slot, under 20 characters: "Tue 15 Dec 11:00 AM". */
const slotTitle = (ms: number) => fmtIst(ms).replace(',', '').slice(0, 20);

export async function interviewAction(svc: Services, a: Account, verb: string, ivId: string, slotId: string | undefined, say: Say) {
  if (verb === 'ready') {
    await confirmInterview(svc, a, ivId);
    return say('Great, see you there. We told the employer. Send PERSON if anything changes.');
  }
  if (verb === 'cant' || verb === 'cancel') {
    await candidateCancel(svc, a, ivId);
    return say(verb === 'cant'
      ? 'No problem. We told the employer, and they may offer you a new time here.'
      : 'Your interview is cancelled. We told the employer. Reply STATUS to see your applications.');
  }
  if (verb === 'change') {
    const { iv, slots } = moveOptions(svc, a, ivId);
    const cancel: Button = { id: `iv:cancel:${iv.id}`, title: 'Cancel interview' };
    if (!slots.length) return say(`There are no other free times for ${iv.title} right now. You can keep ${fmtIst(iv.starts_at)}, cancel, or send PERSON.`, [cancel]);
    const rows = slots.map((s) => ({ id: `iv:move:${iv.id}:${s.id}`, title: slotTitle(s.starts_at) }));
    const head = `Your ${iv.title} interview is ${fmtIst(iv.starts_at)}. Pick a new time:`;
    if (rows.length <= 2) return say(head, [...rows, cancel]);
    return say(head, undefined, { button: 'Pick a time', rows: [...rows, cancel] });
  }
  if (verb === 'move' && slotId) {
    await rescheduleInterview(svc, a, ivId, slotId);
    return say('Done. We sent you the new time and told the employer.');
  }
  throw notFound('Interview not found');
}

export async function jobAction(svc: Services, a: Account, verb: string, jobId: string, say: Say) {
  if (verb === 'see') {
    const j = getJob(svc, jobId) as any;
    const place = [j.area, j.city].filter(Boolean).join(', ');
    const desc = String(j.description ?? '').slice(0, 300);
    const body = `${j.title} at ${j.org_name}${j.org_verified ? ' (verified business)' : ''}\n${place}. ${rupees(j.salary_min)} to ${rupees(j.salary_max)} a month.${desc ? `\n\n${desc}` : ''}`;
    if (j.status !== 'live') return say(`${body}\n\nThis job is not taking applications now. Reply JOBS for open jobs.`);
    return say(body, [{ id: `job:apply:${jobId}`, title: 'Apply' }, { id: `job:save:${jobId}`, title: 'Save' }, { id: `job:skip:${jobId}`, title: 'Not interested' }]);
  }
  if (verb === 'apply') {
    const r = await apply(svc, a, jobId, 'whatsapp');
    return say(r.already ? 'You already applied to this job. Reply STATUS any time.' : 'Applied. The employer sees your card now. Reply STATUS any time.');
  }
  if (verb === 'save') {
    if (!svc.db.get(`SELECT 1 FROM jobs WHERE id = ? AND status = 'live'`, jobId)) throw notFound('Job not found');
    svc.db.run('INSERT OR IGNORE INTO saved_jobs (account_id, job_id, created_at) VALUES (?, ?, ?)', a.id, jobId, svc.clock.now());
    return say('Saved. Reply SAVED to see your saved jobs.', [{ id: `job:apply:${jobId}`, title: 'Apply now' }]);
  }
  if (verb === 'skip') {
    dismissJob(svc, a.id, jobId);
    svc.db.run('DELETE FROM saved_jobs WHERE account_id = ? AND job_id = ?', a.id, jobId);
    return say('Okay, we will not show you this job again. Reply JOBS for other jobs.');
  }
  throw notFound('Job not found');
}

export function savedJobs(svc: Services, a: Account, say: Say) {
  const rows = svc.db.all<{ id: string; title: string; org_name: string; city: string }>(
    `SELECT j.id, j.title, o.name AS org_name, j.city FROM saved_jobs s JOIN jobs j ON j.id = s.job_id JOIN organisations o ON o.id = j.org_id
     WHERE s.account_id = ? AND j.status = 'live' ORDER BY s.created_at DESC LIMIT 10`, a.id,
  );
  if (!rows.length) return say('You have no saved jobs. Tap Save on a job to keep it here.');
  return say('Your saved jobs. Tap one to see it or apply.', undefined, {
    button: 'Saved jobs',
    rows: rows.map((r) => ({ id: `job:see:${r.id}`, title: r.title.slice(0, 24), description: `${r.org_name}, ${r.city}`.slice(0, 72) })),
  });
}

export function aiAction(svc: Services, a: Account, verb: string, id: string, say: Say) {
  const row = svc.db.get<{ id: string; status: string }>('SELECT id, status FROM ai_interviews WHERE id = ? AND account_id = ? AND practice = 0', id, a.id);
  if (!row) throw notFound('Interview not found');
  if (verb === 'start') {
    if (row.status !== 'in_progress') return say('This text interview is already closed. Reply STATUS to see your applications.');
    return say(`Open this link to start. It takes about 10 minutes: ${svc.cfg.baseUrl}/app#/ai/${row.id}`);
  }
  if (verb === 'decline') {
    declineAiInterview(svc, a, id);
    return say('Okay, the employer will see that you said no. Your other applications stay open.');
  }
  throw notFound('Interview not found');
}

export function myDataSummary(svc: Services, a: Account, say: Say) {
  const card = svc.db.get<{ fields: string; skills: string; resume_text: string | null; city: string | null }>('SELECT * FROM cards WHERE account_id = ?', a.id);
  const n = (sql: string) => svc.db.get<{ n: number }>(sql, a.id)!.n;
  const apps = n('SELECT COUNT(*) AS n FROM applications WHERE candidate_account_id = ?');
  const ivs = n('SELECT COUNT(*) AS n FROM interviews WHERE candidate_account_id = ?');
  const saved = n('SELECT COUNT(*) AS n FROM saved_jobs WHERE account_id = ?');
  const plural = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const lines = [`Your phone number${a.type === 'employer' ? ' and business details' : ''}.`];
  if (card) {
    const f = parseJson<{ name?: string }>(card.fields, {});
    lines.push(`Your card: ${[f.name, card.city].filter(Boolean).join(', ') || 'no name yet'}, ${plural(parseJson<string[]>(card.skills, []).length, 'skill')}, ${card.resume_text ? 'a resume' : 'no resume'}.`);
  }
  lines.push(`${plural(apps, 'application')}, ${plural(ivs, 'interview')}, ${plural(saved, 'saved job')}, and our WhatsApp messages with you.`);
  return say(
    `Resumix holds:\n${lines.join('\n')}\n\nTo download it all, sign in at ${svc.cfg.baseUrl}/app#/account and tap Download my data. Reply DELETE MY DATA to delete everything.`,
  );
}

/** Offer taps from resumix_offer_confirm: offer:accept:<id>, offer:decline:<id>. */
export async function offerAction(svc: Services, a: Account, verb: string, offerId: string, say: Say) {
  if (verb !== 'accept' && verb !== 'decline') throw notFound('Offer not found');
  const o = await answerOffer(svc, a, offerId, verb === 'accept');
  if (verb === 'accept') return say(`Congratulations! You accepted ${o.title} at ${o.org_name}, starting ${o.start_date ?? NO_DATE}. ${o.org_name} will call you about joining. Reply MENU any time.`);
  say('Thanks for letting us know. We have told the employer. Reply MENU to see more jobs.', [{ id: 'menu:jobs', title: 'See jobs' }]);
}
