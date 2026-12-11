# WhatsApp bot sprint 1 implementation plan

> For agentic workers: use superpowers:executing-plans. Spec: "Resumix WhatsApp bot backend spec" (Claude Doc).

**Goal:** Make the WhatsApp bot safe to switch on for the approved templates, and let employers work candidate cards from WhatsApp.

**Architecture:** Builds on `src/whatsapp/bot.ts` and `src/integrations/whatsapp.ts`. A template registry mirrors WhatsApp Manager; the outbox enforces the 24-hour window; taps carry stable action ids that every handler re-checks against the owner.

**Tech stack:** TypeScript on Node 22.18 (`node:sqlite`) and Cloudflare Workers + one SQLite Durable Object. No dependencies.

## Global constraints
- Never send live: `WHATSAPP_SEND_ENABLED` stays false until Vinoth says yes.
- Only the 22 templates in WhatsApp Manager exist. Pending ones go free-form inside 24 hours, else `held` / `template_pending`.
- Free-form replies outside 24 hours are `held` / `outside_24h_window`.
- Buttons: 3 max, 20 chars. Lists: 10 rows, 24-char titles.
- Never show the AI score to a job seeker. Never ask job seekers for money.

## Tasks (all done on branch feat/wa-bot-sprint1)
1. Template registry `src/whatsapp/templates.ts` (22 names, status, params, buttons) + `WA_TEMPLATES_APPROVED` override. Tests: registry, pending held/sent, approved, old names rejected.
2. Outbox: `windowOpen(phone)`, `sendNotice()` for marketing-filed notices, `buildPayload()` with button ids, lists and template quick-reply payloads. Tests: window, live payloads.
3. Inbound ids: `parseWebhook` returns `actionId` from `button_reply.id`, `list_reply.id`, `button.payload`.
4. `POST /webhooks/vezly` with `VEZLY_WEBHOOK_SECRET` (`?key=` or `X-Vezly-Key`), same handler and dedupe as Meta.
5. Migration 5: `wa_contacts` (handoff, misses), `applications.employer_skipped_at`.
6. Bot: role list (4 rows), prefilled texts, PERSON/AGENT/HUMAN, REPORT, PAY/FEE, fallback + 2-miss handoff, team reply ends handoff.
7. Employer cards `src/whatsapp/employer-cards.ts`: jobs list, cards list, open, skip, unlock quote/confirm (+ `resumix_card_unlocked`), book via 2-hour windows of 30-minute slots, `bookForCandidate`.
8. Callers moved to real template names and parameter orders (interview_booked, interview_reminder, new_applicants, result_selected/not_selected, new_job_match).

## Review focus
- Forged action ids from another account: covered by test.
- Double taps on unlock: never charged twice (covered).
- Template pending outside window: held, visible in admin outbox (covered).
- Employer whose first message is "Hire staff": routed, not greeted (covered).
- Slot window already past today: moves to tomorrow (`windowStart`).
