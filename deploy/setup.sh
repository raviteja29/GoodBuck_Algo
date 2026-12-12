#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 droplet for GoodBuck Algo.
# Run as root:  bash setup.sh
set -euo pipefail

# 1 GB swap: headroom for builds and the instrument list on a 1 GB droplet.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  sysctl -w vm.swappiness=10 && echo 'vm.swappiness=10' > /etc/sysctl.d/99-goodbuck.conf
fi

# Node 24 (same major as Render) and Caddy.
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg git debian-keyring debian-archive-keyring apt-transport-https sqlite3
if ! node -v 2>/dev/null | grep -q '^v24'; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -q nodejs
fi
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -y -q caddy
fi

# App user, folders, secrets file (filled in by hand; never in git).
id goodbuck >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin goodbuck
install -d -o goodbuck -g goodbuck /opt/goodbuck /opt/goodbuck/releases /var/lib/goodbuck
install -d -m 750 -o root -g goodbuck /etc/goodbuck
[ -f /etc/goodbuck/env ] || install -m 640 -o root -g goodbuck /dev/null /etc/goodbuck/env
touch /var/log/goodbuck-deploy.log

here=$(cd "$(dirname "$0")" && pwd)
install -m 755 "$here/deploy.sh" /opt/goodbuck/deploy.sh
install -m 644 "$here/goodbuck.service" "$here/goodbuck-deploy.service" "$here/goodbuck-deploy.timer" /etc/systemd/system/
install -m 644 "$here/Caddyfile" /etc/caddy/Caddyfile

# Nightly database backup (kept 14 days), consistent while the app runs.
cat > /etc/cron.daily/goodbuck-backup <<'CRON'
#!/bin/sh
d=/var/lib/goodbuck/backups; mkdir -p "$d"
sqlite3 /var/lib/goodbuck/goodbuck.db "VACUUM INTO '$d/goodbuck-$(date +%F).db'"
find "$d" -name 'goodbuck-*.db' -mtime +14 -delete
CRON
chmod 755 /etc/cron.daily/goodbuck-backup

systemctl daemon-reload
systemctl enable goodbuck goodbuck-deploy.timer
systemctl reload caddy || systemctl restart caddy
echo "Setup done. Next: fill /etc/goodbuck/env, then run /opt/goodbuck/deploy.sh"
