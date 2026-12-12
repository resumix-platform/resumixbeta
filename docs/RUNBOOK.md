# Resumix runbook

For the founder and anyone on call. Admin panel: `/admin`. Every admin route needs a phone in `ADMIN_PHONES`.

## Every morning (5 minutes)

1. Open `GET /api/admin/readiness`. Anything with `ok: false` that you did not expect is today's first job.
2. Open `GET /api/admin/overview`: approvals pending, tickets open, alerts, WhatsApp and AI spend today.
3. Clear the approvals queue (`/api/admin/approvals`): business verifications, refunds over the limit, outreach sends, partner payouts, failed agent tasks.
4. Check held messages (`GET /api/admin/messages/held`). See below.
5. `GET /api/admin/reconcile` must return an empty list. If not, stop selling credits and see "Credits do not add up".

## Held messages

A message is held when it cannot go yet. The bot never drops it on its own.

| Reason | What it means | What happens |
|---|---|---|
| `template_pending` | Meta has not approved the template yet, and the person has not written in 24 hours | Goes as a normal reply the next time they write (within 24 hours of being held). When Meta approves the template: add its name to `WA_TEMPLATES_APPROVED`, redeploy, then `POST /api/admin/messages/held/release {"template": "<name>"}`. Messages older than 3 days are marked `expired`. |
| `outside_24h_window` | A free-form reply to someone who has not written in 24 hours | Goes the next time they write. Older than 24 hours: `expired`, because times and slots may have passed. |

Marketing templates released this way still need the person's marketing consent; without it they become `blocked`.

## Failed sends

- Network errors, 429 and 5xx from Meta are retried after 1, 5 and 30 minutes. After the 4th failure the message is `failed` and a warn alert is raised.
- Any other 4xx fails at once (bad number, template mismatch, token problem). Read the `error` on the message.
- To retry one failed message: `POST /api/admin/messages/:id/retry`.
- Many failures at once usually means the access token expired. Make a new system user token in Meta Business, update `WHATSAPP_ACCESS_TOKEN`, redeploy, then retry.

## Spend caps

- WhatsApp: `WA_DAILY_CAP_INR` (default ₹1,000). When reached, sending stops for the IST day with a critical alert. Raise it only on purpose.
- Per number: `WA_MAX_PER_HOUR` (default 500).
- AI: `AI_DAILY_CAP_INR` (default ₹500).

## Refunds

- Screens that fail are released automatically (never charged).
- Small refunds: `POST /api/admin/reservations/:id/refund`. Over the approval limit they go to the approvals queue.
- Money refunds go through the Razorpay dashboard. Credits and money are separate: refund the money there, and take back the credits with a negative adjustment only if they were not used.

## Partner payouts (first of the month)

1. `POST /api/admin/payouts/run {"period": "YYYY-MM"}` for the month that just ended.
2. Each partner gets one `partner_payout` approval with the amount (share of captured payments, net of GST, from the orgs they referred).
3. Approve, then pay the partner yourself by bank transfer. The bot only tells them the amount; it never moves money.

## Bulk screens

A bulk screen finishes when every resume is done or failed. A resume that fails twice goes to the approvals queue as a failed task. Approve to try again; reject to release its 5 credits and finish the batch. The agency gets the report either way.

## Incidents

| Symptom | First check | Fix |
|---|---|---|
| Bot does not answer | Webhook deliveries in Meta (or Vezly) and the worker logs | Signature errors: check `WHATSAPP_APP_SECRET` or `VEZLY_WEBHOOK_SECRET`. |
| Messages stuck `queued` | Quiet hours (9 PM to 8 AM IST) hold proactive templates | Normal. They go at 8 AM. |
| Payment taken, no credits | `GET /api/admin/payments`, Razorpay webhook log | `POST /api/admin/payments/:orderId/mark-paid` after checking the payment in Razorpay. |
| Credits do not add up | `GET /api/admin/reconcile` | Stop selling, export the wallet history, fix with an adjustment, write down why. |
| Agent stuck in `needs_human` | `GET /api/admin/agents` and the approvals queue | Decide the failed task approval. |
| Abuse or spam from a number | `/api/admin/users` | `POST /api/admin/users/:id/status {"status": "banned"}` |

## Go-live checklist (needs the founder's yes for each)

1. `GET /api/admin/readiness` shows `ready: true`.
2. All templates the bot uses are approved, or you accept that pending ones only go as replies.
3. Razorpay live keys and webhook secret set; one ₹1 test payment captured and refunded.
4. `PRIVATE_BETA` off, sign-in codes go by WhatsApp, not on screen.
5. `WHATSAPP_SEND_ENABLED=true` with the token and phone number id.
6. Send yourself "Hi" from a personal phone; walk through job seeker and employer flows.
7. Take a backup (see DEPLOY.md), then announce.

## Rollback

- Fastest: set `WHATSAPP_SEND_ENABLED=false` and redeploy. The bot keeps working in dry run; nothing goes out.
- Code: redeploy the previous version from the Cloudflare dashboard (Deployments, roll back).
- Database migrations only add tables and columns, so the previous code still runs on the newer database.

## Load test

`node --disable-warning=ExperimentalWarning scripts/load-test.ts 1000` signs up 1,000 job seekers in dry run on an in-memory database and prints time per message and the slowest 5%.
