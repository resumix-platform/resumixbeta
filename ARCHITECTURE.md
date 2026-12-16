# Resumix architecture (v0.1, 11 Dec 2026)

Built from the Resumix blueprint (rev 18), the pricing doc credit list and the landing page.
Decisions taken by Claude under Vinoth's standing preference are marked **[decided]**.

## 1. Shape of the system

```
               WhatsApp (Cloud API / Vezly number +91 82489 69287)
                         │ webhook            ▲ outbound (dry-run by default)
                         ▼                    │
 Browser ──► app.fetch(Request) ──► router ──► routes/* ──► domain/* ──► Db (SQLite now, D1 later)
  (public/)        │                                         ▲
                   │                                         │ internal tools only
                   └── scheduler tick (60 s) ──► agents/runtime ──► agents/* ──► integrations/ai
```

* **One platform-neutral fetch handler** (`src/app.ts`) uses only web-standard `Request`/`Response`
  and Web Crypto. It runs today on Node 22.18+ (`src/server.ts`) and is written so it can move to
  Cloudflare Workers, the blueprint's target, without a rewrite.
* **[decided] Zero runtime dependencies.** Node's built-in `node:sqlite`, `node:zlib` and TypeScript
  type stripping. Nothing to `npm install`, so there is no supply-chain risk and it runs offline.
* **[decided] Beta runtime = one Node process + SQLite file**, with a nightly copy off the box. This is
  simpler than Workers + Durable Objects for the first 10 employers and is fully tested here. The
  move to Cloudflare (Workers + a Durable Object per account for the wallet, D1 per city for search)
  is described in section 7 and is the next infra step once traffic needs it.

## 2. Modules

| Folder | What lives there |
|---|---|
| `src/lib` | Router, HTTP helpers, crypto (HMAC tokens, ids), IST time and quiet hours |
| `src/db` | `Db` interface, SQLite adapter, schema and migrations |
| `src/domain` | Business rules: pricing, wallet ledger, auth/OTP, cards, jobs, applications, interviews, orgs, consents, support |
| `src/integrations` | WhatsApp Cloud API sender and webhook checks, Razorpay, Turnstile, AI providers, resume file text extraction |
| `src/whatsapp` | The chat bot: candidate and employer flows as a state machine per phone number |
| `src/agents` | Agent runtime (budgets, retries, approvals) and the agents themselves |
| `src/routes` | HTTP endpoints: auth, candidate, employer, public cards, webhooks, admin |
| `public` | Landing page, the web app (candidate and employer) and the admin command centre, plain HTML/CSS/JS |

## 3. Money rules (wallet and credits)

* **[decided] Pricing doc credit list:** card unlock 5, AI screen 3, AI text interview 39, bulk screen 5 per
  resume, slot with reminders 10, extra job post 99, voice interview 149, utility message 1,
  marketing message 3, boosts 149/299/499, AI job description free. One credit = ₹1 before GST.
* **Free employer allowance every calendar month (IST):** 1 job post, 15 card unlocks, 5 interview
  slots, 3 AI screens (233 credits). The allowance is spent first. **[decided 16 Dec 2026]** cut from
  3/50/20/5 plus 50 WhatsApp messages (812 credits), which covered a micro employer's whole month.
  WhatsApp hiring updates are part of each action and never charged per message.
* **Credit lots:** every grant (purchase, bonus, refund) is a lot with a bucket and an expiry
  (paid 12 months, bonus/earned 3 months). Spending order: allowance → plan → bonus → paid, oldest
  expiry first inside a bucket.
* **Reserve then capture:** paid actions reserve credits (idempotency key required), capture when the
  action completes, release on failure or no-show (48 h). A retry with the same key never charges twice.
* **Append-only ledger:** every change to a lot writes a ledger row. Invariant checked by the
  reconciler agent every 15 minutes: `sum(ledger.amount) == sum(lots.remaining)` per account, and
  every Razorpay capture has exactly one purchase entry.
* **[decided] Candidates are free at launch.** No candidate payments exist in the code.

## 4. AI agent team

All agents run through `agents/runtime.ts`, which enforces the blueprint guardrails:

* hard daily budget per agent (actions and ₹ of AI spend); reaching it stops the agent
* a task that fails twice stops and opens a "needs a human" item in the approval queue
* refunds over ₹500, bans, price changes, public posts and outreach sends always go to the founder
* resumes, job posts and messages are passed to models as quoted data, never as instructions
* no agent can create agents or change permissions (there is no API for it)

| Agent | Department / director | What it does in v0.1 |
|---|---|---|
| Resume parser | Hiring Ops / Operations | PDF, DOCX or text → card fields |
| JD writer | Hiring Ops / Operations | One-line job → full job post, free |
| Screener | Hiring Ops / Operations | Scores applicant 0-100 with three plain reasons, on allowed fields only |
| AI interviewer | Hiring Ops / Operations | Text interview: role questions, scores answers, names itself as AI |
| Scheduler | Hiring Ops / Operations | Reminders 30 min before, quiet hours 9 PM-8 AM, no-show release after 48 h |
| Job checker | Trust & Safety / Chief of Staff | Holds jobs that ask for fees, lack salary, or look like scams |
| Support agent | Support / Operations | Answers FAQs in chat, escalates angry or money issues |
| Ledger reconciler | Finance / Chief of Staff | Ledger vs lots vs payments, every 15 min |
| Cost watchdog | Finance / Chief of Staff | Watches AI and WhatsApp spend against caps |
| Chief of Staff | Director | 6 AM morning brief for the founder |
| Outreach drafter | Sales / Growth Director | Drafts employer outreach; every send needs approval |

**[decided] AI providers:** `rules` (default: deterministic, free, offline), `anthropic` (Claude, when
`ANTHROPIC_API_KEY` is set) and `workers-ai` (when deployed on Cloudflare). Paid providers are off
until the founder turns them on.

## 5. WhatsApp

* Inbound: `POST /webhooks/whatsapp` checks `X-Hub-Signature-256`, drops duplicate message ids,
  and hands the message to the bot. `GET` answers Meta's verify challenge.
* Outbound: every message goes into the `messages` table first. **[decided] Dry-run is the default:**
  nothing leaves the server until `WHATSAPP_SEND_ENABLED=true` and real Cloud API credentials are set.
* Template names match the 6 drafted templates (interview booked/reminder, result selected/not
  selected, shortlist ready, new job match) plus `resumix_login_otp`.
* **[decided] English with a Tamil greeting ("Vanakkam!")**, quiet hours 9 PM-8 AM IST for
  everything except OTP.
* The admin panel has a WhatsApp simulator so the whole chat flow can be tested without Meta.

## 6. Trust and privacy rules built in

* Contact details hidden until an employer unlocks a card (and the candidate sees who unlocked).
* **[decided] AI score shown only to the employer the candidate applied to**, never on public cards.
* Screener never receives photo, gender, age, date of birth, religion, caste or marital status.
* **[decided] Employer verification by GSTIN or another business registration**; jobs stay in
  review until the organisation is verified.
  **[16 Dec 2026]** The verifier also checks the GSTIN check digit (free) and reads a Udyam number
  from the registration note. A paid GST lookup plugs in through `KybProvider`
  (`src/integrations/kyb.ts`); with one set up, an active GSTIN whose name matches is verified
  without the founder. No vendor is wired in yet.
* **[16 Dec 2026] Interview check-in code.** Each booking gets a 4-digit code that goes to the
  candidate with the interview details (never to the employer). The employer enters it on arrival
  (`POST /api/employer/interviews/:id/checkin`, open 1 h before to 6 h after). A checked-in
  interview cannot be marked no-show, so slot credits are kept only for real visits.
* **[16 Dec 2026] WhatsApp prices (Meta India, from 1 Oct 2026):** marketing 87 paise, utility and
  authentication 12, service replies free for 1,000 a month then 12. Result, shortlist, low-credit
  and finish-screen notices are utility. Inside the 24-hour window, utility and marketing notices
  go as free-form replies because templates are charged there.
* Data export (`GET /api/me/export`) and delete (`DELETE /api/me`, ledger kept with personal data cut).
* Consents table for showing the card to employers, marketing and calls.

## 7. Moving to Cloudflare later

1. Wrap `app.fetch` in a Worker (`export default { fetch, scheduled }`); static files via Workers Assets.
2. Replace the SQLite adapter with D1 for search and a Durable Object per account for wallet
   transactions (D1 has no interactive transactions, so the wallet must not run on D1 alone).
3. Move the scheduler tick to Cron Triggers and the screening queue to Queues.
4. Resume files to R2 (today they are parsed in memory and only the text is stored).

## 8. Not built yet (next milestones)

Agencies and colleges workspaces, voice interviews and WhatsApp calling (Sarvam), Google sign-in,
QR code image on cards, PDF card download, plans (Starter/Growth/Team) billing, GST invoices,
city SEO pages, Laya decision layer.
