// Shared test setup: in-memory database, fixed clock, and an HTTP client for the app.
import { openSqlite } from '../src/db/sqlite.ts';
import { openDoSql } from '../src/db/do-sql.ts';
import { fakeDoStorage } from './fake-do-storage.ts';
import { loadConfig } from '../src/config.ts';
import { createServices } from '../src/services.ts';
import { createApp } from '../src/app.ts';
import { AGENTS } from '../src/agents/team.ts';
import { syncAgents, runDue } from '../src/agents/runtime.ts';
import { istToMs } from '../src/lib/time.ts';

export const ADMIN_PHONE = '919999900000';

export function setup(env: Record<string, string> = {}) {
  const clock = { t: istToMs(2026, 12, 14, 10, 0), now() { return this.t; } };
  // RESUMIX_TEST_DB=do runs everything through the Cloudflare Durable Object adapter.
  const db = process.env.RESUMIX_TEST_DB === 'do' ? openDoSql(fakeDoStorage()) : openSqlite(':memory:');
  const cfg = loadConfig({ NODE_ENV: 'test', ADMIN_PHONES: ADMIN_PHONE, SESSION_SECRET: 'test-secret', ...env });
  const sent: any[] = [];
  const fetchImpl = (async (url: any, init: any) => {
    sent.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.' + sent.length }], id: 'order_' + sent.length }), { status: 200 });
  }) as typeof fetch;
  const svc = createServices(db, cfg, { clock, fetchImpl });
  syncAgents(svc, AGENTS);
  const app = createApp(svc);

  async function call(method: string, path: string, body?: unknown, token?: string, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
    if (token) headers.authorization = `Bearer ${token}`;
    else if (method !== 'GET') headers['x-resumix'] = '1';
    const res = await app(new Request(`http://test${path}`, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }));
    const text = await res.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, headers: res.headers };
  }

  async function signIn(phone: string, type: 'candidate' | 'employer', name?: string) {
    const otp = await call('POST', '/api/auth/otp', { phone });
    if (otp.status !== 200) throw new Error('otp failed ' + JSON.stringify(otp.data));
    const v = await call('POST', '/api/auth/verify', { phone, code: otp.data.dev_code, type, name });
    if (v.status !== 200) throw new Error('verify failed ' + JSON.stringify(v.data));
    return v.data.token as string;
  }

  const agents = () => runDue(svc, AGENTS);
  return { svc, db, clock, app, call, signIn, agents, sent };
}

/** Employer with a verified business and some credits, plus a live job. */
export async function employerWithLiveJob(t: ReturnType<typeof setup>, phone = '919800000001') {
  const emp = await t.signIn(phone, 'employer', 'Priya Stores');
  const admin = await t.signIn(ADMIN_PHONE, 'employer', 'Founder');
  const org = await t.call('PUT', '/api/employer/org', { name: 'Priya Stores', city: 'Chennai', gstin: '33AABCU9603R1ZM' }, emp);
  if (org.status !== 200) throw new Error('org ' + JSON.stringify(org.data));
  await t.agents();
  const ap = await t.call('GET', '/api/admin/approvals', undefined, admin);
  const ver = ap.data.approvals.find((a: any) => a.kind === 'org_verification');
  if (ver) await t.call('POST', `/api/admin/approvals/${ver.id}`, { approve: true }, admin);
  const job = await t.call('POST', '/api/employer/jobs', {
    title: 'Billing executive', city: 'Chennai', salary_min: 15000, salary_max: 20000,
    skills: ['billing', 'tally', 'excel'], min_years: 1, description: 'Handle billing at our Anna Nagar store. Day shift, 6 days a week.',
  }, emp);
  if (job.status !== 201) throw new Error('job ' + JSON.stringify(job.data));
  await t.agents();
  return { emp, admin, orgId: org.data.org.id, jobId: job.data.job.id };
}
