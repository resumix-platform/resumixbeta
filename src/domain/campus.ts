// Colleges: the founder sets one up, students join with its invite code and pick a department,
// employers ask it for a campus drive, the placement officer approves and books a date, and a
// placement report goes out every Monday. Every lookup is under the college's own organisation.
import type { Services } from '../services.ts';
import type { Account } from './accounts.ts';
import { findOrCreateAccount } from './accounts.ts';
import { AGENCY_PLANS, COLLEGE_FREE_STUDENTS } from './pricing.ts';
import { badRequest, conflict, notFound } from '../lib/http.ts';
import { randomId } from '../lib/crypto.ts';
import { DAY, fmtIst, istDayKey, istToMs } from '../lib/time.ts';

export type OrgKind = 'employer' | 'college' | 'agency' | 'client';
export type Org = {
  id: string; owner_account_id: string; name: string; city: string | null; kind: OrgKind; plan: string | null;
  invite_code: string | null; parent_org_id: string | null; verification: string; created_at: number;
};

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function inviteCode(): string {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(b, (x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
}

/** Founder sets up a college or agency: its owner's account, a verified organisation, departments. */
export function setupOrg(svc: Services, adminId: string, b: { kind: string; name: string; city: string; phone: string; owner_name: string; plan?: string; departments?: string[] }) {
  if (b.kind !== 'college' && b.kind !== 'agency') throw badRequest('invalid_kind', 'Kind must be college or agency');
  const plan = b.kind === 'agency' ? (b.plan ?? 'starter') : 'free';
  if (b.kind === 'agency' && !AGENCY_PLANS[plan]) throw badRequest('invalid_plan', `Plan must be one of ${Object.keys(AGENCY_PLANS).join(', ')}`);
  const phone = b.phone.replace(/\D/g, '');
  const existing = svc.db.get<Account>('SELECT * FROM accounts WHERE phone = ?', phone);
  if (existing && existing.type !== b.kind) throw conflict('phone_in_use', `This number already has a ${existing.type} account`);
  if (existing && svc.db.get('SELECT 1 FROM organisations WHERE owner_account_id = ? AND kind = ?', existing.id, b.kind)) throw conflict('exists', 'This number already runs one');
  const now = svc.clock.now();
  const id = randomId('org_');
  svc.db.tx(() => {
    const acct = findOrCreateAccount(svc, phone, b.kind as any, b.owner_name.slice(0, 80));
    svc.db.run(
      `INSERT INTO organisations (id, owner_account_id, name, city, kind, plan, invite_code, verification, verified_at, registration_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?)`,
      id, acct.id, b.name.slice(0, 80), b.city.slice(0, 60), b.kind, plan, b.kind === 'college' ? inviteCode() : null, now, `set up by founder ${adminId}`, now,
    );
    for (const d of (b.departments ?? []).slice(0, 30)) {
      svc.db.run('INSERT OR IGNORE INTO departments (id, org_id, name, created_at) VALUES (?, ?, ?, ?)', randomId('dep_'), id, d.trim().slice(0, 40), now);
    }
  });
  svc.track('org_setup', adminId, { kind: b.kind, plan });
  return svc.db.get<Org>('SELECT * FROM organisations WHERE id = ?', id)!;
}

/** The college, agency or employer business this account owns (never a client workspace). */
export function ownOrg(svc: Services, a: Account | null, kind: OrgKind): Org {
  const org = a?.type === kind ? svc.db.get<Org>('SELECT * FROM organisations WHERE owner_account_id = ? AND kind = ?', a.id, kind) : undefined;
  if (!org) throw notFound('Not found');
  return org;
}

// ---- Students ----------------------------------------------------------------------------------

export function collegeByCode(svc: Services, code: string) {
  return svc.db.get<Org>(`SELECT * FROM organisations WHERE invite_code = ? AND kind = 'college'`, code.trim().toUpperCase());
}

export function departments(svc: Services, orgId: string) {
  return svc.db.all<{ id: string; name: string; n: number }>(
    `SELECT d.id, d.name, (SELECT COUNT(*) FROM college_students s WHERE s.department_id = d.id) AS n
     FROM departments d WHERE d.org_id = ? ORDER BY d.name`, orgId,
  );
}

/** A student joins (or moves department in) their college. Joining lets the college see their card. */
export function joinCollege(svc: Services, student: Account, orgId: string, deptId: string) {
  const dept = svc.db.get<{ id: string; name: string; org_name: string }>(
    'SELECT d.id, d.name, o.name AS org_name FROM departments d JOIN organisations o ON o.id = d.org_id WHERE d.id = ? AND d.org_id = ?', deptId, orgId,
  );
  if (!dept) throw notFound('Department not found');
  const already = svc.db.get('SELECT 1 FROM college_students WHERE org_id = ? AND account_id = ?', orgId, student.id);
  const count = svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM college_students WHERE org_id = ?', orgId)!.n;
  if (!already && count >= COLLEGE_FREE_STUDENTS) throw conflict('college_full', `${dept.org_name} has reached ${COLLEGE_FREE_STUDENTS} students. Ask your placement officer.`);
  svc.db.run(
    `INSERT INTO college_students (org_id, account_id, department_id, joined_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (org_id, account_id) DO UPDATE SET department_id = excluded.department_id`,
    orgId, student.id, dept.id, svc.clock.now(),
  );
  svc.track('college_joined', student.id, { org: orgId });
  return dept;
}

export function studentsIn(svc: Services, orgId: string, deptId: string) {
  const dept = svc.db.get<{ id: string; name: string }>('SELECT id, name FROM departments WHERE id = ? AND org_id = ?', deptId, orgId);
  if (!dept) throw notFound('Department not found');
  const students = svc.db.all<{ name: string | null; skills: string; placed: number }>(
    `SELECT a.name, c.skills,
       EXISTS (SELECT 1 FROM applications ap WHERE ap.candidate_account_id = a.id AND ap.status = 'hired') AS placed
     FROM college_students s JOIN accounts a ON a.id = s.account_id LEFT JOIN cards c ON c.account_id = a.id
     WHERE s.org_id = ? AND s.department_id = ? AND a.status = 'active' ORDER BY a.name LIMIT 20`, orgId, deptId,
  );
  return { dept, students };
}

// ---- Campus requests and drives ----------------------------------------------------------------

export function collegesNear(svc: Services, city: string | null) {
  return svc.db.all<Org & { students: number }>(
    `SELECT o.*, (SELECT COUNT(*) FROM college_students s WHERE s.org_id = o.id) AS students FROM organisations o
     WHERE o.kind = 'college' AND o.verification = 'verified' AND (? IS NULL OR LOWER(o.city) = LOWER(?)) ORDER BY o.name LIMIT 10`, city, city,
  );
}

/** A verified employer with a live job asks a college to hire its students. */
export async function requestCampus(svc: Services, employerOrg: { id: string; name: string; verification: string }, collegeId: string) {
  if (employerOrg.verification !== 'verified') throw conflict('not_verified', 'Your business needs to be verified first.');
  const college = svc.db.get<Org>(`SELECT * FROM organisations WHERE id = ? AND kind = 'college' AND verification = 'verified'`, collegeId);
  if (!college) throw notFound('College not found');
  const jobs = svc.db.all<{ title: string }>(`SELECT DISTINCT title FROM jobs WHERE org_id = ? AND status = 'live' ORDER BY live_at DESC LIMIT 3`, employerOrg.id);
  if (!jobs.length) throw conflict('no_live_job', 'Post a job first, then ask a college.');
  if (svc.db.get(`SELECT 1 FROM campus_requests WHERE college_org_id = ? AND employer_org_id = ? AND status = 'pending'`, college.id, employerOrg.id)) {
    throw conflict('already_asked', `You already asked ${college.name}. We tell you when they answer.`);
  }
  const roles = jobs.map((j) => j.title).join(', ').slice(0, 60);
  const id = randomId('cmp_');
  svc.db.run('INSERT INTO campus_requests (id, college_org_id, employer_org_id, roles, created_at) VALUES (?, ?, ?, ?, ?)', id, college.id, employerOrg.id, roles, svc.clock.now());
  const owner = svc.db.get<{ id: string; phone: string }>('SELECT id, phone FROM accounts WHERE id = ?', college.owner_account_id)!;
  await svc.wa.send({
    phone: owner.phone, accountId: owner.id, kind: 'template', template: 'resumix_campus_employer_request',
    params: [employerOrg.name, roles], buttonIds: [`campus:approve:${id}`, `campus:reject:${id}`],
  });
  svc.track('campus_requested', employerOrg.id, { college: college.id });
  return { id, college };
}

type ReqRow = { id: string; status: string; roles: string; employer_org_id: string; employer_name: string; employer_owner: string; employer_phone: string; college_name: string };

/** The college's own request, with the employer's name and owner. */
export function collegeRequest(svc: Services, collegeId: string, reqId: string) {
  const r = svc.db.get<ReqRow>(
    `SELECT r.id, r.status, r.roles, r.employer_org_id, e.name AS employer_name, a.id AS employer_owner, a.phone AS employer_phone, c.name AS college_name
     FROM campus_requests r JOIN organisations e ON e.id = r.employer_org_id JOIN accounts a ON a.id = e.owner_account_id
     JOIN organisations c ON c.id = r.college_org_id WHERE r.id = ? AND r.college_org_id = ?`, reqId, collegeId,
  );
  if (!r) throw notFound('Request not found');
  return r;
}

export function pendingRequests(svc: Services, collegeId: string) {
  return svc.db.all<{ id: string; employer_name: string; roles: string }>(
    `SELECT r.id, e.name AS employer_name, r.roles FROM campus_requests r JOIN organisations e ON e.id = r.employer_org_id
     WHERE r.college_org_id = ? AND r.status = 'pending' ORDER BY r.created_at LIMIT 10`, collegeId,
  );
}

export async function decideRequest(svc: Services, collegeId: string, reqId: string, approve: boolean) {
  const r = collegeRequest(svc, collegeId, reqId);
  if (r.status !== 'pending') throw conflict('decided', `You already ${r.status} this request.`);
  svc.db.run('UPDATE campus_requests SET status = ?, decided_at = ? WHERE id = ?', approve ? 'approved' : 'rejected', svc.clock.now(), r.id);
  await svc.wa.send({
    phone: r.employer_phone, accountId: r.employer_owner, kind: 'reply',
    body: approve ? `${r.college_name} approved your campus request for ${r.roles}. They will pick a drive date and we tell you here.` : `${r.college_name} is not taking your request for ${r.roles} right now.`,
  });
  return r;
}

/** Three drive dates to pick from: one, two and three weeks from today (IST dates). */
export function driveDates(now: number) {
  return [7, 14, 21].map((d) => {
    const key = istDayKey(now + d * DAY);
    const [y, m, day] = key.split('-').map(Number);
    return { key: key.replace(/-/g, ''), title: dateWords(istToMs(y, m, day, 10)) };
  });
}

export const dateWords = (ms: number) => fmtIst(ms).split(',')[0];
function dateMs(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return istToMs(y, m, d, 10);
}

/** The college books a drive date for an approved request; the employer gets the drive alert. */
export async function bookDrive(svc: Services, collegeId: string, reqId: string, ymd: string) {
  const r = collegeRequest(svc, collegeId, reqId);
  if (r.status !== 'approved') throw conflict('not_approved', 'Approve the request first.');
  if (!/^\d{8}$/.test(ymd)) throw badRequest('invalid_date', 'Pick one of the dates');
  const date = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`;
  if (!driveDates(svc.clock.now()).some((d) => d.key === ymd)) throw badRequest('invalid_date', 'Pick one of the dates shown');
  const existing = svc.db.get<{ drive_date: string }>('SELECT drive_date FROM drives WHERE request_id = ?', r.id);
  if (existing) throw conflict('drive_exists', `A drive is already booked for ${dateWords(dateMs(existing.drive_date))}.`);
  const students = svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM college_students WHERE org_id = ?', collegeId)!.n;
  const id = randomId('drv_');
  const now = svc.clock.now();
  svc.db.tx(() => {
    svc.db.run('INSERT INTO drives (id, college_org_id, request_id, drive_date, students, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, collegeId, r.id, date, students, now);
    svc.db.run('INSERT INTO drive_slots (drive_id, employer_org_id, updated_at) VALUES (?, ?, ?)', id, r.employer_org_id, now);
  });
  const words = dateWords(dateMs(date));
  const m = await svc.wa.sendNotice({
    phone: r.employer_phone, accountId: r.employer_owner, kind: 'template', template: 'resumix_campus_drive',
    params: [r.college_name, words, String(students)], buttonIds: [`drive:book:${id}`, `drive:no:${id}`],
  });
  svc.track('drive_booked', collegeId, { drive: id });
  return { id, words, employer: r.employer_name, status: m.status };
}

/** The invited employer books or declines a slot in the drive. */
export async function answerDrive(svc: Services, employerOrgId: string, driveId: string, book: boolean) {
  const d = svc.db.get<{ drive_date: string; slot: string; college_owner: string; college_phone: string; employer_name: string; college_name: string }>(
    `SELECT dr.drive_date, s.status AS slot, a.id AS college_owner, a.phone AS college_phone, e.name AS employer_name, c.name AS college_name
     FROM drives dr JOIN drive_slots s ON s.drive_id = dr.id AND s.employer_org_id = ?
     JOIN organisations c ON c.id = dr.college_org_id JOIN accounts a ON a.id = c.owner_account_id
     JOIN organisations e ON e.id = s.employer_org_id WHERE dr.id = ?`, employerOrgId, driveId,
  );
  if (!d) throw notFound('Drive not found');
  const words = dateWords(dateMs(d.drive_date));
  svc.db.run('UPDATE drive_slots SET status = ?, updated_at = ? WHERE drive_id = ? AND employer_org_id = ?', book ? 'booked' : 'declined', svc.clock.now(), driveId, employerOrgId);
  if (book && d.slot !== 'booked') {
    await svc.wa.send({ phone: d.college_phone, accountId: d.college_owner, kind: 'reply', body: `${d.employer_name} booked a slot in your drive on ${words}.` });
  }
  return { words, college: d.college_name };
}

// ---- Placement report ---------------------------------------------------------------------------

/** Numbers for a college's placement report over the last 7 days, stored so it can be opened later. */
export function placementReport(svc: Services, collegeId: string, id = randomId('rep_')) {
  const c = svc.db.get<Org>('SELECT * FROM organisations WHERE id = ?', collegeId)!;
  const now = svc.clock.now();
  const since = now - 7 * DAY;
  const n = (sql: string, ...p: unknown[]) => Number(svc.db.get<{ n: number }>(sql, ...p)?.n ?? 0);
  const inCollege = `ap.candidate_account_id IN (SELECT account_id FROM college_students WHERE org_id = ?)`;
  const data = {
    students: n('SELECT COUNT(*) AS n FROM college_students WHERE org_id = ?', collegeId),
    joined_7d: n('SELECT COUNT(*) AS n FROM college_students WHERE org_id = ? AND joined_at >= ?', collegeId, since),
    applied_7d: n(`SELECT COUNT(*) AS n FROM applications ap WHERE ${inCollege} AND ap.created_at >= ?`, collegeId, since),
    interviews_7d: n(`SELECT COUNT(*) AS n FROM interviews iv JOIN applications ap ON ap.id = iv.application_id WHERE ${inCollege} AND iv.created_at >= ?`, collegeId, since),
    placed: n(`SELECT COUNT(DISTINCT ap.candidate_account_id) AS n FROM applications ap WHERE ${inCollege} AND ap.status = 'hired'`, collegeId),
    drives_upcoming: n(`SELECT COUNT(*) AS n FROM drives WHERE college_org_id = ? AND status = 'scheduled' AND drive_date >= ?`, collegeId, istDayKey(now)),
    requests_pending: n(`SELECT COUNT(*) AS n FROM campus_requests WHERE college_org_id = ? AND status = 'pending'`, collegeId),
    departments: departments(svc, collegeId).map((d) => ({ name: d.name, students: d.n })),
  };
  const body = [
    `Placement report for ${c.name}, week to ${dateWords(now)}`,
    `Students: ${data.students} (${data.joined_7d} joined this week)`,
    ...data.departments.map((d) => `${d.name}: ${d.students}`),
    `Applications this week: ${data.applied_7d}`,
    `Interviews booked this week: ${data.interviews_7d}`,
    `Students placed so far: ${data.placed}`,
    `Drives coming up: ${data.drives_upcoming}. Employer requests waiting: ${data.requests_pending}`,
  ].join('\n');
  svc.db.run(
    `INSERT OR IGNORE INTO reports (id, org_id, owner_account_id, kind, subject, body, data, created_at) VALUES (?, ?, ?, 'placement', ?, ?, ?, ?)`,
    id, collegeId, c.owner_account_id, c.name, body, JSON.stringify(data), now,
  );
  return { id, body, created: svc.db.get<{ created_at: number }>('SELECT created_at FROM reports WHERE id = ?', id)!.created_at === now };
}

/** A stored report, only for the account that owns it. */
export function openReport(svc: Services, a: Account | null, id: string) {
  const r = a ? svc.db.get<{ body: string }>('SELECT body FROM reports WHERE id = ? AND owner_account_id = ?', id, a.id) : undefined;
  if (!r) throw notFound('Report not found');
  return r.body;
}
