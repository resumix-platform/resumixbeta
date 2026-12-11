# Resumix app (beta build)

Job seekers apply on WhatsApp or the web, employers hire the same day, and a team of AI agents runs the busywork under an admin panel. This is the first working version: backend, database, WhatsApp bot, credits and payments, the agent team, the web app and the admin panel.

Nothing here sends real WhatsApp messages, takes real money or calls a paid AI model until you turn each one on in `.env`.

## Run it

Needs Node 22.18 or newer. There are no packages to install.

```
cp .env.example .env          # set ADMIN_PHONES to your own number, e.g. 9182xxxxxxxx
npm run seed                  # demo business, 3 jobs, 3 job seekers
npm run dev                   # http://localhost:8787
npm test                      # 29 tests, run on node:sqlite and on the Durable Object adapter
```

- **Landing page:** `/`
- **App for job seekers and employers:** `/app`. Sign in with a phone number; while WhatsApp is in dry run, the code shows on screen.
- **Admin panel:** `/admin`, for numbers in `ADMIN_PHONES`.
- **Public candidate card:** `/c/<card id>`, with phone, salary and AI score hidden.

To put a private beta on Cloudflare (free plan), follow `DEPLOY.md`. A VPS kit is in `deploy/VPS.md`.

Demo numbers after seeding: admin `919999900000` (or your first `ADMIN_PHONES`), employer `919800000001`, job seekers `919811111111` to `919811111113`.

## What's in it

- **Job seekers:** WhatsApp bot in English with a Tamil greeting, job search, one-tap apply, resume upload, digital card, applications, slot booking, AI text interview and practice, data export and delete.
- **Employers:** business sign-up with GSTIN check and admin approval, job posts with an AI-written description and scam screening, applicants ranked by AI score with reasons, unlock, shortlist, slots, interview outcomes, wallet and credit packs.
- **Credits:** monthly free allowance, packs from Mini to Bulk with 18% GST, reserve then charge or refund, a ledger that checks itself every night.
- **AI agent team:** over 10 agents (screening, interviews, job review, support, reminders, outreach drafts, cost watchdog, reconciler, morning brief and more). Each has daily action and spend limits, stops and alerts you at the limit, and hands anything risky to Approvals.
- **Admin panel:** Today (numbers, funnel, morning brief), Agents (pause, limits, run), Approvals, People, Businesses, Jobs, Money (ledger check, payments, refunds, bonuses), WhatsApp (outbox and a bot simulator), Support, Alerts.

Design notes are in `ARCHITECTURE.md`.

## Not live yet

- **WhatsApp sending:** dry run until you set `WHATSAPP_SEND_ENABLED=true` with Meta Cloud API keys and approved templates.
- **Payments:** Razorpay test orders until you add live keys. In test mode an admin can mark a test order paid.
- **AI:** rule-based by default. `AI_PROVIDER=anthropic` with an API key turns on Claude, which is billed per use.
- **Not built:** voice interviews, QR and PDF cards, OCR for scanned resumes, a GST lookup API, Cloudflare Turnstile, and a Cloudflare Workers port. The code is written so that port is small.

## Settings

All settings are in `.env.example` with secrets left empty. Never commit `.env`; it's in `.gitignore`.
