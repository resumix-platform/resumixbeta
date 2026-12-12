// The WhatsApp conversation. One state machine per phone number, stored in wa_sessions.
// English with a Tamil greeting (decided 11 Dec). Replies are free-form because the person wrote
// to us in the last 24 hours; anything proactive uses approved templates elsewhere.
import { focusFromIds } from '../domain/agency.ts';
import { agencyMenu, campusAction, campusCommand, collegeAction, collegeMenu, driveAction, joinCommand, partnerAction, reportAction, wsAction } from './org-flows.ts';
import type { Services } from '../services.ts';
import { findOrCreateAccount, setConsent, type Account } from '../domain/accounts.ts';
import { attachResume, orgFor, updateCard, upsertOrg } from '../domain/profiles.ts';
import { apply, createJob, myApplications, searchJobs } from '../domain/hiring.ts';
import { openTicket } from '../domain/support.ts';
import { deleteAccount } from '../domain/accounts.ts';
import { parseJson } from '../db/db.ts';
import { HttpError } from '../lib/http.ts';
import { randomId } from '../lib/crypto.ts';
import { DAY } from '../lib/time.ts';
import type { Button, List } from '../integrations/whatsapp.ts';
import { interviewAction, jobAction, savedJobs, aiAction, myDataSummary, offerAction } from './seeker-actions.ts';
import { payPacks, payPack, payBalance, jobManage, jobSetStatus, bookAll, bookAllWindow, bookAllConfirm, resultTap, offerDate, rateTap } from './employer-close.ts';
import { jobsMenu, cardsList, openCard, skipCard, unlockQuote, unlockConfirm, bookStart, slotWindow, bookSlot, type Say } from './employer-cards.ts';

type Session = { state: string; data: Record<string, any> };
export type InboundMsg = {
  phone: string; name?: string; kind: 'text' | 'button' | 'document' | 'other'; text: string;
  /** Id of the tapped button, list row or template button (see the action ids in the spec). */
  actionId?: string;
  mediaId?: string; mime?: string; filename?: string; simulatedFileText?: string;
};

const GREETING = 'Vanakkam! Welcome to Resumix.';
const MENU: List = {
  button: 'Choose',
  rows: [
    { id: 'role:job', title: 'Find a job', description: 'Job seekers and students' },
    { id: 'role:hire', title: 'Hire staff', description: 'Shops, SMBs and HR teams' },
    { id: 'role:college', title: 'College placement', description: 'Placement officers' },
    { id: 'role:agency', title: 'Agency or partner', description: 'Recruitment agencies and partners' },
  ],
};
export const FALLBACK = "Sorry, I didn't get that. Tap Menu, or send PERSON to reach our team.";
const HANDOFF = 'I have asked our team to reply here. They answer between 9 AM and 9 PM. I will stay quiet for 24 hours; send MENU if you want me back sooner.';
const NO_FEES = 'Resumix never asks you for money for a job. If someone did, send REPORT.';

/** Prefilled texts from the website's WhatsApp links pick a role straight away. */
const PREFILLED: [RegExp, string][] = [
  [/^hi,? i want a job/, 'role:job'],
  [/^hi,? i'?m a student/, 'role:job'],
  [/^hi,? i'?m hiring/, 'role:hire'],
  [/^hi,? i want the (starter|growth|team) plan/, 'role:hire'],
  [/^hi,? i'?m a placement officer/, 'role:college'],
  [/^hi,? i run a recruitment agency/, 'role:agency'],
  [/^hi,? i want to be a partner/, 'role:agency'],
];

type Contact = { phone: string; handoff_until: number | null; handoff_ticket_id: string | null; misses: number };

function getContact(svc: Services, phone: string, accountId: string | null): Contact {
  const now = svc.clock.now();
  svc.db.run(
    `INSERT INTO wa_contacts (phone, account_id, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (phone) DO UPDATE SET account_id = COALESCE(excluded.account_id, wa_contacts.account_id), updated_at = excluded.updated_at`,
    phone, accountId, now, now,
  );
  return svc.db.get<Contact>('SELECT * FROM wa_contacts WHERE phone = ?', phone)!;
}

/** Hand the chat to a person: an escalated ticket, an alert, and the bot pauses for 24 hours. */
function startHandoff(svc: Services, phone: string, accountId: string | null, reason: string) {
  const now = svc.clock.now();
  const recent = svc.db.all<{ body: string }>(`SELECT body FROM messages WHERE phone = ? AND direction = 'in' ORDER BY created_at DESC LIMIT 5`, phone).map((r) => r.body).reverse();
  const id = randomId('tkt_');
  svc.db.run(
    `INSERT INTO support_tickets (id, account_id, phone, channel, body, intent, priority, status, owner, created_at) VALUES (?, ?, ?, 'whatsapp', ?, 'handoff', 'normal', 'escalated', 'founder', ?)`,
    id, accountId, phone, `${reason}. Last messages: ${recent.join(' / ')}`.slice(0, 2000), now,
  );
  svc.db.run('UPDATE wa_contacts SET handoff_until = ?, handoff_ticket_id = ?, misses = 0 WHERE phone = ?', now + DAY, id, phone);
  svc.alert('warn', 'support', `WhatsApp chat handed to a person (${reason})`);
  svc.track('wa_handoff', accountId, { reason });
}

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

function orgMenu(svc: Services, a: Account, say: Say) {
  if (a.type === 'college') collegeMenu(svc, a, say);
  else agencyMenu(svc, a, say);
}

/** Handles one inbound message and sends the replies. Returns the reply texts (for tests and the simulator). */
export async function handleInbound(svc: Services, m: InboundMsg): Promise<string[]> {
  const replies: { body: string; buttons?: (string | Button)[]; list?: List }[] = [];
  const say: Say = (body, buttons, list) => { replies.push({ body, buttons, list }); };
  const phone = m.phone.replace(/\D/g, '');
  const text = (m.text ?? '').trim();
  const cmd = text.toLowerCase();
  const s = getSession(svc, phone);
  let acct = svc.db.get<Account>(`SELECT * FROM accounts WHERE phone = ? AND status = 'active'`, phone) ?? null;
  const contact = getContact(svc, phone, acct?.id ?? null);
  const now = svc.clock.now();
  // The person wrote, so what was held for them (pending template or closed window) can go now.
  await svc.wa.releaseHeld(phone);

  // During a handoff a person answers; the bot stays quiet unless asked back with MENU.
  if (contact.handoff_until && contact.handoff_until > now) {
    if (cmd !== 'menu') return [];
    svc.db.run('UPDATE wa_contacts SET handoff_until = NULL WHERE phone = ?', phone);
  }

  let missed = false;
  const miss = (hint?: string) => { missed = true; if (hint) say(hint); else say(FALLBACK, undefined, MENU); };
  const action = m.actionId && /^(role|emp|card|slotwin|iv|job|alerts|menu|ai|pay|verify|person|res|rate|offer|bookallwin|campus|drive|college|ws|rep|partner):/.test(m.actionId) ? m.actionId : PREFILLED.find(([re]) => re.test(cmd))?.[1];

  // Someone whose first message is already a menu choice gets that choice, not the greeting.
  if (s.state === 'new' && /^(find a job|hire staff)$/.test(cmd)) s.state = 'menu';

  try {
    if (action) {
      await onAction(svc, m, action, acct, s, say, (a) => (acct = a));
    } else if (/^(person|agent|human|talk to us|talk to a person)$/.test(cmd)) {
      startHandoff(svc, phone, acct?.id ?? null, 'asked for a person');
      say(HANDOFF);
    } else if (/^(pay|fee|fees|money|payment|top up|topup|buy credits|credits|balance)$/.test(cmd)) {
      const payer = acct?.type === 'employer' || acct?.type === 'agency';
      if (payer && /^(credits|balance)$/.test(cmd)) payBalance(svc, acct!, say);
      else if (payer) payPacks(svc, acct!, say);
      else say(NO_FEES);
    } else if (cmd === 'report') {
      startHandoff(svc, phone, acct?.id ?? null, 'REPORT: possible scam or abuse');
      say('Thank you for telling us. Our team will look at it today and reply here. Do not pay anyone for a job.');
    } else if (/^(thanks|thank you|ok|okay|thx)\b/.test(cmd)) {
      say('You are welcome. Send MENU any time.');
    } else if (/^join\s+[a-z0-9]{4,10}$/.test(cmd)) {
      joinCommand(svc, acct, cmd.split(/\s+/)[1], say);
    } else if (cmd === 'campus' && acct?.type === 'employer') {
      campusCommand(svc, acct, say);
    } else if (/^(students|clients|earnings)$/.test(cmd) && (acct?.type === 'college' || acct?.type === 'agency')) {
      if (cmd === 'students' && acct.type === 'college') collegeAction(svc, acct, 'depts', '', say);
      else if (cmd === 'clients' && acct.type === 'agency') wsAction(svc, acct, 'list', '', say);
      else if (cmd === 'earnings' && acct.type === 'agency') partnerAction(svc, acct, say);
      else orgMenu(svc, acct, say);
    } else if (/^(hi|hello|hey|vanakkam|start|menu)\b/.test(cmd) && (acct?.type === 'college' || acct?.type === 'agency')) {
      s.state = 'menu';
      orgMenu(svc, acct, say);
    } else if (/^(hi|hello|hey|vanakkam|start|menu)\b/.test(cmd) || s.state === 'new') {
      s.state = 'menu';
      say(`${GREETING} What would you like to do?`, undefined, MENU);
    } else if (cmd === 'stop') {
      if (acct) setConsent(svc, acct.id, 'marketing', false);
      say('Done. You will not get job alerts. You will still get updates about jobs you applied to. Reply START to see the menu.');
    } else if (cmd === 'my data') {
      if (!acct) say('Resumix holds nothing about you yet.');
      else myDataSummary(svc, acct, say);
    } else if (cmd === 'saved' || cmd === 'saved jobs') {
      if (!acct || acct.type !== 'candidate') say('You have no saved jobs. Reply MENU to find a job.');
      else savedJobs(svc, acct, say);
    } else if (cmd === 'delete' || cmd === 'delete my data') {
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
      say('Tell us what went wrong in one message and we will help, or send PERSON to reach our team.');
    } else if (m.kind === 'document') {
      await onDocument(svc, m, acct, s, say);
    } else {
      await onState(svc, m, text, cmd, acct, s, say, (a) => (acct = a), miss);
    }
  } catch (e) {
    if (e instanceof HttpError) say(e.message);
    else {
      console.error('[bot]', e);
      say('Sorry, something went wrong on our side. Please try again in a minute.');
    }
  }

  // Two messages in a row the bot did not understand: hand over to a person.
  if (missed && contact.misses + 1 >= 2) {
    replies.length = 0;
    startHandoff(svc, phone, acct?.id ?? null, 'bot did not understand twice');
    say(HANDOFF);
  } else {
    svc.db.run('UPDATE wa_contacts SET misses = ?, account_id = COALESCE(?, account_id) WHERE phone = ?', missed ? contact.misses + 1 : 0, acct?.id ?? null, phone);
  }

  saveSession(svc, phone, s);
  for (const r of replies) await svc.wa.send({ phone, accountId: acct?.id, kind: 'reply', body: r.body, buttons: r.buttons, list: r.list });
  return replies.map((r) => {
    const titles = r.list ? r.list.rows.map((x) => x.title) : (r.buttons ?? []).map((b) => (typeof b === 'string' ? b : b.title));
    return r.body + (titles.length ? `\n[${titles.join(' | ')}]` : '');
  });
}

/** Taps on buttons and list rows. Ids carry the record; every handler re-checks who owns it. */
async function onAction(svc: Services, m: InboundMsg, id: string, acct: Account | null, s: Session, say: Say, setAcct: (a: Account) => void) {
  const [kind, verb, a1, a2] = id.split(':');
  const phone = m.phone.replace(/\D/g, '');
  // An agency tapping a client's job, card, interview or offer works inside that client.
  if (acct?.type === 'agency' && /^(emp|card|slotwin|bookallwin|res|rate|offer)$/.test(kind)) focusFromIds(svc, acct, [a1, verb]);
  if (kind === 'role') {
    if (verb === 'job' || verb === 'hire') {
      s.state = 'menu';
      return onState(svc, m, verb === 'job' ? 'find' : 'hire', verb === 'job' ? 'find' : 'hire', acct, s, say, setAcct, () => say(FALLBACK, undefined, MENU));
    }
    s.state = 'org_intake';
    s.data.role = verb;
    return say(`Our team sets up ${verb === 'college' ? 'college placement' : 'agency and partner'} accounts. Send your ${verb === 'college' ? 'college' : 'agency'} name and city in one message, and we will reply here today.`);
  }
  if (kind === 'emp') {
    if (verb === 'cards') return cardsList(svc, acct, a1, say);
    if (verb === 'job') return jobManage(svc, acct, a1, say);
    if (verb === 'pause' || verb === 'resume' || verb === 'close' || verb === 'close_ok') return jobSetStatus(svc, acct, a1, verb, say);
    if (verb === 'bookall') return bookAll(svc, acct, a1, say);
    if (verb === 'bookall_ok') return bookAllConfirm(svc, acct, a1, say);
    if (verb === 'newjob') {
      s.state = 'emp_job_title';
      return say('What job do you want to fill? For example: Accountant, Delivery boy, Sales executive.');
    }
  }
  if (kind === 'card') {
    if (verb === 'open') return openCard(svc, acct, a1, say);
    if (verb === 'skip') return skipCard(svc, acct, a1, say);
    if (verb === 'unlock') return unlockQuote(svc, acct, a1, say);
    if (verb === 'unlock_ok') return unlockConfirm(svc, acct, a1, say);
    if (verb === 'book') return bookStart(svc, acct, a1, say);
    if (verb === 'slot') return bookSlot(svc, acct, a1, a2, say);
  }
  if (kind === 'slotwin') return slotWindow(svc, acct, verb, a1, say);
  if (kind === 'bookallwin') return bookAllWindow(svc, acct, verb, a1, say);
  if (kind === 'res') return resultTap(svc, acct, verb, a1, say);
  if (kind === 'rate') return rateTap(svc, acct, verb, a1, say);
  if (kind === 'offer' && verb === 'date') return offerDate(svc, acct, a1, a2, say);
  if (kind === 'offer') {
    if (!acct || acct.type !== 'candidate') return say(FALLBACK, undefined, MENU);
    return offerAction(svc, acct, verb, a1, say);
  }
  if (kind === 'college') return collegeAction(svc, acct, verb, a1, say);
  if (kind === 'campus') return campusAction(svc, acct, verb, a1, a2, say);
  if (kind === 'drive') return driveAction(svc, acct, verb, a1, a2, say);
  if (kind === 'ws') return wsAction(svc, acct, verb, a1, say);
  if (kind === 'rep' && verb === 'open') return reportAction(svc, acct, a1, say);
  if (kind === 'partner') return partnerAction(svc, acct, say);
  if (kind === 'pay') {
    if (acct?.type !== 'employer' && acct?.type !== 'agency') return say(NO_FEES);
    if (verb === 'pack') return payPack(svc, acct, a1, say);
    if (verb === 'balance') return payBalance(svc, acct, say);
    return payPacks(svc, acct, say);
  }
  if (kind === 'person') {
    startHandoff(svc, phone, acct?.id ?? null, 'asked for a person');
    return say(HANDOFF);
  }
  if (kind === 'verify' && verb === 'again') {
    const org = acct?.type === 'employer' ? svc.db.get<{ verify_note: string | null; verification: string }>('SELECT verify_note, verification FROM organisations WHERE owner_account_id = ?', acct.id) : undefined;
    if (!org) return say(FALLBACK, undefined, MENU);
    if (org.verification === 'verified') return say('Your business is already verified.', [{ id: 'emp:newjob', title: 'Post a job' }]);
    startHandoff(svc, phone, acct!.id, 'verification document');
    return say(`We still need: ${org.verify_note ?? 'a GST certificate, Udyam certificate or shop licence'}. Send it here as a photo or PDF and our team will check it, between 9 AM and 9 PM.`);
  }
  if (kind === 'alerts' && verb === 'stop') {
    if (acct) setConsent(svc, acct.id, 'marketing', false);
    return say('Done. You will not get job alerts. Reply START to see the menu.');
  }
  if (kind === 'menu' && verb === 'jobs') {
    if (!acct || acct.type !== 'candidate') return say(FALLBACK, undefined, MENU);
    const card = svc.db.get<{ city: string | null }>('SELECT city FROM cards WHERE account_id = ?', acct.id);
    return listJobs(svc, acct, card?.city ?? null, s, say);
  }
  // Job seeker taps: interviews, jobs and AI interviews. Ids are re-checked against this account.
  if (kind === 'iv' || kind === 'job' || kind === 'ai') {
    if (!acct || acct.type !== 'candidate') return say(FALLBACK, undefined, MENU);
    if (kind === 'iv') return interviewAction(svc, acct, verb, a1, a2, say);
    if (kind === 'job') return jobAction(svc, acct, verb, a1, say);
    return aiAction(svc, acct, verb, a1, say);
  }
  return say(FALLBACK, undefined, MENU);
}

async function onState(
  svc: Services, m: InboundMsg, text: string, cmd: string, acct: Account | null, s: Session,
  say: Say, setAcct: (a: Account) => void, miss: (hint?: string) => void,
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
        if (jobsMenu(svc, a, say)) return;
        const org = svc.db.get('SELECT id FROM organisations WHERE owner_account_id = ?', a.id);
        s.state = org ? 'emp_job_title' : 'emp_business';
        return say(org ? 'What job do you want to fill? For example: Accountant, Delivery boy, Sales executive.' : 'What is the name of your business?');
      }
      if (cmd === '3') return say('Reply STATUS to see your applications.');
      return miss();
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
      return miss('Reply with a job number to apply, MORE for more jobs, or ALERTS to get new jobs on WhatsApp.');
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
      const org = orgFor(svc, acct!);
      const job = await createJob(svc, acct!, { title: s.data.job_title, city: org.city, area: org.area, salary_min: Number(nums[1]), salary_max: Number(nums[2]) });
      s.state = 'menu';
      s.data = {};
      return say(
        `Your ${job.title} post is in review. It goes live once your business is verified, usually the same day. ${job.charge.free ? 'This post is from your free monthly posts.' : `This post used ${job.charge.credits} credits.`} See applicants at ${svc.cfg.baseUrl}/app`,
      );
    }
    case 'org_intake':
      startHandoff(svc, phone, acct?.id ?? null, `${s.data.role === 'college' ? 'College' : 'Agency or partner'} signup: ${text.slice(0, 200)}`);
      s.state = 'menu';
      return say('Thank you. Our team will reply here today to set up your account.');
    case 'support': {
      const r = await openTicket(svc, { accountId: acct?.id, phone, channel: 'whatsapp', body: text });
      s.state = 'menu';
      return say(r.answer);
    }
    default:
      s.state = 'menu';
      return say(`${GREETING} What would you like to do?`, undefined, MENU);
  }
}

async function onDocument(svc: Services, m: InboundMsg, acct: Account | null, s: Session, say: Say) {
  if (!acct || acct.type !== 'candidate') return say('Reply 1 first to make your job seeker card, then send your resume.');
  let bytes: Uint8Array | null = null;
  if (m.simulatedFileText) bytes = new TextEncoder().encode(m.simulatedFileText);
  else if (m.mediaId) bytes = (await svc.wa.fetchMedia(m.mediaId))?.bytes ?? null;
  if (!bytes) return say(`We could not open that file here. Please upload it at ${svc.cfg.baseUrl}/app instead.`);
  const r = await attachResume(svc, acct, bytes, m.filename ?? m.mime ?? 'resume.pdf');
  const card = svc.db.get<{ city: string }>('SELECT city FROM cards WHERE account_id = ?', acct.id)!;
  return listJobs(svc, acct, card.city, s, say, `Resume added. We found these skills: ${r.card.skills.slice(0, 6).join(', ') || 'none yet'}.`);
}

function listJobs(svc: Services, a: Account, city: string | null, s: Session, say: Say, intro?: string, page = 1) {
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

