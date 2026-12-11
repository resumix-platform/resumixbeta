# Resumix private beta on a Hostinger KVM VPS (alternative to Cloudflare)

A private beta on one Hostinger VPS: HTTPS, the whole site behind a beta password, the app restarting by itself, nightly database backups and a firewall. WhatsApp sending, live payments and the Claude API stay off.

## Which Hostinger plan

Resumix needs a **KVM VPS**. Hostinger's web and cloud hosting plans can run Node.js sites, but Hostinger says they don't support always-running background work, and the AI agents, reminders and WhatsApp queue run in the background all day.

- **Plan:** KVM 1 (1 vCPU, 4 GB memory, 50 GB disk) is plenty for the beta. Hostinger India lists it at ₹599 a month on a 24-month term, renewing at ₹999 a month, before GST (hostinger.com/in, Dec 11, 2026).
- **If your account already has a VPS:** use it only if it's empty. The setup stops by itself if another website is already running on it.

## Steps

1. **Get the VPS:** in hPanel, buy or open the KVM VPS. Pick the **India** location and the plain **Ubuntu 24.04** template (no control panel). Set a root password, and note the server's IP address on the VPS overview page.
2. **Point the address at it:** add an `A` record named `app` with the VPS IP. If resumix.in is with Hostinger, that's in hPanel under Domains, then DNS / Nameservers. Otherwise it's at whoever manages resumix.in's DNS.
3. **Copy the build up** from your computer, in Terminal on a Mac or PowerShell on Windows, from the folder with the file:
   ```
   scp resumix-app-beta.tar.gz root@VPS_IP:
   ```
4. **Run the setup** on the server, over `ssh root@VPS_IP` or hPanel's browser terminal:
   ```
   tar -xzf resumix-app-beta.tar.gz && cd resumix-app
   bash deploy/setup.sh app.resumix.in 91XXXXXXXXXX
   ```
   Use your own WhatsApp number with 91 in front. It takes about 3 minutes and ends by printing the site address and the beta password.
5. **Open** `https://app.resumix.in`, enter user `beta` and the password, then sign in at `/admin` with your number. The sign-in code shows on screen while WhatsApp sending is off.

If hPanel's VPS firewall is turned on, allow ports 22, 80 and 443 there too.

Share the beta password only with people you want testing. Anyone inside can sign in as any number while codes show on screen, so it's for a trusted group.

## Later

- **Demo data:** the setup prints the one-line command.
- **New build:** copy the new `.tar.gz` up, unpack it, and run `bash deploy/update.sh` from inside it. It backs up first and goes back to the old build if the new one doesn't start.
- **Settings:** `/etc/resumix/resumix.env`, then `systemctl restart resumix`.
- **Turning things on:** each is a setting in that file. WhatsApp needs Meta keys, approved templates and `WHATSAPP_SEND_ENABLED=true`, and its webhook is `https://app.resumix.in/webhooks/whatsapp` with the `WHATSAPP_VERIFY_TOKEN` from the file. Razorpay needs live keys and the webhook `https://app.resumix.in/webhooks/razorpay`. Claude needs `AI_PROVIDER=anthropic` and an API key, billed per use.
- **Opening it to the public:** only once WhatsApp sends the sign-in codes. Then remove `PRIVATE_BETA=true` and the `basic_auth` block in `/etc/caddy/Caddyfile`.
