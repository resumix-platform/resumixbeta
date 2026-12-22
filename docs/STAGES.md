# Resumix.in stages

Two lists: the launch stages (how the app goes live) and the 12-stage blueprint (what the product becomes), mapped to what this repo already does.

## Launch stages

Each stage from 3 on needs the founder's yes first, because it sends real messages or takes real money.

| # | Stage | What | Cost | Done when | Status |
|---|---|---|---|---|---|
| 0 | Pre-flight | `npm test` on both DB adapters, `npx wrangler deploy --dry-run` | ₹0 | all tests pass, bundle builds | done 22 Dec 2026 (83/83 twice, 314 KiB) |
| 1 | Private beta on workers.dev | secrets, `wrangler deploy`, set `BASE_URL`, deploy again | ₹0 (Workers Free) | site opens behind the beta password, admin sign-in works, `/api/admin/readiness` loads | deployed 22 Dec 2026 to https://resumix.resumix-in.workers.dev; admin number not set yet |
| 2 | `app.resumix.in` | custom domain on the Worker (resumix.in DNS must be on Cloudflare), `BASE_URL` to `https://app.resumix.in` | ₹0 | https://app.resumix.in serves the app | blocked: app.resumix.in already has a DNS record; delete it in Cloudflare DNS, then `npm run cf:deploy` |
| 3 | WhatsApp live | Meta Cloud API (or Vezly) keys as secrets, templates approved, webhook `/webhooks/whatsapp`, `WHATSAPP_SEND_ENABLED=true`, `WA_DAILY_CAP_INR` | Meta per-message fees | "Hi" from a personal phone gets a reply, sign-in codes arrive on WhatsApp | |
| 4 | Payments live | Razorpay live keys, webhook `/webhooks/razorpay` | Razorpay fee per payment | ₹1 payment captured and refunded, `/api/admin/reconcile` empty | |
| 5 | AI on (optional) | `ANTHROPIC_API_KEY` secret, `AI_PROVIDER=anthropic`, `AI_DAILY_CAP_INR` | per use | screening gives AI reasons, spend stays under the cap | |
| 6 | Public launch | `PRIVATE_BETA=false`, Turnstile, go-live checklist in `docs/RUNBOOK.md` | ₹0 | readiness shows `ready: true`, backup point noted | |
| 7 | Build the backlog | QR and PDF cards, OCR, GST lookup API, voice interviews | dev time | each ships with tests | |

## 12-stage blueprint vs this repo

| Blueprint stage | In the repo now | Missing |
|---|---|---|
| 1 Vision and positioning | landing page `/` | |
| 2 Market and revenue | credits, packs Mini to Bulk, 18% GST, wallet ledger | subscriptions |
| 3 Candidate acquisition | WhatsApp intake, digital card `/c/<id>`, colleges | QR and scorecard image, commute matching |
| 4 Candidate experience | search, one-tap apply, slots, AI text interview and practice, export and delete | voice screening, PDF export |
| 5 SMB HR | AI job description, scam screening, ranked applicants, unlock, shortlist, slots, outcomes | voice-to-JD, Google Meet links |
| 6 Agency OS | agencies, bulk screen, partner payouts | white-label client portal |
| 7 Hiring engine | rule-based AI, Claude optional | multi-model router, embeddings search |
| 8 Agent workforce | 10+ agents with daily action and spend caps, approvals queue | |
| 9 Trust and verification | GSTIN check digit, Udyam number, human handoff, audit of money | GST lookup API, Turnstile |
| 10 Self-evolving infrastructure | | not built |
| 11 Scale | runs on the Cloudflare free plan | SEO pages, growth engine |
| 12 20-year vision | | not a build item |
