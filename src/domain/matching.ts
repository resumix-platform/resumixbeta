// Matching v1: a simple, explainable score from 0 to 100 between a job and a candidate card.
// Skills overlap 50, same city 15 (plus 5 for the same area), salary fit 15, experience 15.
// Employers see "Match N%"; job seekers never see a score. Unknown salary or experience counts as a fit.
import type { Services } from '../services.ts';
import { parseJson } from '../db/db.ts';

export type MatchJob = { skills: string; city: string; area?: string | null; salary_min: number; salary_max: number; min_years?: number | null };
export type MatchCard = { skills: string; city?: string | null; area?: string | null; expected_salary?: number | null; years_exp?: number | null };

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

export function matchParts(job: MatchJob, card: MatchCard) {
  const want = [...new Set(parseJson<string[]>(job.skills, []).map(norm).filter(Boolean))];
  const have = new Set(parseJson<string[]>(card.skills, []).map(norm));
  const overlap = want.filter((s) => have.has(s));
  const skills = want.length ? (50 * overlap.length) / want.length : 25;
  const sameCity = !!norm(card.city) && norm(card.city) === norm(job.city);
  const city = sameCity ? 15 + (norm(job.area) && norm(job.area) === norm(card.area) ? 5 : 0) : 0;
  const salary = card.expected_salary == null || card.expected_salary <= job.salary_max ? 15 : 0;
  const min = Number(job.min_years ?? 0);
  const years = card.years_exp == null || min <= 0 ? 15 : Math.min(15, (15 * card.years_exp) / min);
  const reasons = [
    overlap.length ? `Has ${overlap.slice(0, 3).join(', ')}` : 'No listed skills match',
    sameCity ? 'Same city' : 'Different city',
    salary ? 'Salary fits' : 'Expects more pay',
  ];
  return { score: Math.round(Math.min(100, skills + city + salary + years)), reasons };
}

export const matchScore = (job: MatchJob, card: MatchCard) => matchParts(job, card).score;

/** Score every public card in the job's city and store the result. Returns rows with score >= min. */
export function scoreJob(svc: Services, jobId: string) {
  const job = svc.db.get<MatchJob & { id: string }>('SELECT * FROM jobs WHERE id = ?', jobId);
  if (!job) return [];
  const cards = svc.db.all<MatchCard & { id: string; account_id: string }>(
    `SELECT c.* FROM cards c JOIN accounts a ON a.id = c.account_id
     WHERE a.status = 'active' AND a.type = 'candidate' AND c.visibility = 'public' AND LOWER(c.city) = LOWER(?)`, job.city,
  );
  const now = svc.clock.now();
  return cards.map((c) => {
    const { score, reasons } = matchParts(job, c);
    svc.db.run(
      `INSERT INTO job_matches (job_id, card_id, account_id, score, reasons, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (job_id, card_id) DO UPDATE SET score = excluded.score, reasons = excluded.reasons`,
      job.id, c.id, c.account_id, score, JSON.stringify(reasons), now,
    );
    return { account_id: c.account_id, card_id: c.id, score };
  });
}

/** Mark a job as not interesting for this person, so no alert or list shows it again. */
export function dismissJob(svc: Services, accountId: string, jobId: string) {
  const card = svc.db.get<{ id: string }>('SELECT id FROM cards WHERE account_id = ?', accountId);
  if (!card) return;
  const job = svc.db.get<MatchJob>('SELECT * FROM jobs WHERE id = ?', jobId);
  const c = svc.db.get<MatchCard>('SELECT * FROM cards WHERE id = ?', card.id)!;
  const score = job ? matchScore(job, c) : 0;
  const now = svc.clock.now();
  svc.db.run(
    `INSERT INTO job_matches (job_id, card_id, account_id, score, created_at, dismissed_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (job_id, card_id) DO UPDATE SET dismissed_at = excluded.dismissed_at`,
    jobId, card.id, accountId, score, now, now,
  );
}

/** Job alerts allow one per person per day. */
export function alertedToday(svc: Services, accountId: string) {
  return !!svc.db.get('SELECT 1 FROM job_matches WHERE account_id = ? AND alerted_at > ?', accountId, svc.clock.now() - 24 * 3600_000);
}
