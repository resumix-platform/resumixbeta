// Demo data for local use: a verified employer with live jobs and slots, a few candidates who
// applied, and an admin. Run: npm run seed   (uses DATABASE_PATH or data/resumix.db)
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqlite } from '../src/db/sqlite.ts';
import { loadConfig } from '../src/config.ts';
import { createServices } from '../src/services.ts';
import { AGENTS } from '../src/agents/team.ts';
import { syncAgents, runDue } from '../src/agents/runtime.ts';
import { findOrCreateAccount } from '../src/domain/accounts.ts';
import { updateCard, upsertOrg } from '../src/domain/profiles.ts';
import { createJob, apply, addSlots } from '../src/domain/hiring.ts';
import { DAY, HOUR } from '../src/lib/time.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const path = process.env.DATABASE_PATH || join(root, 'data', 'resumix.db');
mkdirSync(dirname(path), { recursive: true });
const db = openSqlite(path);
const adminPhone = (process.env.ADMIN_PHONES || '919999900000').split(',')[0].trim();
const cfg = loadConfig({ ...process.env, ADMIN_PHONES: adminPhone });
const svc = createServices(db, cfg);
syncAgents(svc, AGENTS);

if (db.get('SELECT 1 FROM organisations')) {
  console.log('Database already has data. Delete', path, 'to seed again.');
  process.exit(0);
}

findOrCreateAccount(svc, adminPhone, 'employer', 'Resumix founder');
const owner = findOrCreateAccount(svc, '919800000001', 'employer', 'Priya');
const org = upsertOrg(svc, owner, { name: 'Priya Supermarket', city: 'Chennai', area: 'Anna Nagar', industry: 'Retail', size: '11-50', gstin: '33AABCU9603R1ZM' });
db.run(`UPDATE organisations SET verification = 'verified' WHERE id = ?`, org.id);
db.run(`DELETE FROM agent_tasks WHERE agent = 'verifier'`);

const jobs = [
  { title: 'Billing executive', salary_min: 15000, salary_max: 20000, skills: ['billing', 'tally', 'excel'], min_years: 1 },
  { title: 'Store supervisor', salary_min: 22000, salary_max: 28000, skills: ['retail', 'inventory', 'customer service'], min_years: 3 },
  { title: 'Delivery partner (two wheeler)', salary_min: 14000, salary_max: 18000, skills: ['delivery', 'two wheeler'], min_years: 0 },
];
const made: string[] = [];
for (const j of jobs) {
  const job = await createJob(svc, owner, { ...j, city: 'Chennai', description: `${j.title} at our Anna Nagar store. Day shift, six days a week, salary on the 1st.` });
  made.push(job.id);
}
await runDue(svc, AGENTS);
addSlots(svc, owner, made[0], [1, 2, 3].map((d) => ({ starts_at: Date.now() + d * DAY + 2 * HOUR, capacity: 3 })));

const people = [
  { phone: '919811111111', name: 'Karthik Raman', skills: ['billing', 'tally', 'excel', 'gst'], years: 3, salary: 18000 },
  { phone: '919811111112', name: 'Divya S', skills: ['retail', 'customer service', 'billing'], years: 2, salary: 17000 },
  { phone: '919811111113', name: 'Arun Kumar', skills: ['delivery', 'two wheeler'], years: 1, salary: 15000 },
];
for (const p of people) {
  const a = findOrCreateAccount(svc, p.phone, 'candidate', p.name);
  updateCard(svc, a, { name: p.name, city: 'Chennai', skills: p.skills, years_exp: p.years, expected_salary: p.salary, show_card: true });
  await apply(svc, a, p.skills.includes('delivery') ? made[2] : made[0], 'web');
}
await runDue(svc, AGENTS);
console.log(`Seeded ${path}`);
console.log(`  Admin phone: +${adminPhone}   Employer: +919800000001   Candidate: +919811111111`);
console.log('  Sign in at /app with any of these; the code shows on screen while WhatsApp is in dry run.');
db.close();
