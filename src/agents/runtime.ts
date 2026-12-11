// Agent runtime: a durable task queue with daily budgets, retries and a human approval queue.
//
// Guardrails (from the blueprint):
//  - each agent has a hard daily action budget and a daily spend budget; at the limit it stops
//    and raises an alert instead of carrying on
//  - a task that fails twice goes to the approval queue for a person to decide
//  - agents cannot create agents, change budgets or permissions: only admins can, in the panel
//  - anything that sends to many people, refunds above ₹500, bans or changes prices waits for
//    the founder in the approval queue
import type { Services } from '../services.ts';
import { randomId } from '../lib/crypto.ts';
import { istDayKey, istParts, MIN } from '../lib/time.ts';
import { parseJson } from '../db/db.ts';

export type Task = { id: string; agent: string; task_key: string; payload: Record<string, any>; attempts: number };
export type AgentDef = {
  name: string;
  title: string;
  department: string;
  director: string;
  description: string;
  dailyActions: number;
  dailyPaise: number;
  /** Periodic agents: 'hourly' or a daily IST hour like 'daily@8'. */
  schedule?: 'hourly' | `daily@${number}` | 'every15';
  run: (svc: Services, task: Task) => Promise<string | void>;
};

export const MAX_ATTEMPTS = 2;

export function syncAgents(svc: Services, defs: AgentDef[]) {
  for (const d of defs) {
    svc.db.run(
      `INSERT INTO agents (name, title, department, director, description, daily_action_budget, daily_paise_budget)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET title = excluded.title, department = excluded.department, director = excluded.director, description = excluded.description`,
      d.name, d.title, d.department, d.director, d.description, d.dailyActions, d.dailyPaise,
    );
  }
}

/** Queue periodic work whose window has started. Idempotent per window. */
export function enqueuePeriodic(svc: Services, defs: AgentDef[]) {
  const now = svc.clock.now();
  const p = istParts(now);
  const day = istDayKey(now);
  for (const d of defs) {
    if (!d.schedule) continue;
    if (d.schedule === 'hourly') svc.enqueue(d.name, `periodic:${d.name}:${day}:${p.hour}`);
    else if (d.schedule === 'every15') svc.enqueue(d.name, `periodic:${d.name}:${Math.floor(now / (15 * MIN))}`);
    else {
      const hour = Number(d.schedule.split('@')[1]);
      if (p.hour >= hour) svc.enqueue(d.name, `periodic:${d.name}:${day}`);
    }
  }
}

type AgentRow = { name: string; enabled: number; daily_action_budget: number; daily_paise_budget: number; status: string };

/** Run due tasks. Returns how many ran. Safe to call often; tasks are claimed one at a time. */
export async function runDue(svc: Services, defs: AgentDef[], limit = 50): Promise<number> {
  const byName = new Map(defs.map((d) => [d.name, d]));
  const now = svc.clock.now();
  const due = svc.db.all<{ id: string; agent: string; task_key: string; payload: string; attempts: number }>(
    `SELECT * FROM agent_tasks WHERE status = 'pending' AND run_after <= ? ORDER BY run_after, created_at LIMIT ?`, now, limit,
  );
  let ran = 0;
  for (const t of due) {
    const def = byName.get(t.agent);
    const row = svc.db.get<AgentRow>('SELECT * FROM agents WHERE name = ?', t.agent);
    if (!def || !row) continue;
    if (!row.enabled) continue; // paused: tasks wait
    const day = istDayKey(now);
    const usage = svc.db.get<{ actions: number; cost_paise: number }>('SELECT actions, cost_paise FROM agent_usage WHERE agent = ? AND day = ?', t.agent, day) ?? { actions: 0, cost_paise: 0 };
    if (usage.actions >= row.daily_action_budget || (usage.cost_paise > 0 && usage.cost_paise >= row.daily_paise_budget)) {
      if (row.status !== 'budget_stopped') {
        svc.db.run(`UPDATE agents SET status = 'budget_stopped' WHERE name = ?`, t.agent);
        svc.alert('warn', `agent:${t.agent}`, `${def.title} hit its daily budget and stopped until tomorrow. Raise the budget in Agents if this is expected.`);
      }
      continue;
    }
    // Re-check the task is still pending (it may have been cancelled while earlier tasks ran).
    // One runner per process: the server guards tick() so runs never overlap.
    const still = svc.db.get(`SELECT 1 FROM agent_tasks WHERE id = ? AND status = 'pending'`, t.id);
    if (!still) continue;
    ran++;
    await runOne(svc, def, { id: t.id, agent: t.agent, task_key: t.task_key, payload: parseJson(t.payload, {}), attempts: t.attempts });
  }
  return ran;
}

async function runOne(svc: Services, def: AgentDef, task: Task) {
  const started = svc.clock.now();
  const runId = randomId('run_');
  svc.db.run(`INSERT INTO agent_runs (id, agent, task_id, status, started_at) VALUES (?, ?, ?, 'running', ?)`, runId, def.name, task.id, started);
  svc.db.run(`UPDATE agents SET status = 'working', last_run_at = ? WHERE name = ?`, started, def.name);
  svc.ai.lastCostPaise = 0;
  try {
    const summary = (await def.run(svc, task)) ?? 'done';
    const cost = svc.ai.lastCostPaise;
    const now = svc.clock.now();
    svc.db.tx(() => {
      svc.db.run(`UPDATE agent_tasks SET status = 'done', attempts = attempts + 1, result = ?, updated_at = ? WHERE id = ?`, summary.slice(0, 500), now, task.id);
      svc.db.run(`UPDATE agent_runs SET status = 'ok', summary = ?, cost_paise = ?, finished_at = ? WHERE id = ?`, summary.slice(0, 500), cost, now, runId);
      bumpUsage(svc, def.name, cost);
      svc.db.run(`UPDATE agents SET status = 'idle', last_error = NULL WHERE name = ?`, def.name);
    });
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    const now = svc.clock.now();
    const attempts = task.attempts + 1;
    svc.db.tx(() => {
      svc.db.run(`UPDATE agent_runs SET status = 'error', error = ?, finished_at = ? WHERE id = ?`, msg, now, runId);
      bumpUsage(svc, def.name, svc.ai.lastCostPaise);
      if (attempts >= MAX_ATTEMPTS) {
        svc.db.run(`UPDATE agent_tasks SET status = 'needs_human', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?`, attempts, msg, now, task.id);
        requestApproval(svc, 'task_failed', `${def.title} could not finish a task`, `Failed twice: ${msg}`, { task_id: task.id, task_key: task.task_key }, def.name);
        svc.db.run(`UPDATE agents SET status = 'needs_human', last_error = ? WHERE name = ?`, msg, def.name);
      } else {
        svc.db.run(`UPDATE agent_tasks SET status = 'pending', attempts = ?, last_error = ?, run_after = ?, updated_at = ? WHERE id = ?`, attempts, msg, now + 5 * MIN, now, task.id);
        svc.db.run(`UPDATE agents SET status = 'retrying', last_error = ? WHERE name = ?`, msg, def.name);
      }
    });
  }
}

function bumpUsage(svc: Services, agent: string, cost: number) {
  svc.db.run(
    `INSERT INTO agent_usage (agent, day, actions, cost_paise) VALUES (?, ?, 1, ?)
     ON CONFLICT (agent, day) DO UPDATE SET actions = actions + 1, cost_paise = cost_paise + excluded.cost_paise`,
    agent, istDayKey(svc.clock.now()), cost,
  );
}

export function requestApproval(svc: Services, kind: string, title: string, reason: string, payload: Record<string, unknown>, requestedBy: string): string {
  const id = randomId('apv_');
  svc.db.run(
    `INSERT INTO approvals (id, kind, title, reason, payload, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id, kind, title, reason, JSON.stringify(payload), requestedBy, svc.clock.now(),
  );
  return id;
}

/** Hourly tick helper for tests and the server loop. */
export async function tick(svc: Services, defs: AgentDef[]) {
  enqueuePeriodic(svc, defs);
  const ran = await runDue(svc, defs);
  const sent = await svc.wa.dispatchDue();
  return { ran, sent };
}

export const TICK_MS = MIN;
