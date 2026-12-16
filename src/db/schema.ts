// Schema and migrations. Timestamps are integer milliseconds since epoch (UTC).
import type { Db } from './db.ts';

const MIGRATIONS: string[] = [
  /* 1: core */ `
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('candidate','employer','agency','college','admin')),
  phone TEXT UNIQUE,
  email TEXT,
  name TEXT,
  city TEXT,
  area TEXT,
  lang TEXT NOT NULL DEFAULT 'en',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','banned','deleted')),
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE TABLE otps (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX otps_phone ON otps(phone, created_at);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE cards (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
  kind TEXT NOT NULL DEFAULT 'candidate',
  fields TEXT NOT NULL DEFAULT '{}',
  skills TEXT NOT NULL DEFAULT '[]',
  years_exp REAL,
  city TEXT,
  area TEXT,
  expected_salary INTEGER,
  resume_text TEXT,
  response_badge TEXT NOT NULL DEFAULT 'new',
  verification TEXT NOT NULL DEFAULT 'phone_verified' CHECK (verification IN ('unverified','phone_verified','document_verified')),
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','hidden')),
  show_ai_score INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE organisations (
  id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  city TEXT,
  area TEXT,
  industry TEXT,
  size TEXT,
  gstin TEXT,
  registration_note TEXT,
  verification TEXT NOT NULL DEFAULT 'unverified' CHECK (verification IN ('unverified','pending','verified','rejected')),
  verify_note TEXT,
  verified_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX orgs_owner ON organisations(owner_account_id);
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  area TEXT,
  work_mode TEXT NOT NULL DEFAULT 'onsite',
  salary_min INTEGER NOT NULL,
  salary_max INTEGER NOT NULL,
  skills TEXT NOT NULL DEFAULT '[]',
  languages TEXT NOT NULL DEFAULT '[]',
  min_years REAL NOT NULL DEFAULT 0,
  headcount INTEGER NOT NULL DEFAULT 1,
  interview_type TEXT NOT NULL DEFAULT 'video',
  status TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('draft','review','live','paused','closed','rejected')),
  review_note TEXT,
  boost TEXT,
  boost_until INTEGER,
  created_at INTEGER NOT NULL,
  live_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX jobs_search ON jobs(status, city);
CREATE TABLE applications (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  candidate_account_id TEXT NOT NULL REFERENCES accounts(id),
  card_id TEXT NOT NULL REFERENCES cards(id),
  source TEXT NOT NULL DEFAULT 'web',
  screen_status TEXT NOT NULL DEFAULT 'pending' CHECK (screen_status IN ('pending','done','failed','skipped')),
  screen_score INTEGER,
  screen_reasons TEXT,
  status TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','shortlisted','invited','booked','interviewed','hired','not_selected','withdrawn')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (job_id, candidate_account_id)
);
CREATE INDEX apps_candidate ON applications(candidate_account_id);
CREATE TABLE unlocks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id),
  card_id TEXT NOT NULL REFERENCES cards(id),
  by_account_id TEXT NOT NULL,
  reservation_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (org_id, card_id)
);
CREATE TABLE slots (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  starts_at INTEGER NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 20,
  capacity INTEGER NOT NULL DEFAULT 1,
  booked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX slots_job ON slots(job_id, starts_at);
CREATE TABLE interviews (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id),
  job_id TEXT NOT NULL,
  candidate_account_id TEXT NOT NULL,
  slot_id TEXT NOT NULL REFERENCES slots(id),
  starts_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','completed','no_show','cancelled')),
  outcome TEXT CHECK (outcome IN ('hired','not_selected')),
  reservation_id TEXT,
  reminder_sent_at INTEGER,
  result_sent_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (application_id)
);
CREATE TABLE ai_interviews (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  application_id TEXT,
  role TEXT NOT NULL,
  practice INTEGER NOT NULL DEFAULT 0,
  questions TEXT NOT NULL,
  answers TEXT NOT NULL DEFAULT '[]',
  score INTEGER,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed','abandoned')),
  reservation_id TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
`,
  /* 2: money */ `
CREATE TABLE credit_lots (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('plan','bonus','paid')),
  original INTEGER NOT NULL,
  remaining INTEGER NOT NULL CHECK (remaining >= 0),
  expires_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX lots_wallet ON credit_lots(wallet_id, expires_at);
CREATE TABLE ledger_entries (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL,
  lot_id TEXT,
  bucket TEXT,
  amount INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref TEXT,
  actor TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX ledger_wallet ON ledger_entries(wallet_id, created_at);
CREATE TABLE quota_usage (
  wallet_id TEXT NOT NULL,
  month TEXT NOT NULL,
  action TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (wallet_id, month, action)
);
CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL,
  action TEXT NOT NULL,
  units INTEGER NOT NULL DEFAULT 1,
  credits INTEGER NOT NULL,
  quota_units INTEGER NOT NULL DEFAULT 0,
  quota_month TEXT,
  allocations TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('reserved','captured','released')),
  idem_key TEXT NOT NULL UNIQUE,
  ref TEXT,
  actor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);
CREATE INDEX res_status ON reservations(status, created_at);
CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL,
  pack TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  gst_paise INTEGER NOT NULL,
  credits INTEGER NOT NULL,
  gateway_order_id TEXT UNIQUE,
  gateway_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','captured','failed','refunded')),
  created_at INTEGER NOT NULL,
  captured_at INTEGER
);
`,
  /* 3: messaging, consent, support */ `
CREATE TABLE consents (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('show_card','marketing','calls')),
  given_at INTEGER NOT NULL,
  withdrawn_at INTEGER
);
CREATE INDEX consents_acct ON consents(account_id, purpose);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  account_id TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  kind TEXT NOT NULL,
  template TEXT,
  category TEXT,
  body TEXT,
  payload TEXT,
  wa_message_id TEXT UNIQUE,
  status TEXT NOT NULL,
  error TEXT,
  cost_paise INTEGER NOT NULL DEFAULT 0,
  send_after INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX msgs_phone ON messages(phone, created_at);
CREATE INDEX msgs_status ON messages(status, send_after);
CREATE TABLE wa_sessions (
  phone TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE support_tickets (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  phone TEXT,
  channel TEXT NOT NULL,
  body TEXT NOT NULL,
  intent TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','escalated','closed')),
  owner TEXT NOT NULL DEFAULT 'agent',
  answer TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  account_id TEXT,
  props TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX events_name ON events(name, created_at);
CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window)
);
`,
  /* 4: agents */ `
CREATE TABLE agents (
  name TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  department TEXT NOT NULL,
  director TEXT NOT NULL,
  description TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  daily_action_budget INTEGER NOT NULL,
  daily_paise_budget INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  last_run_at INTEGER,
  last_error TEXT
);
CREATE TABLE agent_usage (
  agent TEXT NOT NULL,
  day TEXT NOT NULL,
  actions INTEGER NOT NULL DEFAULT 0,
  cost_paise INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent, day)
);
CREATE TABLE agent_tasks (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  task_key TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed','needs_human','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after INTEGER NOT NULL,
  last_error TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX tasks_due ON agent_tasks(status, run_after);
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  task_id TEXT,
  status TEXT NOT NULL,
  summary TEXT,
  error TEXT,
  cost_paise INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX runs_agent ON agent_runs(agent, started_at);
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by TEXT,
  decided_at INTEGER,
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX approvals_status ON approvals(status, created_at);
CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL CHECK (level IN ('info','warn','critical')),
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ack_at INTEGER
);
CREATE TABLE briefs (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  // 5: WhatsApp bot sprint 1. One row per WhatsApp number: role, handoff to a person, and how many
  // messages in a row the bot did not understand. Employers can skip a card without rejecting it.
  `
CREATE TABLE wa_contacts (
  phone TEXT PRIMARY KEY,
  account_id TEXT,
  role TEXT,
  handoff_until INTEGER,
  handoff_ticket_id TEXT,
  misses INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
ALTER TABLE applications ADD COLUMN employer_skipped_at INTEGER;
`,
  // 6: WhatsApp bot sprint 2. Saved jobs, job match scores (alerts and skips), interview confirm and
  // reschedule counts.
  `
CREATE TABLE saved_jobs (
  account_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, job_id)
);
CREATE TABLE job_matches (
  job_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  score INTEGER NOT NULL,
  reasons TEXT NOT NULL DEFAULT '[]',
  alerted_at INTEGER,
  dismissed_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, card_id)
);
CREATE INDEX job_matches_account ON job_matches(account_id, alerted_at);
ALTER TABLE interviews ADD COLUMN confirmed_at INTEGER;
ALTER TABLE interviews ADD COLUMN reschedule_count INTEGER NOT NULL DEFAULT 0;
`,
  // 7: WhatsApp bot sprint 3. Job offers the candidate accepts or declines, and the employer's
  // private 1 to 5 rating after an interview.
  `
CREATE TABLE offers (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL UNIQUE REFERENCES applications(id),
  org_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  candidate_account_id TEXT NOT NULL,
  start_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','accepted','declined')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX offers_candidate ON offers(candidate_account_id);
CREATE TABLE ratings (
  interview_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  candidate_account_id TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  created_at INTEGER NOT NULL
);
`,
  // 8: WhatsApp bot sprint 4. Colleges and agencies. A college has departments and students who
  // joined with its invite code; employers ask it for campus drives. An agency's client workspaces
  // are organisations of kind 'client' under it, so each client's jobs and candidates stay apart.
  `
ALTER TABLE organisations ADD COLUMN kind TEXT NOT NULL DEFAULT 'employer';
ALTER TABLE organisations ADD COLUMN parent_org_id TEXT;
ALTER TABLE organisations ADD COLUMN plan TEXT;
ALTER TABLE organisations ADD COLUMN invite_code TEXT;
ALTER TABLE organisations ADD COLUMN referred_by_org_id TEXT;
ALTER TABLE organisations ADD COLUMN revenue_share_pct INTEGER NOT NULL DEFAULT 15;
CREATE UNIQUE INDEX orgs_invite ON organisations(invite_code);
CREATE INDEX orgs_parent ON organisations(parent_org_id);
CREATE TABLE departments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (org_id, name)
);
CREATE TABLE college_students (
  org_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  department_id TEXT,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, account_id)
);
CREATE TABLE campus_requests (
  id TEXT PRIMARY KEY,
  college_org_id TEXT NOT NULL,
  employer_org_id TEXT NOT NULL,
  roles TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX campus_requests_open ON campus_requests(college_org_id, employer_org_id) WHERE status = 'pending';
CREATE TABLE drives (
  id TEXT PRIMARY KEY,
  college_org_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  drive_date TEXT NOT NULL,
  students INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','done','cancelled')),
  created_at INTEGER NOT NULL
);
CREATE TABLE drive_slots (
  drive_id TEXT NOT NULL,
  employer_org_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','booked','declined')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (drive_id, employer_org_id)
);
CREATE TABLE active_workspace (
  account_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE screen_batches (
  id TEXT PRIMARY KEY,
  agency_org_id TEXT NOT NULL,
  workspace_org_id TEXT NOT NULL,
  total INTEGER NOT NULL,
  credits INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','done')),
  created_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE TABLE screen_batch_items (
  batch_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  PRIMARY KEY (batch_id, application_id)
);
CREATE INDEX screen_batch_items_app ON screen_batch_items(application_id);
CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('placement','client','bulk_screen')),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX reports_org ON reports(org_id, kind, created_at);
CREATE TABLE payouts (
  id TEXT PRIMARY KEY,
  partner_org_id TEXT NOT NULL,
  period TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  basis_paise INTEGER NOT NULL,
  share_pct INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  approval_id TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  UNIQUE (partner_org_id, period)
);
`,
  // 9: delivery retries for WhatsApp messages
  `
ALTER TABLE messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX messages_held ON messages(status, phone, created_at);
`,
  // 10: interview check-in code, proof that the candidate came (growth audit, 16 Dec 2026)
  `
ALTER TABLE interviews ADD COLUMN checkin_code TEXT;
ALTER TABLE interviews ADD COLUMN checked_in_at INTEGER;
`,
];

export function migrate(db: Db) {
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const row = db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM _migrations');
  const current = row?.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.tx(() => {
      db.exec(MIGRATIONS[i]);
      db.run('INSERT INTO _migrations (version, applied_at) VALUES (?, ?)', i + 1, Date.now());
    });
  }
}
