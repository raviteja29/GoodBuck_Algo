# Deploying on a DigitalOcean droplet

One server runs everything: the Node app (API, live engine, frontend), Caddy
(HTTPS), and the SQLite database. Its own IPv4 is whitelisted at Kite, so API
orders need no proxy.

- `setup.sh`: one-time setup (swap, Node 24, Caddy, app user, systemd units, nightly DB backup).
- `deploy.sh`: run by `goodbuck-deploy.timer` every 2 minutes; builds a new commit on `main` into `/opt/goodbuck/releases/<sha>` and switches `/opt/goodbuck/current` to it. Log: `/var/log/goodbuck-deploy.log`.
- Secrets: `/etc/goodbuck/env` (`KITE_API_KEY=…`, `KITE_API_SECRET=…`). Not in git.
- Database: `/var/lib/goodbuck/goodbuck.db`; backups in `/var/lib/goodbuck/backups`.

Useful commands:

    systemctl status goodbuck          # app
    journalctl -u goodbuck -f          # app logs
    tail -f /var/log/goodbuck-deploy.log
    systemctl start goodbuck-deploy    # deploy now instead of waiting
