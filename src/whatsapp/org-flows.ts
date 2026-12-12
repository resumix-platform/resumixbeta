// Sprint 4 WhatsApp flows for colleges and agencies. Placement officers see students by
// department, answer employer requests and book drives; students join with their college's code;
// employers ask a college for a campus drive; agencies switch client workspace, bulk screen and
// get client reports and partner earnings. Every id is looked up again under the tapper's own
// organisation, so a forged id finds nothing.
import type { Services } from '../services.ts';
import type { Account } from '../domain/accounts.ts';
import {
  answerDrive, bookDrive, collegeByCode, collegesNear, decideRequest, departments, driveDates, joinCollege,
  openReport, ownOrg, pendingRequests, placementReport, requestCampus, studentsIn,
} from '../domain/campus.ts';
import { bulkQuote, bulkScreen, clientReport, earnings, useWorkspace, workspace, workspaces } from '../domain/agency.ts';
import { parseJson } from '../db/db.ts';
import { notFound } from '../lib/http.ts';
import { employerOrg, jobsMenu, type Say } from './employer-cards.ts';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---- College -----------------------------------------------------------------------------------

export function collegeMenu(svc: Services, a: Account, say: Say) {
  const c = ownOrg(svc, a, 'college');
  const n = svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM college_students WHERE org_id = ?', c.id)!.n;
  const waiting = pendingRequests(svc, c.id).length;
  say(
    `${c.name}: ${plural(n, 'student')} on Resumix${waiting ? `, ${plural(waiting, 'employer request')} waiting` : ''}. Students join by sending JOIN ${c.invite_code} to this number.`,
    [{ id: 'college:depts', title: 'Students' }, { id: 'college:requests', title: 'Employer requests' }, { id: 'college:report', title: 'Placement report' }],
  );
}

export function collegeAction(svc: Services, a: Account | null, verb: string, a1: string, say: Say) {
  const c = ownOrg(svc, a, 'college');
  if (verb === 'depts') {
    const ds = departments(svc, c.id);
    if (!ds.length) return say('No departments are set up yet. Reply PERSON and our team will add them.');
    return say(`Students in ${c.name} by department. Tap one to see its students.`, undefined, {
      button: 'Departments',
      rows: ds.map((d) => ({ id: `college:dept:${d.id}`, title: `${d.name} (${d.n})`.slice(0, 24) })),
    });
  }
  if (verb === 'dept') {
    const { dept, students } = studentsIn(svc, c.id, a1);
    if (!students.length) return say(`No ${dept.name} students have joined yet. Share JOIN ${c.invite_code} with them.`);
    return say(
      [`${dept.name} students (${students.length}):`, ...students.map((s, i) => `${i + 1}. ${s.name ?? 'Student'}: ${parseJson<string[]>(s.skills, []).slice(0, 3).join(', ') || 'no skills yet'}${s.placed ? ', placed' : ''}`)].join('\n'),
      [{ id: 'college:depts', title: 'All departments' }],
    );
  }
  if (verb === 'requests') {
    const rs = pendingRequests(svc, c.id);
    if (!rs.length) return say('No employer requests are waiting.');
    const r = rs[0];
    return say(`${r.employer_name} wants to hire your students for ${r.roles}.${rs.length > 1 ? ` ${rs.length - 1} more after this.` : ''}`, [
      { id: `campus:approve:${r.id}`, title: 'Approve' }, { id: `campus:reject:${r.id}`, title: 'Reject' },
    ]);
  }
  if (verb === 'report') return say(placementReport(svc, c.id).body, [{ id: 'college:depts', title: 'Students' }]);
  throw notFound('Not found');
}

/** campus:approve|reject:<request> (college), campus:ask:<college> (employer), campus:dept:<college>:<dept> (student). */
export async function campusAction(svc: Services, a: Account | null, verb: string, a1: string, a2: string, say: Say) {
  if (verb === 'approve' || verb === 'reject') {
    const c = ownOrg(svc, a, 'college');
    const r = await decideRequest(svc, c.id, a1, verb === 'approve');
    if (verb === 'reject') return say(`Done. We told ${r.employer_name}.`);
    return say(`Approved. Pick a drive date for ${r.employer_name}:`, driveDates(svc.clock.now()).map((d) => ({ id: `drive:new:${r.id}:${d.key}`, title: d.title })));
  }
  if (verb === 'ask') {
    const org = employerOrg(svc, a);
    const r = await requestCampus(svc, org as any, a1);
    return say(`Sent to ${r.college.name}. We tell you here when they answer.`);
  }
  if (verb === 'dept') {
    if (!a || a.type !== 'candidate') throw notFound('Not found');
    const d = joinCollege(svc, a, a1, a2);
    return say(`You are in ${d.org_name}, ${d.name}. Your placement officer can now see your card and how your applications go.`, [{ id: 'menu:jobs', title: 'See jobs' }]);
  }
  throw notFound('Not found');
}

/** drive:new:<request>:<yyyymmdd> (college), drive:book|no:<drive> (employer). */
export async function driveAction(svc: Services, a: Account | null, verb: string, a1: string, a2: string, say: Say) {
  if (verb === 'new') {
    const c = ownOrg(svc, a, 'college');
    const d = await bookDrive(svc, c.id, a1, a2);
    return say(`Drive booked for ${d.words}. We sent ${d.employer} the drive details${d.status === 'blocked' ? ', and our team will call them too' : ''}.`);
  }
  if (verb === 'book' || verb === 'no') {
    const org = employerOrg(svc, a);
    const d = await answerDrive(svc, org.id, a1, verb === 'book');
    return say(verb === 'book' ? `Booked. You have a slot in the ${d.college} drive on ${d.words}. We tell ${d.college}.` : `Okay. You are not in the ${d.college} drive on ${d.words}.`);
  }
  throw notFound('Not found');
}

/** JOIN <code>: a student joins their college. */
export function joinCommand(svc: Services, a: Account | null, code: string, say: Say) {
  if (!a || a.type !== 'candidate') return say(`Make your job seeker card first: reply 1. Then send JOIN ${code.toUpperCase()} again.`);
  const c = collegeByCode(svc, code);
  if (!c) return say('There is no college with that code. Check it with your placement officer.');
  const ds = departments(svc, c.id);
  if (!ds.length) return say(`${c.name} has not set up departments yet. Please try again later.`);
  say(`Join ${c.name}? Pick your department. Your placement officer will see your card and how your applications go.`, undefined, {
    button: 'Departments',
    rows: ds.map((d) => ({ id: `campus:dept:${c.id}:${d.id}`, title: d.name.slice(0, 24) })),
  });
}

/** CAMPUS: a verified employer picks a college in its city to ask for a campus drive. */
export function campusCommand(svc: Services, a: Account | null, say: Say) {
  const org = employerOrg(svc, a) as any;
  const cs = collegesNear(svc, org.city ?? null);
  if (!cs.length) return say(`No colleges in ${org.city ?? 'your city'} are on Resumix yet. We will tell you when one joins.`);
  say('Pick a college to ask for a campus drive. We send them your live jobs.', undefined, {
    button: 'Colleges',
    rows: cs.map((c) => ({ id: `campus:ask:${c.id}`, title: c.name.slice(0, 24), description: plural(c.students, 'student') })),
  });
}

// ---- Agency ------------------------------------------------------------------------------------

export function agencyMenu(svc: Services, a: Account, say: Say) {
  const ag = ownOrg(svc, a, 'agency');
  const n = workspaces(svc, ag.id).length;
  say(`${ag.name}: ${plural(n, 'client workspace')}. Balance: ${svc.wallet.balance(ag.id).total} credits.`, [
    { id: 'ws:list', title: 'Clients' }, { id: 'pay:packs', title: 'Buy credits' }, { id: 'partner:earnings', title: 'Earnings' },
  ]);
}

export function wsAction(svc: Services, a: Account | null, verb: string, a1: string, say: Say) {
  if (verb === 'list') {
    const ag = ownOrg(svc, a, 'agency');
    const ws = workspaces(svc, ag.id);
    if (!ws.length) return say('You have no client workspaces yet. Reply PERSON and our team will add one.');
    return say('Pick a client to work on.', undefined, {
      button: 'Clients',
      rows: ws.map((w) => ({ id: `ws:use:${w.id}`, title: w.name.slice(0, 24), description: `${plural(w.live, 'live job')}, ${plural(w.applicants, 'applicant')}` })),
    });
  }
  const menu = (id: string) => [{ id: `ws:screen:${id}`, title: 'Bulk screen' }, { id: `ws:report:${id}`, title: 'Client report' }, { id: 'ws:list', title: 'Switch client' }];
  if (verb === 'use') {
    const u = useWorkspace(svc, a!, a1);
    return say(`${u.ws.name}: ${plural(u.live, 'live job')}, ${plural(u.applicants, 'applicant')}. Everything you do now is for ${u.ws.name}.`, undefined, {
      button: 'Work on it',
      rows: [
        { id: `ws:jobs:${u.ws.id}`, title: 'Jobs and candidates' },
        { id: 'emp:newjob', title: 'Post a job' },
        { id: `ws:screen:${u.ws.id}`, title: 'Bulk screen' },
        { id: `ws:report:${u.ws.id}`, title: 'Client report' },
        { id: 'ws:list', title: 'Switch client' },
      ],
    });
  }
  if (verb === 'jobs') {
    const u = useWorkspace(svc, a!, a1);
    if (jobsMenu(svc, a!, say)) return;
    return say(`${u.ws.name} has no live jobs yet.`, [{ id: 'emp:newjob', title: 'Post a job' }, { id: 'ws:list', title: 'Switch client' }]);
  }
  if (verb === 'screen') {
    const q = bulkQuote(svc, a!, a1);
    if (!q.count) return say(`Nothing to screen in ${q.ws.name}. Every resume is already screened.`, menu(q.ws.id));
    const ask = `Screen ${plural(q.count, 'resume')} for ${q.quote.credits} credits? Balance: ${q.quote.balance_before} credits.`;
    if (!q.quote.enough) return say(`${ask} That is not enough. Top up first.`, [{ id: 'pay:packs', title: 'Top up' }, { id: `ws:use:${q.ws.id}`, title: 'Back' }]);
    return say(ask, [{ id: `ws:screen_ok:${q.ws.id}`, title: 'Yes, screen' }, { id: `ws:use:${q.ws.id}`, title: 'Back' }]);
  }
  if (verb === 'screen_ok') {
    const r = bulkScreen(svc, a!, a1);
    if (!r.count) return say(`Nothing to screen in ${r.ws.name}. Every resume is already screened.`);
    return say(`Screening ${plural(r.count, 'resume')} for ${r.ws.name}. ${r.credits} credits are held and taken as each one is done. We send the report here.`);
  }
  if (verb === 'report') {
    workspace(svc, a, a1);
    const r = clientReport(svc, a!, a1);
    return say(`${r.body}\n\nYou can forward this to your client.`, menu(a1));
  }
  throw notFound('Not found');
}

export function reportAction(svc: Services, a: Account | null, id: string, say: Say) {
  say(openReport(svc, a, id));
}

export function partnerAction(svc: Services, a: Account | null, say: Say) {
  say(earnings(svc, a!));
}
