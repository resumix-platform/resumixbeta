// The WhatsApp conversation. One state machine per phone number, stored in wa_sessions.
// English with a Tamil greeting (decided 11 Dec). Replies are free-form because the person wrote
// to us in the last 24 hours; anything proactive uses approved templates elsewhere.
import type { Services } from '../services.ts';
import { findOrCreateAccount, setConsent, type Account } from '../domain/accounts.ts';
import { attachResume, updateCard, upsertOrg } from '../domain/profiles.ts';
import { apply, createJob, myApplications, searchJobs } from '../domain/hiring.ts';
import { openTicket } from '../domain/support.ts';
import { deleteAccount } from '../domain/accounts.ts';
import { parseJson } from '../db/db.ts';
import { HttpError } from '../lib/http.ts';

type Session = { state: string; data: Record<string, any> };
export type InboundMsg = { phone: string; name?: string; kind: 'text' | 'button' | 'document' | 'other'; text: string; mediaId?: string; mime?: string; filename?: string; simulatedFileText?: string };

const GREETING = 'Vanakkam! Welcome to Resumix.';
const MENU = ['Find a job', 'Hire staff', 'My status'];

function getSession(svc: Services, phone: string): Session {
  const row = svc.db.get<{ state: string; data: string }>('SELECT state, data FROM wa_sessions WHERE phone = ?', phone);
  return row ? { state: row.state, data: parseJson(row.data, {}) } : { state: 'new', data: {} };
}
function saveSession(svc: Services, phone: string, s: Session) {
  svc.db.run(
    `INSERT INTO wa_sessions (phone, state, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (phone) DO UPDATE SET state = excluded.state, data = excluded.data, updated_at = excluded.updated_at`,
    phone, s.state, JSON.stringify(s.data), svc.clock.now(),
  );
}

/** Handles one inbound message and sends the replies. Returns the reply texts (for tests and the simulator). */
export async function handleInbound(svc: Services, m: InboundMsg): Promise<string[]> {
  const replies: { body: string; buttons?: string[] }[] = [];
  const say = (body: string, buttons?: string[]) => replies.push({ body, buttons });
  const phone = m.phone.replace(/\D/g, '');
  const text = (m.text ?? '').trim();
  const cmd = text.toLowerCase();
  const s = getSession(svc, phone);
  let acct = svc.db.get<Account>(`SELECT * FROM accounts WHERE phone = ? AND status = 'active'`, phone) ?? null;

  try {
    // Commands that work from any state.
    if (/^(hi|hello|hey|vanakkam|start|menu)\b/.test(cmd) || s.state === 'new') {
      s.state = 'menu';
      say(`${GREETING} What would you like to do?`, MENU);
    } else if (cmd === 'stop') {
      if (acct) setConsent(svc, acct.id, 'marketing', false);
      say('Done. You will not get job alerts. You will still get updates about jobs you applied to. Reply START to see the menu.');
    } else if (cmd === 'delete') {
      s.state = 'confirm_delete';
      say('This deletes your Resumix card, resume and applications. Reply DELETE YES to confirm, or MENU to go back.');
    } else if (cmd === 'delete yes' && s.state === 'confirm_delete') {
      if (acct) deleteAccount(svc, acct);
      s.state = 'new';
      s.data = {};
      say('Your account and data are deleted. Thank you for using Resumix.');
    } else if (cmd === 'my status' || cmd === 'status') {
      if (!acct || acct.type !== 'candidate') say('You have no applications yet. Reply 1 to find a job.');
      else {
        const apps = myApplications(svc, acct).slice(0, 5) as any[];
        say(apps.length ? apps.map((a, i) => `${i + 1}. ${a.title} at ${a.org_name}: ${statusLabel(a.status)}`).join('\n') : 'You have no applications yet. Reply JOBS to see jobs near you.');
      }
    } else if (cmd === 'help') {
      s.state = 'support';
      say('Tell us what went wrong in one message and we will help.');
    } else if (m.kind === 'document') {
      await onDocument(svc, m, acct, s, say);
    } else {
      await onState(svc, m, text, cmd, acct, s, say, (a) => (acct = a));
    }
  } catch (e) {
    if (e instanceof HttpError) say(e.message);
    else {
      console.error('[bot]', e);
      say('Sorry, something went wrong on our side. Please try again in a minute.');
    }
  }

  saveSession(svc, phone, s);
  for (const r of replies) await svc.wa.send({ phone, accountId: acct?.id, kind: 'reply', body: r.body, buttons: r.buttons });
  return replies.map((r) => r.body + (r.buttons?.length ? `\n[${r.buttons.join(' | ')}]` : ''));
}

async function onState(
  svc: Services, m: InboundMsg, text: string, cmd: string, acct: Account | null, s: Session,
  say: (b: string, btn?: string[]) => void, setAcct: (a: Account) => void,
) {
  const phone = m.phone.replace(/\D/g, '');
  switch (s.state) {
    case 'menu': {
      if (cmd === '1' || cmd.startsWith('find')) {
        const a = acct ?? findOrCreateAccount(svc, phone, 'candidate', m.name);
        setAcct(a);
        if (a.type !== 'candidate') return say('This number is registered as an employer. Reply 2 to hire staff.');
        const card = svc.db.get<{ fields: string; city: string | null }>('SELECT fields, city FROM cards WHERE account_id = ?', a.id)!;
        if (parseJson<any>(card.fields, {}).name && card.city) return listJobs(svc, a, card.city, s, say);
        s.state = 'cand_name';
        return say('Great. What is your full name?');
      }
      if (cmd === '2' || cmd.startsWith('hire')) {
        const a = acct ?? findOrCreateAccount(svc, phone, 'employer', m.name);
        setAcct(a);
        if (a.type !== 'employer') return say('This number is registered as a job seeker. To hire, use another number or write HELP.');
        const org = svc.db.get('SELECT id FROM organisations WHERE owner_account_id = ?', a.id);
        s.state = org ? 'emp_job_title' : 'emp_business';
        return say(org ? 'What job do you want to fill? For example: Accountant, Delivery boy, Sales executive.' : 'What is the name of your business?');
      }
      if (cmd === '3') return say('Reply STATUS to see your applications.');
      return say('Please pick one option.', MENU);
    }
    case 'cand_name':
      if (text.length < 2) return say('Please type your name.');
      updateCard(svc, acct!, { name: text });
      s.state = 'cand_city';
      return say(`Thanks ${text.split(' ')[0]}. Which city and area do you want to work in? For example: Chennai, Velachery.`);
    case 'cand_city': {
      const [city, area] = text.split(',').map((x) => x.trim());
      updateCard(svc, acct!, { city, area });
      s.state = 'cand_skills';
      return say('What are your main skills? Separate them with commas. For example: Tally, GST, Excel.');
    }
    case 'cand_skills': {
      const skills = text.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
      updateCard(svc, acct!, { skills, show_card: true });
      s.state = 'cand_resume';
      return say('Send your resume as a PDF or Word file now, or reply SKIP.');
    }
    case 'cand_resume':
      if (cmd === 'skip') {
        const card = svc.db.get<{ city: string }>('SELECT city FROM cards WHERE account_id = ?', acct!.id)!;
        return listJobs(svc, acct!, card.city, s, say, 'Your Resumix card is ready.');
      }
      return say('Please send a PDF or Word file, or reply SKIP.');
    case 'jobs': {
      const am = cmd.match(/^(?:apply\s*)?(\d)$/);
      if (am) {
        const jobId = s.data.listed?.[Number(am[1]) - 1];
        if (!jobId) return say('Pick a number from the list.');
        const r = await apply(svc, acct!, jobId, 'whatsapp');
        s.state = 'jobs';
        return say(r.already ? 'You already applied to this job.' : 'Applied. The employer sees your card now. Reply STATUS any time, or another number to apply again.');
      }
      if (cmd === 'more') return listJobs(svc, acct!, s.data.city, s, say, undefined, (s.data.page ?? 1) + 1);
      if (cmd === 'alerts') {
        setConsent(svc, acct!.id, 'marketing', true);
        return say('Job alerts are on. Reply STOP any time to turn them off.');
      }
      return say('Reply with a job number to apply, MORE for more jobs, or ALERTS to get new jobs on WhatsApp.');
    }
    case 'emp_business':
      upsertOrg(svc, acct!, { name: text });
      s.state = 'emp_city';
      return say('Which city and area is the business in? For example: Coimbatore, Gandhipuram.');
    case 'emp_city': {
      const [city, area] = text.split(',').map((x) => x.trim());
      upsertOrg(svc, acct!, { city, area });
      s.state = 'emp_gstin';
      return say('To verify your business, send your GSTIN. If you have no GST, reply NO and tell us your registration (Udyam, shop licence) on the website later.');
    }
    case 'emp_gstin':
      if (cmd !== 'no' && cmd !== 'skip') upsertOrg(svc, acct!, { gstin: text.toUpperCase().replace(/\s/g, '') });
      s.state = 'emp_job_title';
      return say('Thanks. What job do you want to fill?');
    case 'emp_job_title':
      s.data.job_title = text.slice(0, 80);
      s.state = 'emp_salary';
      return say('What is the monthly salary range? For example: 15000-20000.');
    case 'emp_salary': {
      const nums = text.replace(/[,₹\s]/g, '').match(/(\d+)(?:k)?(?:-|to)(\d+)(?:k)?/i);
      if (!nums) return say('Please send it like 15000-20000.');
      const org = svc.db.get<{ city: string | null; area: string | null }>('SELECT city, area FROM organisations WHERE owner_account_id = ?', acct!.id)!;
      const job = await createJob(svc, acct!, { title: s.data.job_title, city: org.city, area: org.area, salary_min: Number(nums[1]), salary_max: Number(nums[2]) });
      s.state = 'menu';
      s.data = {};
      return say(
        `Your ${job.title} post is in review. It goes live once your business is verified, usually the same day. ${job.charge.free ? 'This post is from your free monthly posts.' : `This post used ${job.charge.credits} credits.`} See applicants at ${svc.cfg.baseUrl}/app`,
      );
    }
    case 'support': {
      const r = await openTicket(svc, { accountId: acct?.id, phone, channel: 'whatsapp', body: text });
      s.state = 'menu';
      return say(r.answer);
    }
    default:
      s.state = 'menu';
      return say(`${GREETING} What would you like to do?`, MENU);
  }
}

async function onDocument(svc: Services, m: InboundMsg, acct: Account | null, s: Session, say: (b: string, btn?: string[]) => void) {
  if (!acct || acct.type !== 'candidate') return say('Reply 1 first to make your job seeker card, then send your resume.');
  let bytes: Uint8Array | null = null;
  if (m.simulatedFileText) bytes = new TextEncoder().encode(m.simulatedFileText);
  else if (m.mediaId) bytes = (await svc.wa.fetchMedia(m.mediaId))?.bytes ?? null;
  if (!bytes) return say(`We could not open that file here. Please upload it at ${svc.cfg.baseUrl}/app instead.`);
  const r = await attachResume(svc, acct, bytes, m.filename ?? m.mime ?? 'resume.pdf');
  const card = svc.db.get<{ city: string }>('SELECT city FROM cards WHERE account_id = ?', acct.id)!;
  return listJobs(svc, acct, card.city, s, say, `Resume added. We found these skills: ${r.card.skills.slice(0, 6).join(', ') || 'none yet'}.`);
}

function listJobs(svc: Services, a: Account, city: string | null, s: Session, say: (b: string, btn?: string[]) => void, intro?: string, page = 1) {
  const jobs = searchJobs(svc, { city: city ?? undefined, page }).slice(0, 5);
  s.state = 'jobs';
  s.data.listed = jobs.map((j) => j.id);
  s.data.city = city;
  s.data.page = page;
  const head = intro ? `${intro}\n\n` : '';
  if (!jobs.length) return say(`${head}No open jobs in ${city ?? 'your city'} right now. Reply ALERTS and we will message you when one comes.`);
  const lines = jobs.map((j, i) => `${i + 1}. ${j.title}, ${j.org_name}, ${j.area ? `${j.area}, ` : ''}${j.city}. ₹${j.salary_min.toLocaleString('en-IN')} to ₹${j.salary_max.toLocaleString('en-IN')}`);
  say(`${head}Jobs near you:\n${lines.join('\n')}\n\nReply a number to apply, or MORE.`);
}

function statusLabel(s: string) {
  return ({ applied: 'applied', shortlisted: 'shortlisted, book a slot', invited: 'invited to interview', booked: 'interview booked', interviewed: 'interviewed', hired: 'selected', not_selected: 'not selected', withdrawn: 'withdrawn' } as Record<string, string>)[s] ?? s;
}
