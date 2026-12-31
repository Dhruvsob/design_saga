# Design Saga VPS Deployment

The application follows `https://github.com/Dhruvsob/design_saga.git` and stores
its data in **PostgreSQL 17** through **FerretDB 2.7.0** and the **DocumentDB 0.107.0**
extension. Only **Caddy** binds public ports `80`/`443` to terminate TLS; **Nginx**
(`web`), **FastAPI** (`backend`), **FerretDB**, and **PostgreSQL** stay on private
Docker Compose networks (the database network is `internal: true`).

## Update from GitHub

The Hostinger production checkout (`/opt/design-saga-git`) tracks the `production`
branch and uses guarded deployment scripts (`deploy/update-production.sh` /
`deploy/redeploy.sh`).

```bash
cd /opt/design-saga-git
git pull
```

The installed Git hooks call `deploy/redeploy.sh` after a successful merge or
rebase, which creates a verified backup, builds only changed services, runs
health checks, and automatically rolls back images if a health check fails.
Automatic deployment intentionally refuses changes to `docker-compose.yml` or
`deploy/Caddyfile`; review and apply infrastructure changes manually.

Do **not** force-reset `production` or overwrite `deploy/Caddyfile`.

## Manual verification & deployment

```bash
docker compose up -d --build
docker compose ps
curl -fsS https://gamaa.in/api/
```

Caddy serves `gamaa.in` and `www.gamaa.in`, redirects HTTP to HTTPS, sets HSTS
and security headers, and renews TLS certificates automatically. The DNS `A`
record for `gamaa.in` must point to the production host IP; `www` can be a
`CNAME` to `gamaa.in`.

## Isolated Staging Environment

For testing feature branches such as `feat/ffe-schedule` without touching
production data, storage, secrets, or `gamaa.in`, use the isolated staging kit
in [deploy/staging/STAGING_SETUP.md](deploy/staging/STAGING_SETUP.md) (targeting
`staging.gamaa.in` on a separate VPS).

## Backups, Restore Drills & Rollback

- Daily backup: `design-saga-backup.timer` → `deploy/backup.sh`
- Weekly isolated restore drill: `design-saga-restore-drill.timer` → `deploy/restore-drill.sh`
- 5-minute health monitor: `design-saga-monitor.timer` → `deploy/monitor.sh`
- Off-site encrypted copy (requires owner storage target): `deploy/offsite-backup.sh`
- Full recovery runbook: [docs/runbooks/DISASTER-RECOVERY.md](docs/runbooks/DISASTER-RECOVERY.md)

Keep `COOKIE_SECURE=true` in production. **Never run `docker compose down -v`**;
the `-v` option deletes both the PostgreSQL data volume and Caddy certificate
state.
