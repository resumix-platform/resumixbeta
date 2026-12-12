// Agencies: client workspaces (organisations of kind 'client' under the agency, so each client's
// jobs and candidates stay apart), bulk AI screening paid from the agency's own wallet, client
// reports, and partner payouts that wait for the founder. Money for payouts moves from the
// founder's bank; Resumix only records the amount and tells the partner once it is approved.
import type { Services } from '../services.ts';
import type { Account } from './accounts.ts';
import { ownOrg, type Org } from './campus.ts';
import { AGENCY_PLANS, BULK_SCREEN_PER_RESUME, PARTNER_SHARE_PCT, rupees } from './pricing.ts';
import { requestApproval } from '../agents/runtime.ts';
import { badRequest, conflict, notFound } from '../lib/http.ts';
import { randomId } from '../lib/crypto.ts';
import { DAY, istToMs } from '../lib/time.ts';
import { parseJson } from '../db/db.ts';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const periodWords = (p: string) => `${MONTHS[Number(p.slice(5, 7)) - 1]} ${p.slice(0, 4)}`;

// ---- Workspaces --------------------------------------------------------------------------------

export function addWorkspace(svc: Services, agencyId: string, b: { name: string; city: string }) {
  const ag = svc.db.get<Org>(`SELECT * FROM organisations WHERE id = ? AND kind = 'agency'`, agencyId);
  if (!ag) throw notFound('Agency not found');
  const plan = AGENCY_PLANS[ag.plan ?? 'starter'];
  const n = svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM organisations WHERE parent_org_id = ? AND kind = 'client'`, ag.id)!.n;
  if (n >= plan.workspaces) throw conflict('plan_limit', plan.workspaces ? `The ${plan.name} plan allows ${plan.workspaces} client workspaces.` : `The ${plan.name} plan has no client workspaces.`);
  const id = randomId('org_');
  const now = svc.clock.now();
  svc.db.run(
    `INSERT INTO organisations (id, owner_account_id, name, city, kind, parent_org_id, verification, verified_at, registration_note, created_at)
     VALUES (?, ?, ?, ?, 'client', ?, 'verified', ?, ?, ?)`,
    id, ag.owner_account_id, b.name.slice(0, 80), b.city.slice(0, 60), ag.id, now, `client of ${ag.name}`, now,
  );
  return svc.db.get<Org>('SELECT * FROM organisations WHERE id = ?', id)!;
}

export function workspaces(svc: Services, agencyId: string) {
  return svc.db.all<{ id: string; name: string; live: number; applicants: number }>(
    `SELECT o.id, o.name,
       (SELECT COUNT(*) FROM jobs j WHERE j.org_id = o.id AND j.status = 'live') AS live,
       (SELECT COUNT(*) FROM applications ap JOIN jobs j ON j.id = ap.job_id WHERE j.org_id = o.id) AS applicants
     FROM organisations o WHERE o.parent_org_id = ? AND o.kind = 'client' ORDER BY o.name LIMIT 10`, agencyId,
  );
}

/** One of the agency's own client workspaces. A forged id from another agency finds nothing. */
export function workspace(svc: Services, a: Account | null, wsId: string) {
  const ag = ownOrg(svc, a, 'agency');
  const ws = svc.db.get<Org>(`SELECT * FROM organisations WHERE id = ? AND parent_org_id = ? AND kind = 'client'`, wsId, ag.id);
  if (!ws) throw notFound('Client workspace not found');
  return { ag, ws };
}

export function useWorkspace(svc: Services, a: Account, wsId: string) {
  const { ws } = workspace(svc, a, wsId);
  svc.db.run(
    `INSERT INTO active_workspace (account_id, org_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET org_id = excluded.org_id, updated_at = excluded.updated_at`,
    a.id, ws.id, svc.clock.now(),
  );
  const s = workspaces(svc, ws.parent_org_id!).find((w) => w.id === ws.id)!;
  return { ws, live: s.live, applicants: s.applicants };
}

/** A tap on a job, application, interview or offer of one of the agency's clients moves the agency into that client. */
export function focusFromIds(svc: Services, a: Account, ids: string[]) {
  for (const id of ids) {
    if (!id) continue;
    const row = svc.db.get<{ org_id: string }>(
      `SELECT org_id FROM jobs WHERE id = ?1
       UNION ALL SELECT j.org_id FROM applications ap JOIN jobs j ON j.id = ap.job_id WHERE ap.id = ?1
       UNION ALL SELECT j.org_id FROM interviews iv JOIN jobs j ON j.id = iv.job_id WHERE iv.id = ?1
       UNION ALL SELECT org_id FROM offers WHERE id = ?1 LIMIT 1`, id,
    );
    if (!row) continue;
    const mine = svc.db.get(
      `SELECT 1 FROM organisations o JOIN organisations ag ON ag.id = o.parent_org_id WHERE o.id = ? AND o.kind = 'client' AND ag.owner_account_id = ? AND ag.kind = 'agency'`, row.org_id, a.id,
    );
    if (mine) {
      svc.db.run(
        `INSERT INTO active_workspace (account_id, org_id, updated_at) VALUES (?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET org_id = excluded.org_id, updated_at = excluded.updated_at`,
        a.id, row.org_id, svc.clock.now(),
      );
    }
    return;
  }
}

// ---- Bulk screening ----------------------------------------------------------------------------

const unscreened = (svc: Services, wsId: string) =>
  svc.db.all<{ id: string }>(
    `SELECT ap.id FROM applications ap JOIN jobs j ON j.id = ap.job_id
     WHERE j.org_id = ? AND ap.screen_status IN ('skipped','failed') AND ap.status NOT IN ('withdrawn','not_selected') ORDER BY ap.created_at LIMIT 500`, wsId,
  );

export function bulkQuote(svc: Services, a: Account, wsId: string) {
  const { ag, ws } = workspace(svc, a, wsId);
  const apps = unscreened(svc, ws.id);
  return { ag, ws, count: apps.length, quote: svc.wallet.quote(ag.id, 'bulk_screen', Math.max(1, apps.length), BULK_SCREEN_PER_RESUME) };
}

/** Reserve 5 credits a resume from the agency wallet and queue the screens as one batch. */
export function bulkScreen(svc: Services, a: Account, wsId: string) {
  const { ag, ws } = workspace(svc, a, wsId);
  const apps = unscreened(svc, ws.id);
  if (!apps.length) return { ws, count: 0, credits: 0 };
  const q = svc.wallet.quote(ag.id, 'bulk_screen', apps.length, BULK_SCREEN_PER_RESUME);
  if (!q.enough) throw conflict('insufficient_credits', `This needs ${q.credits} credits and you have ${q.balance_before}. Top up first.`);
  const id = randomId('bat_');
  const now = svc.clock.now();
  svc.db.tx(() => {
    svc.db.run('INSERT INTO screen_batches (id, agency_org_id, workspace_org_id, total, credits, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, ag.id, ws.id, apps.length, q.credits, now);
    for (const ap of apps) {
      svc.wallet.reserve(ag.id, 'bulk_screen', { idemKey: `screen:${ap.id}:paid`, actor: a.id, ref: ap.id, creditsPerUnit: BULK_SCREEN_PER_RESUME });
      svc.db.run(`UPDATE applications SET screen_status = 'pending', updated_at = ? WHERE id = ?`, now, ap.id);
      svc.db.run('INSERT INTO screen_batch_items (batch_id, application_id) VALUES (?, ?)', id, ap.id);
      svc.enqueue('screener', `screen:${ap.id}:paid`, { application_id: ap.id });
    }
  });
  svc.track('bulk_screen', ag.id, { workspace: ws.id, count: apps.length });
  return { ws, count: apps.length, credits: q.credits };
}

/** Called after each screen: when no resume in the batch is still pending, write and send the report. */
export async function finishBatchIfDone(svc: Services, batchId: string) {
  const b = svc.db.get<{ id: string; status: string; agency_org_id: string; workspace_org_id: string; total: number }>('SELECT * FROM screen_batches WHERE id = ?', batchId);
  if (!b || b.status !== 'running') return 'not running';
  const items = svc.db.all<{ status: string; score: number | null; name: string | null; title: string }>(
    `SELECT ap.screen_status AS status, ap.screen_score AS score, a.name, j.title FROM screen_batch_items i
     JOIN applications ap ON ap.id = i.application_id JOIN accounts a ON a.id = ap.candidate_account_id JOIN jobs j ON j.id = ap.job_id
     WHERE i.batch_id = ? ORDER BY ap.screen_score DESC`, b.id,
  );
  if (items.some((i) => i.status === 'pending')) return 'still screening';
  const done = items.filter((i) => i.status === 'done');
  const ws = svc.db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', b.workspace_org_id)!;
  const owner = svc.db.get<{ id: string; phone: string }>('SELECT a.id, a.phone FROM organisations o JOIN accounts a ON a.id = o.owner_account_id WHERE o.id = ?', b.agency_org_id)!;
  const top = done.filter((i) => (i.score ?? 0) >= 70);
  const body = [
    `${done.length} resumes screened for ${ws.name}${items.length > done.length ? ` (${items.length - done.length} could not be screened and were not charged)` : ''}.`,
    `${top.length} scored 70 or more.`,
    ...done.slice(0, 5).map((i, n) => `${n + 1}. ${i.name ?? 'Candidate'}, ${i.title}: ${i.score}`),
  ].join('\n');
  const repId = `rep_${b.id}`;
  svc.db.tx(() => {
    svc.db.run(`UPDATE screen_batches SET status = 'done', done_at = ? WHERE id = ?`, svc.clock.now(), b.id);
    svc.db.run(
      `INSERT OR IGNORE INTO reports (id, org_id, owner_account_id, kind, subject, body, data, created_at) VALUES (?, ?, ?, 'bulk_screen', ?, ?, ?, ?)`,
      repId, b.workspace_org_id, owner.id, ws.name, body, JSON.stringify({ total: items.length, done: done.length, top: top.length }), svc.clock.now(),
    );
  });
  const m = await svc.wa.send({ phone: owner.phone, accountId: owner.id, kind: 'template', template: 'resumix_report_ready', params: ['bulk screening', ws.name], buttonIds: [`rep:open:${repId}`] });
  return `batch done (${m.status})`;
}

// ---- Client report -----------------------------------------------------------------------------

export function clientReport(svc: Services, a: Account, wsId: string) {
  const { ws } = workspace(svc, a, wsId);
  const now = svc.clock.now();
  const since = now - 30 * DAY;
  const n = (sql: string) => Number(svc.db.get<{ n: number }>(sql, ws.id, since)?.n ?? 0);
  const apps = `FROM applications ap JOIN jobs j ON j.id = ap.job_id WHERE j.org_id = ? AND ap.created_at >= ?`;
  const data = {
    live_jobs: Number(svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE org_id = ? AND status = 'live'`, ws.id)!.n),
    applicants: n(`SELECT COUNT(*) AS n ${apps}`),
    screened: n(`SELECT COUNT(*) AS n ${apps} AND ap.screen_status = 'done'`),
    avg_score: n(`SELECT COALESCE(ROUND(AVG(ap.screen_score)), 0) AS n ${apps} AND ap.screen_status = 'done'`),
    shortlisted: n(`SELECT COUNT(*) AS n ${apps} AND ap.status IN ('shortlisted','invited','booked','interviewed','hired')`),
    interviews: n(`SELECT COUNT(*) AS n FROM interviews iv JOIN jobs j ON j.id = iv.job_id WHERE j.org_id = ? AND iv.created_at >= ?`),
    hired: n(`SELECT COUNT(*) AS n ${apps} AND ap.status = 'hired'`),
  };
  const jobs = svc.db.all<{ title: string; n: number }>(
    `SELECT j.title, COUNT(ap.id) AS n FROM jobs j LEFT JOIN applications ap ON ap.job_id = j.id WHERE j.org_id = ? AND j.status = 'live' GROUP BY j.id ORDER BY n DESC LIMIT 5`, ws.id,
  );
  const body = [
    `Client report for ${ws.name}, last 30 days`,
    `Live jobs: ${data.live_jobs}`,
    ...jobs.map((j) => `- ${j.title}: ${j.n} applicants`),
    `Applicants: ${data.applicants}`,
    `AI screened: ${data.screened}${data.screened ? `, average score ${data.avg_score}` : ''}`,
    `Shortlisted: ${data.shortlisted}`,
    `Interviews: ${data.interviews}`,
    `Hired: ${data.hired}`,
  ].join('\n');
  const id = randomId('rep_');
  svc.db.run(`INSERT INTO reports (id, org_id, owner_account_id, kind, subject, body, data, created_at) VALUES (?, ?, ?, 'client', ?, ?, ?, ?)`, id, ws.id, a.id, ws.name, body, JSON.stringify(data), now);
  return { id, body };
}

// ---- Partner payouts ---------------------------------------------------------------------------

export function setReferrer(svc: Services, orgId: string, partnerId: string, sharePct?: number) {
  const org = svc.db.get<Org>(`SELECT * FROM organisations WHERE id = ? AND kind = 'employer'`, orgId);
  if (!org) throw notFound('Business not found');
  const partner = svc.db.get<Org>(`SELECT * FROM organisations WHERE id = ? AND kind = 'agency'`, partnerId);
  if (!partner) throw notFound('Partner not found');
  if (sharePct !== undefined) {
    if (!Number.isInteger(sharePct) || sharePct < 15 || sharePct > 20) throw badRequest('invalid_share', 'Revenue share is 15 to 20%');
    svc.db.run('UPDATE organisations SET revenue_share_pct = ? WHERE id = ?', sharePct, partner.id);
  }
  svc.db.run('UPDATE organisations SET referred_by_org_id = ? WHERE id = ?', partner.id, org.id);
  return { org_id: org.id, partner_id: partner.id };
}

/** Works out each partner's share for an IST month and sends each one to the founder to approve. */
export function runPayouts(svc: Services, adminId: string, period: string) {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw badRequest('invalid_period', 'Period is like 2026-12');
  const from = istToMs(Number(m[1]), Number(m[2]), 1, 0);
  const to = Number(m[2]) === 12 ? istToMs(Number(m[1]) + 1, 1, 1, 0) : istToMs(Number(m[1]), Number(m[2]) + 1, 1, 0);
  const rows = svc.db.all<{ partner_id: string; partner_name: string; share: number; basis: number }>(
    `SELECT p.id AS partner_id, p.name AS partner_name, p.revenue_share_pct AS share, SUM(pay.amount_paise - pay.gst_paise) AS basis
     FROM payments pay JOIN organisations o ON o.id = pay.wallet_id JOIN organisations p ON p.id = o.referred_by_org_id
     WHERE pay.status = 'captured' AND pay.captured_at >= ? AND pay.captured_at < ? AND p.kind = 'agency'
     GROUP BY p.id`, from, to,
  );
  const out: { id: string; partner: string; amount_paise: number }[] = [];
  for (const r of rows) {
    if (svc.db.get('SELECT 1 FROM payouts WHERE partner_org_id = ? AND period = ?', r.partner_id, period)) continue;
    const share = r.share || PARTNER_SHARE_PCT;
    const amount = Math.floor((Number(r.basis) * share) / 100);
    if (amount <= 0) continue;
    const id = randomId('pyo_');
    svc.db.tx(() => {
      svc.db.run('INSERT INTO payouts (id, partner_org_id, period, amount_paise, basis_paise, share_pct, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, r.partner_id, period, amount, r.basis, share, svc.clock.now());
      const ap = requestApproval(
        svc, 'partner_payout', `Pay ${rupees(amount)} to ${r.partner_name} for ${periodWords(period)}`,
        `${share}% of ${rupees(Number(r.basis))} that businesses they referred paid in ${periodWords(period)}, before GST. Pay it from your bank, then approve here so the partner is told.`,
        { payout_id: id }, adminId,
      );
      svc.db.run('UPDATE payouts SET approval_id = ? WHERE id = ?', ap, id);
    });
    out.push({ id, partner: r.partner_name, amount_paise: amount });
  }
  return out;
}

/** Founder's decision on a payout. Approved: the partner is told with the partner_payout template. */
export async function decidePayout(svc: Services, payload: string, approve: boolean) {
  const p = parseJson<{ payout_id: string }>(payload, { payout_id: '' });
  const po = svc.db.get<{ id: string; period: string; amount_paise: number; phone: string; owner: string }>(
    `SELECT po.id, po.period, po.amount_paise, a.phone, a.id AS owner FROM payouts po JOIN organisations o ON o.id = po.partner_org_id
     JOIN accounts a ON a.id = o.owner_account_id WHERE po.id = ? AND po.status = 'pending'`, p.payout_id,
  );
  if (!po) return;
  svc.db.run('UPDATE payouts SET status = ?, decided_at = ? WHERE id = ?', approve ? 'approved' : 'rejected', svc.clock.now(), po.id);
  if (approve) {
    await svc.wa.send({ phone: po.phone, accountId: po.owner, kind: 'template', template: 'resumix_partner_payout', params: [rupees(po.amount_paise), periodWords(po.period)], buttonIds: ['partner:earnings'] });
  }
}

export function earnings(svc: Services, a: Account) {
  const ag = ownOrg(svc, a, 'agency');
  const rows = svc.db.all<{ period: string; amount_paise: number; status: string }>(
    'SELECT period, amount_paise, status FROM payouts WHERE partner_org_id = ? ORDER BY period DESC LIMIT 6', ag.id,
  );
  const referred = svc.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM organisations WHERE referred_by_org_id = ?', ag.id)!.n;
  return [
    `${ag.name}: ${referred} business${referred === 1 ? '' : 'es'} referred. You earn ${(ag as any).revenue_share_pct ?? PARTNER_SHARE_PCT}% of what they pay, before GST.`,
    ...(rows.length ? rows.map((r) => `${periodWords(r.period)}: ${rupees(r.amount_paise)}, ${r.status === 'pending' ? 'waiting for approval' : r.status}`) : ['No payouts yet.']),
  ].join('\n');
}
