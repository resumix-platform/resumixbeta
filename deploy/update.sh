#!/usr/bin/env bash
# Install a newer Resumix build on the server. Run from inside the new unpacked folder:
#   sudo bash deploy/update.sh
# Backs up the database first, keeps settings, and rolls back if the new build doesn't start.
set -euo pipefail
die() { echo "Error: $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "run it with sudo"
SRC="$(cd "$(dirname "$0")/.." && pwd)"; APP=/opt/resumix; ENVF=/etc/resumix/resumix.env
[[ -f "$ENVF" ]] || die "no server settings found; run deploy/setup.sh first"

echo "==> Backup"
sudo -u resumix bash -c "set -a; . $ENVF; cd $APP && node --disable-warning=ExperimentalWarning scripts/backup.ts /var/lib/resumix/backups"

echo "==> New files"
rm -rf "$APP.new" && mkdir -p "$APP.new"
tar -C "$SRC" --exclude=./data --exclude=./.env --exclude='./*.db' -cf - . | tar -C "$APP.new" -xf -
chown -R root:root "$APP.new"
rm -rf "$APP.old"; mv "$APP" "$APP.old"; mv "$APP.new" "$APP"
install -m 644 "$APP/deploy/resumix.service" "$APP/deploy/resumix-backup.service" "$APP/deploy/resumix-backup.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl restart resumix

for i in $(seq 1 20); do curl -fsS http://127.0.0.1:8787/api/health >/dev/null 2>&1 && { echo "Updated and running."; exit 0; }; sleep 1; done
echo "The new build didn't start, so the old one is back." >&2
journalctl -u resumix -n 40 --no-pager >&2
rm -rf "$APP.failed"; mv "$APP" "$APP.failed"; mv "$APP.old" "$APP"; systemctl restart resumix
exit 1
