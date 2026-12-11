#!/usr/bin/env bash
# One-time setup of a Resumix private beta on a fresh Ubuntu 24.04 server (e.g. a Hostinger KVM VPS).
# Run from inside the unpacked resumix-app folder:
#   sudo bash deploy/setup.sh app.resumix.in 9198xxxxxxxx
# It installs Node and Caddy, runs the app as a locked-down service behind HTTPS,
# puts the whole site behind a beta password (WhatsApp and Razorpay webhooks stay open),
# turns on the firewall and schedules nightly database backups.
# WhatsApp sending, live payments and the Claude API all stay OFF.
set -euo pipefail

die() { echo "Error: $*" >&2; exit 1; }
DOMAIN="${1:-}"; ADMINS="${2:-}"
[[ -n "$DOMAIN" && -n "$ADMINS" ]] || die "usage: sudo bash deploy/setup.sh <domain> <admin phone(s), e.g. 9198xxxxxxxx>"
[[ $EUID -eq 0 ]] || die "run it with sudo"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || die "'$DOMAIN' doesn't look like a web address such as app.resumix.in"
[[ "$ADMINS" =~ ^[0-9]{11,15}(,[0-9]{11,15})*$ ]] || die "admin phones need the country code and digits only, e.g. 919812345678"
grep -q 'VERSION_ID="2[2-9]' /etc/os-release || echo "Warning: tested on Ubuntu 24.04; carrying on."

SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP=/opt/resumix; DATA=/var/lib/resumix; CONF=/etc/resumix; ENVF=$CONF/resumix.env
export DEBIAN_FRONTEND=noninteractive

# Stop before touching a server that already runs a website on ports 80 or 443.
BUSY=$(ss -ltnpH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -v caddy || true)
[[ -z "$BUSY" ]] || die "something else already uses port 80 or 443 on this server:
$BUSY
Use a fresh server, or tell Claude what runs here first."

echo "==> Packages"
apt-get update -q
apt-get install -y -q curl ca-certificates xz-utils ufw openssl gnupg debian-keyring debian-archive-keyring apt-transport-https

echo "==> Node.js 22 (official build, checksum verified)"
if ! /usr/local/bin/node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a===22&&b>=18||a>22?0:1)' 2>/dev/null; then
  case "$(uname -m)" in x86_64) ARCH=x64;; aarch64) ARCH=arm64;; *) die "unsupported CPU $(uname -m)";; esac
  TMP=$(mktemp -d)
  curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o "$TMP/SHASUMS256.txt"
  FILE=$(grep -oE "node-v22\.[0-9]+\.[0-9]+-linux-$ARCH\.tar\.xz" "$TMP/SHASUMS256.txt" | head -1)
  [[ -n "$FILE" ]] || die "couldn't find a Node 22 build for $ARCH"
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$FILE" -o "$TMP/$FILE"
  (cd "$TMP" && grep " $FILE\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /usr/local/lib/nodejs && mkdir -p /usr/local/lib/nodejs
  tar -xJf "$TMP/$FILE" -C /usr/local/lib/nodejs --strip-components=1
  ln -sf /usr/local/lib/nodejs/bin/node /usr/local/bin/node
  rm -rf "$TMP"
fi
node -v

echo "==> Caddy (HTTPS)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -y -q caddy
fi

echo "==> App files"
id resumix >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin resumix
mkdir -p "$DATA/backups" "$CONF"
rm -rf "$APP.new" && mkdir -p "$APP.new"
tar -C "$SRC" --exclude=./data --exclude=./.env --exclude='./*.db' -cf - . | tar -C "$APP.new" -xf -
rm -rf "$APP.old"; [[ -d "$APP" ]] && mv "$APP" "$APP.old"; mv "$APP.new" "$APP"
chown -R root:root "$APP"; chown -R resumix:resumix "$DATA"; chmod 750 "$DATA"

if [[ ! -f "$ENVF" ]]; then
  echo "==> Settings ($ENVF)"
  umask 077
  cat > "$ENVF" <<CONF
NODE_ENV=production
HOST=127.0.0.1
PORT=8787
BASE_URL=https://$DOMAIN
DATABASE_PATH=$DATA/resumix.db
SESSION_SECRET=$(openssl rand -hex 32)
ADMIN_PHONES=$ADMINS
PRIVATE_BETA=true

# WhatsApp stays in dry run until you add Meta keys AND set this to true.
WHATSAPP_SEND_ENABLED=false
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_ACCESS_TOKEN=
WHATSAPP_APP_SECRET=
WHATSAPP_VERIFY_TOKEN=$(openssl rand -hex 16)
WHATSAPP_DISPLAY_NUMBER=918248969287
WA_MAX_PER_HOUR=500
WA_DAILY_CAP_INR=1000

# Razorpay: test orders until live keys are added.
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=

# AI: rules is free. anthropic is billed per use and needs a key.
AI_PROVIDER=rules
ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=claude-opus-5-5
AI_DAILY_CAP_INR=500
CONF
  umask 022
  chown root:resumix "$ENVF"; chmod 640 "$ENVF"
else
  echo "==> Keeping existing settings in $ENVF"
fi

echo "==> Service, backups"
install -m 644 "$APP/deploy/resumix.service" "$APP/deploy/resumix-backup.service" "$APP/deploy/resumix-backup.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now resumix.service resumix-backup.timer
systemctl restart resumix.service

echo "==> Beta password and Caddy"
PASSFILE=$CONF/beta-password
if [[ ! -f "$PASSFILE" ]]; then
  (umask 077; openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | cut -c1-16 > "$PASSFILE")
fi
HASH=$(caddy hash-password --plaintext "$(cat "$PASSFILE")")
cat > /etc/caddy/Caddyfile <<CADDY
# Resumix private beta. Written by deploy/setup.sh.
$DOMAIN {
	encode zstd gzip
	# WhatsApp and Razorpay must reach their webhooks; they check their own signatures.
	@gated not path /webhooks/*
	basic_auth @gated {
		beta $HASH
	}
	reverse_proxy 127.0.0.1:8787
}
CADDY
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
systemctl enable caddy >/dev/null 2>&1 || true
systemctl reload caddy || systemctl restart caddy

echo "==> Firewall"
ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

echo "==> Health check"
for i in $(seq 1 20); do curl -fsS http://127.0.0.1:8787/api/health >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:8787/api/health >/dev/null || { journalctl -u resumix -n 40 --no-pager; die "the app didn't start"; }

cat <<DONE

Resumix is running.
  Open:      https://$DOMAIN   (the HTTPS certificate can take a minute the first time)
  Beta login: user "beta", password $(cat "$PASSFILE")
  Admin:     https://$DOMAIN/admin, sign in with $(echo "$ADMINS" | cut -d, -f1); the code shows on screen while WhatsApp is off.
  Settings:  $ENVF   (then: sudo systemctl restart resumix)
  Logs:      sudo journalctl -u resumix -f
  Backups:   $DATA/backups, every night at 3 AM India time
  Demo data: sudo -u resumix bash -c 'set -a; . $ENVF; cd $APP; node --disable-warning=ExperimentalWarning scripts/seed.ts'

Still OFF: WhatsApp sending, live payments, the Claude API.
DONE
