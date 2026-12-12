// Load test: many job seekers sign up on WhatsApp at once, in dry run, against a fresh in-memory
// database. Prints time per message and the slowest 5%. Nothing leaves the machine.
// Run: node --disable-warning=ExperimentalWarning scripts/load-test.ts [seekers=1000]
import { openSqlite } from '../src/db/sqlite.ts';
import { loadConfig } from '../src/config.ts';
import { createServices, type Services } from '../src/services.ts';
import { AGENTS } from '../src/agents/team.ts';
import { syncAgents, tick } from '../src/agents/runtime.ts';
import { handleInbound } from '../src/whatsapp/bot.ts';

const STEPS = (name: string, i: number) => ['Hi', 'Find a job', name, `Chennai, Area ${i % 20}`, 'Billing, Tally, Excel', 'SKIP', '1', 'STATUS'];

export async function loadTest(svc: Services, seekers: number, batch = 50) {
  const times: number[] = [];
  let errors = 0;
  const t0 = performance.now();
  const one = async (i: number) => {
    const phone = `9170${String(i).padStart(8, '0')}`;
    for (const text of STEPS(`Seeker ${i}`, i)) {
      const s = performance.now();
      try {
        svc.wa.recordInbound(phone, null, 'text', text, null, null);
        await handleInbound(svc, { phone, name: `Seeker ${i}`, kind: 'text', text });
      } catch {
        errors++;
      }
      times.push(performance.now() - s);
    }
  };
  // Batches of people writing at the same time, as on a busy evening.
  for (let i = 0; i < seekers; i += batch) await Promise.all(Array.from({ length: Math.min(batch, seekers - i) }, (_, k) => one(i + k)));
  const ta = performance.now();
  await tick(svc, AGENTS);
  const agentsMs = performance.now() - ta;
  const totalMs = performance.now() - t0;
  times.sort((a, b) => a - b);
  const n = (sql: string) => Number(svc.db.get<{ n: number }>(sql)?.n ?? 0);
  return {
    seekers,
    messages: times.length,
    errors,
    onboarded: n(`SELECT COUNT(*) AS n FROM cards c JOIN accounts a ON a.id = c.account_id WHERE a.phone LIKE '9170%' AND c.city IS NOT NULL`),
    failed_sends: n(`SELECT COUNT(*) AS n FROM messages WHERE direction = 'out' AND status IN ('failed','blocked')`),
    total_ms: Math.round(totalMs),
    per_message_ms: +(times.reduce((a, b) => a + b, 0) / Math.max(1, times.length)).toFixed(2),
    p95_ms: +(times[Math.floor(times.length * 0.95)] ?? 0).toFixed(2),
    agents_tick_ms: Math.round(agentsMs),
  };
}

if (process.argv[1]?.endsWith('load-test.ts')) {
  const seekers = Number(process.argv[2] || 1000);
  const svc = createServices(openSqlite(':memory:'), loadConfig({ NODE_ENV: 'test', SESSION_SECRET: 'load-test', WA_MAX_PER_HOUR: '1000' }));
  syncAgents(svc, AGENTS);
  console.log(JSON.stringify(await loadTest(svc, seekers), null, 2));
}
