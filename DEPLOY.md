# Resumix private beta on Cloudflare

The beta runs on **Cloudflare Workers + one Durable Object with SQLite**, on the free plan.

- `src/worker.ts` is the entry. The front worker checks the beta password, serves `public/` and
  hands `/api/*` and `/webhooks/*` to one Durable Object (`ResumixCore`, named `main`).
- That Durable Object owns the whole SQLite database and runs the same app code as the Node server
  (`src/db/do-sql.ts` adapts it). Its alarm runs the agent team every minute; a cron every 5 minutes
  only re-arms the alarm if it ever stops.
- Everything risky stays off: WhatsApp sending, Razorpay live payments and the Claude API.
  Sign-in codes show on screen while WhatsApp sending is off (`PRIVATE_BETA=true`).

Why not Firebase: Cloud Functions need the paid Blaze plan, and Firestore would mean rewriting the
SQL data layer. Why not D1: D1 is async, the app's wallet and agent code is synchronous SQLite; a
Durable Object gives synchronous SQLite with no rewrite.

## What you do (about 15 minutes)

You need Node 22+ on your computer and the project folder (`resumix-app-beta.tar.gz`).

1. Make a free Cloudflare account at dash.cloudflare.com (no card needed for the free plan).
2. In the project folder:
   ```bash
   npx wrangler login
   ```
3. Set the secrets (each command asks for the value):
   ```bash
   npx wrangler secret put SESSION_SECRET   # 48+ random characters: openssl rand -base64 36
   npx wrangler secret put BETA_PASSWORD    # the password testers type (user name: beta)
   npx wrangler secret put ADMIN_PHONES     # your number, e.g. 91XXXXXXXXXX (comma-separated for more)
   ```
4. Deploy:
   ```bash
   npx wrangler deploy
   ```
   It prints your address, like `https://resumix.<your-subdomain>.workers.dev`.
   Put that in `BASE_URL` in `wrangler.jsonc` and run `npx wrangler deploy` again.
5. Open the address, sign in with user `beta` and your password, then sign in with your admin number.
   The code shows on screen. `/admin` is the admin panel.

Optional: a custom domain such as `app.resumix.in`. If resumix.in's DNS is on Cloudflare, add it in
the dashboard under Workers & Pages > resumix > Settings > Domains & Routes, then update `BASE_URL`.

## Static files

The pages in `public/` are built into the Worker code (`src/assets.gen.ts`) instead of being uploaded as
Workers static assets. After changing anything in `public/`, run `npm run embed` (or deploy with
`npm run cf:deploy`, which does it for you). A test fails if the two are out of step.

## Try it locally first (optional)

```bash
cp .dev.vars.example .dev.vars   # fill in values
npx wrangler dev                 # http://localhost:8787
```

## Free plan limits (checked Dec 11, 2026)

| | Free | What it means for the beta |
|---|---|---|
| Worker requests | 100,000 a day | Plenty for a closed beta |
| Front worker CPU | 10 ms per request | Front only checks the password and routes, so it fits |
| Durable Object | 100,000 requests a day, 5 GB storage, 100,000 rows written a day | Agent ticks use about 1,440 requests a day |
| Cron triggers | 5 | We use 1 |

If you outgrow it, Workers Paid starts at $5 a month. Don't upgrade without deciding to.

## Backups

Durable Object SQLite keeps 30 days of point-in-time recovery, so you can roll the database back to
any minute in the last 30 days. See Cloudflare's Durable Objects docs ("Point-in-time recovery").

## Later, when you say yes

These stay off until you decide. Each is one `npx wrangler secret put` plus a var change:

- WhatsApp sending: `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`,
  `WHATSAPP_VERIFY_TOKEN` secrets, then `WHATSAPP_SEND_ENABLED` to `true`. Webhook URL:
  `<BASE_URL>/webhooks/whatsapp` (it skips the beta password so Meta can reach it).
- Razorpay: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.
- Claude for the agents: `ANTHROPIC_API_KEY` secret, then `AI_PROVIDER` to `anthropic`.
- Open to everyone: `PRIVATE_BETA` to `false` (only after WhatsApp sending is on, or nobody can sign in).

## Alternative

A Hostinger KVM VPS kit is in `deploy/` (`deploy/VPS.md`), if you ever want a server instead.
