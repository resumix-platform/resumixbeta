// Candidate cards and employer organisations.
import type { Services } from '../services.ts';
import type { Account } from './accounts.ts';
import { consents, setConsent } from './accounts.ts';
import { badRequest, forbidden, notFound } from '../lib/http.ts';
import { randomId } from '../lib/crypto.ts';
import { parseJson } from '../db/db.ts';
import { extractResumeText, MAX_RESUME_BYTES } from '../integrations/resume.ts';

export type CardRow = {
  id: string; account_id: string; kind: string; fields: string; skills: string; years_exp: number | null; city: string | null; area: string | null;
  expected_salary: number | null; resume_text: string | null; response_badge: string; verification: string; visibility: string;
  show_ai_score: number; created_at: number; updated_at: number;
};
export type CardFields = { name?: string; headline?: string; languages?: string[]; education?: string; about?: string; last_role?: string; notice?: string };

export function cardFor(svc: Services, accountId: string): CardRow {
  const c = svc.db.get<CardRow>('SELECT * FROM cards WHERE account_id = ?', accountId);
  if (!c) throw notFound('No candidate card on this account');
  return c;
}

const clean = (s: unknown, max = 200) => (typeof s === 'string' ? s.trim().slice(0, max) : undefined);

export function updateCard(svc: Services, a: Account, body: any) {
  const card = cardFor(svc, a.id);
  const fields: CardFields = { ...parseJson<CardFields>(card.fields, {}) };
  for (const k of ['name', 'headline', 'education', 'about', 'last_role', 'notice'] as const) {
    if (body[k] !== undefined) fields[k] = clean(body[k], k === 'about' ? 600 : 120);
  }
  if (Array.isArray(body.languages)) fields.languages = body.languages.map((l: unknown) => clean(l, 30)).filter(Boolean) as string[];
  const skills = Array.isArray(body.skills)
    ? [...new Set(body.skills.map((s: unknown) => clean(s, 40)?.toLowerCase()).filter(Boolean))].slice(0, 25)
    : parseJson<string[]>(card.skills, []);
  const years = body.years_exp !== undefined ? Math.max(0, Math.min(50, Number(body.years_exp) || 0)) : card.years_exp;
  const salary = body.expected_salary !== undefined ? (body.expected_salary === null ? null : Math.max(0, Math.round(Number(body.expected_salary) || 0))) : card.expected_salary;
  const visibility = body.visibility === 'hidden' || body.visibility === 'public' ? body.visibility : card.visibility;
  svc.db.run(
    `UPDATE cards SET fields = ?, skills = ?, years_exp = ?, city = ?, area = ?, expected_salary = ?, visibility = ?, updated_at = ? WHERE id = ?`,
    JSON.stringify(fields), JSON.stringify(skills), years, clean(body.city, 60) ?? card.city, clean(body.area, 60) ?? card.area, salary, visibility, svc.clock.now(), card.id,
  );
  if (fields.name || body.city) svc.db.run('UPDATE accounts SET name = COALESCE(?, name), city = COALESCE(?, city) WHERE id = ?', fields.name ?? null, clean(body.city, 60) ?? null, a.id);
  if (typeof body.show_card === 'boolean') setConsent(svc, a.id, 'show_card', body.show_card);
  if (typeof body.job_alerts === 'boolean') setConsent(svc, a.id, 'marketing', body.job_alerts);
  svc.track('card_updated', a.id, {});
  return ownCardView(svc, a);
}

/** Reads a resume file, fills empty card fields from it and keeps the text for screening. */
export async function attachResume(svc: Services, a: Account, bytes: Uint8Array, nameOrMime: string) {
  if (bytes.byteLength > MAX_RESUME_BYTES) throw badRequest('file_too_large', 'Resume must be under 5 MB');
  const text = extractResumeText(bytes, nameOrMime);
  if (text.length < 40) throw badRequest('no_text', 'We could not read text from this file. Try a PDF or Word file, or type your details.');
  const parsed = await svc.ai.parseResume(text);
  const card = cardFor(svc, a.id);
  const fields = parseJson<CardFields>(card.fields, {});
  if (!fields.name && parsed.name) fields.name = parsed.name;
  if (!fields.headline && parsed.headline) fields.headline = parsed.headline;
  const skills = [...new Set([...parseJson<string[]>(card.skills, []), ...parsed.skills.map((s) => s.toLowerCase())])].slice(0, 25);
  svc.db.run(
    `UPDATE cards SET resume_text = ?, fields = ?, skills = ?, years_exp = COALESCE(years_exp, ?), city = COALESCE(city, ?), updated_at = ? WHERE id = ?`,
    text, JSON.stringify(fields), JSON.stringify(skills), parsed.years_exp, parsed.city ?? null, svc.clock.now(), card.id,
  );
  svc.track('resume_uploaded', a.id, { chars: text.length });
  return { parsed: { ...parsed, email: undefined }, card: ownCardView(svc, a) };
}

/** What the candidate sees about their own card. */
export function ownCardView(svc: Services, a: Account) {
  const c = cardFor(svc, a.id);
  return {
    ...baseCard(c),
    resume_uploaded: !!c.resume_text,
    visibility: c.visibility,
    consents: consents(svc, a.id),
    public_url: `${svc.cfg.baseUrl}/c/${c.id}`,
    phone: a.phone,
  };
}

export function firstNameInitial(name?: string) {
  if (!name) return 'Candidate';
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
}

function baseCard(c: CardRow) {
  const f = parseJson<CardFields>(c.fields, {});
  return {
    id: c.id,
    name: f.name ?? null,
    headline: f.headline ?? null,
    last_role: f.last_role ?? null,
    education: f.education ?? null,
    about: f.about ?? null,
    languages: f.languages ?? [],
    notice: f.notice ?? null,
    skills: parseJson<string[]>(c.skills, []),
    years_exp: c.years_exp,
    city: c.city,
    area: c.area,
    expected_salary: c.expected_salary,
    response_badge: c.response_badge,
    verification: c.verification,
    updated_at: c.updated_at,
  };
}

/**
 * The public card at /c/:id. Never shows the phone, the full surname, salary expectation,
 * resume text or any AI score (decided 11 Dec: AI score is for employers only).
 */
export function publicCardView(svc: Services, cardId: string) {
  const c = svc.db.get<CardRow & { status: string }>('SELECT c.*, a.status FROM cards c JOIN accounts a ON a.id = c.account_id WHERE c.id = ?', cardId);
  if (!c || c.visibility !== 'public' || c.status !== 'active') throw notFound('This card is not available');
  const b = baseCard(c);
  return {
    id: b.id, name: firstNameInitial(b.name ?? undefined), headline: b.headline, last_role: b.last_role, languages: b.languages,
    skills: b.skills, years_exp: b.years_exp, city: b.city, area: b.area, response_badge: b.response_badge, verification: b.verification,
  };
}

/** Employer view: contact details only once unlocked; AI score only inside their own applications. */
export function employerCardView(svc: Services, orgId: string, cardId: string) {
  const c = svc.db.get<CardRow & { phone: string; status: string }>('SELECT c.*, a.phone, a.status FROM cards c JOIN accounts a ON a.id = c.account_id WHERE c.id = ?', cardId);
  if (!c || c.status !== 'active') throw notFound('This card is not available');
  const appliedToUs = svc.db.get('SELECT 1 FROM applications ap JOIN jobs j ON j.id = ap.job_id WHERE ap.card_id = ? AND j.org_id = ?', cardId, orgId);
  if (c.visibility !== 'public' && !appliedToUs) throw notFound('This card is not available');
  const unlocked = !!svc.db.get('SELECT 1 FROM unlocks WHERE org_id = ? AND card_id = ?', orgId, cardId);
  const b = baseCard(c);
  return {
    ...b,
    name: unlocked ? b.name : firstNameInitial(b.name ?? undefined),
    unlocked,
    phone: unlocked ? `+${c.phone}` : null,
    resume_text: unlocked ? c.resume_text : null,
  };
}

// ---- Organisations ----------------------------------------------------------------------------
export type OrgRow = {
  id: string; owner_account_id: string; name: string; city: string | null; area: string | null; industry: string | null; size: string | null;
  gstin: string | null; registration_note: string | null; verification: string; verify_note: string | null; verified_at: number | null; created_at: number;
};

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** The client workspace an agency is working in now, checked to be one of its own. */
export function activeWorkspace(svc: Services, a: Account): OrgRow | undefined {
  return svc.db.get<OrgRow>(
    `SELECT o.* FROM active_workspace w JOIN organisations o ON o.id = w.org_id
     JOIN organisations ag ON ag.id = o.parent_org_id AND ag.owner_account_id = ? AND ag.kind = 'agency'
     WHERE w.account_id = ? AND o.kind = 'client'`, a.id, a.id,
  );
}

/** The business an employer hires for. For an agency, the client workspace it is working in. */
export function orgFor(svc: Services, a: Account): OrgRow {
  if (a.type === 'agency') {
    const ws = activeWorkspace(svc, a);
    if (!ws) throw badRequest('no_workspace', 'Pick a client first: send CLIENTS.');
    return ws;
  }
  if (a.type !== 'employer') throw forbidden('Only employer accounts can do this');
  const o = svc.db.get<OrgRow>(`SELECT * FROM organisations WHERE owner_account_id = ? AND kind = 'employer'`, a.id);
  if (!o) throw badRequest('no_business', 'Add your business details first');
  return o;
}

export function upsertOrg(svc: Services, a: Account, body: any): OrgRow {
  if (a.type !== 'employer') throw forbidden('Only employer accounts can add a business');
  const name = clean(body.name, 120);
  const gstin = clean(body.gstin, 15)?.toUpperCase() || null;
  if (gstin && !GSTIN_RE.test(gstin)) throw badRequest('invalid_gstin', 'That GSTIN does not look right. It has 15 characters, like 33ABCDE1234F1Z5.');
  const note = clean(body.registration_note, 300) || null;
  const existing = svc.db.get<OrgRow>('SELECT * FROM organisations WHERE owner_account_id = ?', a.id);
  const now = svc.clock.now();
  if (!existing) {
    if (!name) throw badRequest('invalid_input', 'Business name is required');
    const id = randomId('org_');
    svc.db.run(
      `INSERT INTO organisations (id, owner_account_id, name, city, area, industry, size, gstin, registration_note, verification, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, a.id, name, clean(body.city, 60) ?? null, clean(body.area, 60) ?? null, clean(body.industry, 60) ?? null, clean(body.size, 20) ?? null,
      gstin, note, gstin || note ? 'pending' : 'unverified', now,
    );
    svc.track('org_created', a.id, { has_gstin: !!gstin });
    if (gstin || note) svc.enqueue('verifier', `verify:${id}:${now}`, { org_id: id });
    return svc.db.get<OrgRow>('SELECT * FROM organisations WHERE id = ?', id)!;
  }
  const docsChanged = (gstin && gstin !== existing.gstin) || (note && note !== existing.registration_note);
  const verification = docsChanged && existing.verification !== 'verified' ? 'pending' : existing.verification;
  svc.db.run(
    `UPDATE organisations SET name = ?, city = ?, area = ?, industry = ?, size = ?, gstin = ?, registration_note = ?, verification = ? WHERE id = ?`,
    name ?? existing.name, clean(body.city, 60) ?? existing.city, clean(body.area, 60) ?? existing.area, clean(body.industry, 60) ?? existing.industry,
    clean(body.size, 20) ?? existing.size, gstin ?? existing.gstin, note ?? existing.registration_note, verification, existing.id,
  );
  if (docsChanged && verification === 'pending') svc.enqueue('verifier', `verify:${existing.id}:${now}`, { org_id: existing.id });
  return svc.db.get<OrgRow>('SELECT * FROM organisations WHERE id = ?', existing.id)!;
}

export function isValidGstin(g: string) {
  return GSTIN_RE.test(g);
}
