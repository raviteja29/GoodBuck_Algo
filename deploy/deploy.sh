#!/usr/bin/env bash
# Pull-based deploy: when GitHub main has a new commit, build it into a new
# release folder and switch to it. The running version keeps serving until the
# new one has built; a failed build changes nothing. Runs from a systemd timer.
set -euo pipefail
REPO=https://github.com/raviteja29/GoodBuck_Algo.git
BASE=/opt/goodbuck
LOG=/var/log/goodbuck-deploy.log
exec >>"$LOG" 2>&1

latest=$(git ls-remote "$REPO" refs/heads/main | cut -f1)
current=$(cat "$BASE/current/.release" 2>/dev/null || true)
[ -n "$latest" ] && [ "$latest" != "$current" ] || exit 0

echo "== $(date -Is) deploying ${latest:0:7} (was ${current:0:7})"
rel="$BASE/releases/${latest:0:12}"
rm -rf "$rel"
git clone --quiet --depth 1 --branch main "$REPO" "$rel"
cd "$rel"
[ "$(git rev-parse HEAD)" = "$latest" ] || { echo "main moved during clone; next run"; rm -rf "$rel"; exit 0; }
chown -R goodbuck:goodbuck "$rel"
# Same steps as Render: root deps (postinstall installs the backend), then the frontend build.
sudo -u goodbuck -H bash -c 'npm ci --no-audit --no-fund && npx vite build'
echo "$latest" > "$rel/.release"
ln -sfn "$rel" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current"
# /etc/goodbuck/hold: build only, don't (re)start (e.g. while Render still runs; two servers would
# poll the same Telegram bot and run the same strategies).
if [ -f /etc/goodbuck/hold ]; then echo "== $(date -Is) built ${latest:0:7}; on hold, not started"; exit 0; fi
systemctl restart goodbuck
echo "== $(date -Is) live: ${latest:0:7}"
# Keep the last 3 releases.
ls -1dt "$BASE"/releases/* | tail -n +4 | xargs -r rm -rf
