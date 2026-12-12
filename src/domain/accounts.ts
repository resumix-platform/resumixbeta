// Accounts, WhatsApp OTP sign-in, sessions, consent, export and deletion.
import type { Services } from '../services.ts';
import { badRequest, forbidden, unauthorized, HttpError } from '../lib/http.ts';
import { otpCode, randomId, sha256Hex, signToken, verifyToken, slugId, safeEqual } from '../lib/crypto.ts';
import { DAY, MIN, HOUR } from '../lib/time.ts';

export type AccountType = 'candidate' | 'employer';
export type Account = {
  id: string; type: string; phone: string; email: string | null; name: string | null; city: string | null; area: string | null;
  lang: string; status: string; is_admin: number; created_at: number; last_seen_at: number | null;
};

export const SESSION_COOKIE = 'rx_session';
const SESSION_DAYS = 30;
const OTP_TTL = 10 * MIN;
const OTP_MAX_ATTEMPTS = 5;

/** Indian mobile numbers only for launch: 10 digits, or 91 + 10 digits. Returns 91XXXXXXXXXX. */
export function normalizePhone(input: string): string {
  const d = String(input ?? '').replace(/\D/g, '');
  const p = d.length === 10 ? `91${d}` : d.length === 12 ? d : d.length === 11 && d.startsWith('0') ? `91${d.slice(1)}` : '';
  if (!/^91[6-9]\d{9}$/.test(p)) throw badRequest('invalid_phone', 'Enter a 10-digit Indian mobile number');
  return p;
}

export function maskPhone(phone: string) {
  return `+${phone.slice(0, 2)} ${phone.slice(2, 4)}xxx xx${phone.slice(-3)}`;
}

async function otpHash(svc: Services, phone: string, code: string) {
  return sha256Hex(`${svc.cfg.sessionSecret}:${phone}:${code}`);
}

export async function requestOtp(svc: Services, rawPhone: string, ip: string) {
  const phone = normalizePhone(rawPhone);
  svc.limit(`otp:phone:${phone}`, 1, MIN); // one per minute
  svc.limit(`otp:phone-hour:${phone}`, 5, HOUR);
  svc.limit(`otp:ip:${ip}`, 20, HOUR);
  const code = otpCode();
  const now = svc.clock.now();
  svc.db.run(
    'INSERT INTO otps (id, phone, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    randomId('otp_'), phone, await otpHash(svc, phone, code), now + OTP_TTL, now,
  );
  const acct = svc.db.get<Account>('SELECT * FROM accounts WHERE phone = ?', phone);
  await svc.wa.send({ phone, accountId: acct?.id, kind: 'template', template: 'resumix_login_otp', params: [code] });
  svc.track('otp_requested', acct?.id, {});
  return { phone, sent_to: maskPhone(phone), expires_in_s: OTP_TTL / 1000, dev_code: svc.cfg.devShowOtp ? code : undefined };
}

export async function verifyOtp(svc: Services, rawPhone: string, code: string, type: AccountType, name?: string) {
  const phone = normalizePhone(rawPhone);
  if (!/^\d{6}$/.test(String(code))) throw badRequest('invalid_code', 'Enter the 6-digit code');
  const now = svc.clock.now();
  const otp = svc.db.get<{ id: string; code_hash: string; attempts: number; expires_at: number }>(
    'SELECT * FROM otps WHERE phone = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1', phone,
  );
  if (!otp || otp.expires_at < now) throw badRequest('code_expired', 'This code has expired. Ask for a new one.');
  if (otp.attempts >= OTP_MAX_ATTEMPTS) throw new HttpError(429, 'too_many_attempts', 'Too many wrong codes. Ask for a new one.');
  const ok = safeEqual(otp.code_hash, await otpHash(svc, phone, String(code)));
  if (!ok) {
    svc.db.run('UPDATE otps SET attempts = attempts + 1 WHERE id = ?', otp.id);
    throw badRequest('wrong_code', 'That code is not right. Check WhatsApp and try again.');
  }
  svc.db.run('UPDATE otps SET used_at = ? WHERE id = ?', now, otp.id);
  const account = findOrCreateAccount(svc, phone, type, name);
  if (account.status !== 'active') throw forbidden('This account is not active. Write to support.');
  const sid = randomId('ses_');
  const expires = now + SESSION_DAYS * DAY;
  svc.db.run('INSERT INTO sessions (id, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)', sid, account.id, now, expires);
  svc.db.run('UPDATE accounts SET last_seen_at = ? WHERE id = ?', now, account.id);
  const token = await signToken(svc.cfg.sessionSecret, { sid, exp: Math.floor(expires / 1000) });
  svc.track('signed_in', account.id, { type: account.type });
  return { token, account: publicAccount(svc, account), expires_at: expires };
}

/** Creates the account (and its card or organisation) the first time a phone signs in. */
export function findOrCreateAccount(svc: Services, phone: string, type: AccountType, name?: string): Account {
  const now = svc.clock.now();
  return svc.db.tx(() => {
    let acct = svc.db.get<Account>('SELECT * FROM accounts WHERE phone = ?', phone);
    const isAdmin = svc.cfg.adminPhones.some((p) => p.replace(/\D/g, '').endsWith(phone.slice(2))) ? 1 : 0;
    if (!acct) {
      const id = randomId('acc_');
      svc.db.run(
        'INSERT INTO accounts (id, type, phone, name, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, type, phone, name ?? null, isAdmin, now,
      );
      if (type === 'candidate') {
        svc.db.run('INSERT INTO cards (id, account_id, created_at, updated_at) VALUES (?, ?, ?, ?)', slugId(10), id, now, now);
      }
      svc.track('account_created', id, { type });
      acct = svc.db.get<Account>('SELECT * FROM accounts WHERE id = ?', id)!;
    } else if (isAdmin && !acct.is_admin) {
      svc.db.run('UPDATE accounts SET is_admin = 1 WHERE id = ?', acct.id);
      acct.is_admin = 1;
    }
    return acct;
  });
}

export function publicAccount(svc: Services, a: Account) {
  const card = a.type === 'candidate' ? svc.db.get<{ id: string }>('SELECT id FROM cards WHERE account_id = ?', a.id) : undefined;
  const org = a.type === 'employer' ? svc.db.get<{ id: string; name: string; verification: string }>('SELECT id, name, verification FROM organisations WHERE owner_account_id = ?', a.id) : undefined;
  return {
    id: a.id, type: a.type, phone: a.phone, name: a.name, city: a.city, area: a.area, lang: a.lang,
    is_admin: !!a.is_admin, card_id: card?.id ?? null, org: org ?? null,
  };
}

/** The token from an Authorization: Bearer header; any other scheme (such as the beta password's Basic) is ignored. */
function bearerToken(req: Request): string | undefined {
  const m = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i);
  return m?.[1];
}

/** Reads the session from the cookie or an Authorization: Bearer header. */
export async function accountFromRequest(svc: Services, req: Request): Promise<Account | null> {
  const bearer = bearerToken(req);
  const cookie = req.headers.get('cookie')?.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  const token = bearer || cookie;
  if (!token) return null;
  const payload = await verifyToken<{ sid: string }>(svc.cfg.sessionSecret, decodeURIComponent(token));
  if (!payload?.sid) return null;
  const row = svc.db.get<Account & { revoked_at: number | null; s_expires: number }>(
    `SELECT a.*, s.revoked_at, s.expires_at AS s_expires FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?`,
    payload.sid,
  );
  if (!row || row.revoked_at || row.s_expires < svc.clock.now() || row.status !== 'active') return null;
  return row;
}

export function sessionCookie(svc: Services, token: string, maxAgeS: number) {
  const secure = svc.cfg.baseUrl.startsWith('https') ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure}`;
}

export async function signOut(svc: Services, req: Request) {
  const bearer = bearerToken(req);
  const cookie = req.headers.get('cookie')?.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  const payload = await verifyToken<{ sid: string }>(svc.cfg.sessionSecret, decodeURIComponent(bearer || cookie || ''));
  if (payload?.sid) svc.db.run('UPDATE sessions SET revoked_at = ? WHERE id = ?', svc.clock.now(), payload.sid);
}

export function requireAccount(a: Account | null): Account {
  if (!a) throw unauthorized();
  return a;
}

// ---- Consent ----------------------------------------------------------------------------------
export type Purpose = 'show_card' | 'marketing' | 'calls';
export function setConsent(svc: Services, accountId: string, purpose: Purpose, given: boolean) {
  const now = svc.clock.now();
  const current = svc.db.get<{ id: string }>('SELECT id FROM consents WHERE account_id = ? AND purpose = ? AND withdrawn_at IS NULL', accountId, purpose);
  if (given && !current) svc.db.run('INSERT INTO consents (id, account_id, purpose, given_at) VALUES (?, ?, ?, ?)', randomId('con_'), accountId, purpose, now);
  if (!given && current) svc.db.run('UPDATE consents SET withdrawn_at = ? WHERE id = ?', now, current.id);
  svc.track(given ? 'consent_given' : 'consent_withdrawn', accountId, { purpose });
}
export function consents(svc: Services, accountId: string): Record<Purpose, boolean> {
  const rows = svc.db.all<{ purpose: Purpose }>('SELECT purpose FROM consents WHERE account_id = ? AND withdrawn_at IS NULL', accountId);
  const set = new Set(rows.map((r) => r.purpose));
  return { show_card: set.has('show_card'), marketing: set.has('marketing'), calls: set.has('calls') };
}

// ---- Data rights (DPDP Act) -------------------------------------------------------------------
export function exportData(svc: Services, a: Account) {
  const q = (sql: string, ...p: unknown[]) => svc.db.all(sql, ...p);
  return {
    exported_at: new Date(svc.clock.now()).toISOString(),
    account: publicAccount(svc, a),
    card: svc.db.get('SELECT * FROM cards WHERE account_id = ?', a.id) ?? null,
    applications: q('SELECT * FROM applications WHERE candidate_account_id = ?', a.id),
    interviews: q('SELECT * FROM interviews WHERE candidate_account_id = ?', a.id),
    ai_interviews: q('SELECT * FROM ai_interviews WHERE account_id = ?', a.id),
    saved_jobs: q('SELECT job_id, created_at FROM saved_jobs WHERE account_id = ?', a.id),
    offers: q('SELECT job_id, start_date, status, created_at FROM offers WHERE candidate_account_id = ?', a.id),
    colleges: q('SELECT o.name AS college, d.name AS department, s.joined_at FROM college_students s JOIN organisations o ON o.id = s.org_id LEFT JOIN departments d ON d.id = s.department_id WHERE s.account_id = ?', a.id),
    organisations: q('SELECT * FROM organisations WHERE owner_account_id = ?', a.id),
    consents: q('SELECT purpose, given_at, withdrawn_at FROM consents WHERE account_id = ?', a.id),
    messages: q('SELECT direction, kind, template, body, status, created_at FROM messages WHERE account_id = ? ORDER BY created_at', a.id),
  };
}

/** Deletes personal data now and keeps only what the law needs (payments, ledger) without contact details. */
export function deleteAccount(svc: Services, a: Account) {
  const now = svc.clock.now();
  svc.db.tx(() => {
    svc.db.run(`UPDATE cards SET fields = '{}', skills = '[]', resume_text = NULL, visibility = 'hidden', city = NULL, area = NULL, expected_salary = NULL, updated_at = ? WHERE account_id = ?`, now, a.id);
    svc.db.run(`UPDATE applications SET status = 'withdrawn', updated_at = ? WHERE candidate_account_id = ? AND status NOT IN ('hired','not_selected')`, now, a.id);
    svc.db.run(`UPDATE ai_interviews SET answers = '[]', summary = NULL WHERE account_id = ?`, a.id);
    svc.db.run(`DELETE FROM saved_jobs WHERE account_id = ?`, a.id);
    svc.db.run(`DELETE FROM job_matches WHERE account_id = ?`, a.id);
    svc.db.run(`DELETE FROM ratings WHERE candidate_account_id = ?`, a.id);
    svc.db.run(`DELETE FROM college_students WHERE account_id = ?`, a.id);
    svc.db.run(`UPDATE messages SET body = NULL, payload = NULL WHERE account_id = ?`, a.id);
    svc.db.run(`UPDATE consents SET withdrawn_at = ? WHERE account_id = ? AND withdrawn_at IS NULL`, now, a.id);
    svc.db.run(`UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL`, now, a.id);
    svc.db.run(`UPDATE jobs SET status = 'closed' WHERE org_id IN (SELECT id FROM organisations WHERE owner_account_id = ?) AND status IN ('live','review','paused','draft')`, a.id);
    svc.db.run(`UPDATE accounts SET status = 'deleted', phone = NULL, email = NULL, name = NULL, city = NULL, area = NULL WHERE id = ?`, a.id);
  });
  svc.track('account_deleted', a.id, {});
}
