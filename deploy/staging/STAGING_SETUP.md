# Isolated Staging Deployment Setup — Design Saga FF&E

This directory provisions a **fully isolated staging stack** for `feat/ffe-schedule`
using the same database stack as production (**PostgreSQL 17 + DocumentDB 0.107.0 +
FerretDB 2.7.0**), while never touching production files, database, storage, secrets,
or `gamaa.in`.

## What Is Missing Before Deployment Can Run

1. **A separate staging VPS** (recommended: Ubuntu 24.04 LTS, 2 vCPU, 4 GB RAM,
   40 GB SSD, Docker Engine + Compose plugin, ports `80/tcp`, `443/tcp`, `443/udp`,
   and `22/tcp` open).
   - Do **not** deploy into `/opt/design-saga-git` or share the production Hostinger VPS
     `srv2020574` (`187.52.124.46`) without an explicit port/proxy isolation plan, as
     production already binds ports `80`/`443` for `gamaa.in`.
2. **DNS record:** Create an `A` record for `staging.gamaa.in` pointing to the new
   staging VPS public IPv4 address (and verify `dig +short staging.gamaa.in` resolves).
3. **Repository & SSH access:**
   - A read-only GitHub deploy key on the staging VPS (for `Dhruvsob/design_saga`).
   - SSH access from your operator machine (do not share production SSH keys or `.env`).
4. **Fresh staging secrets:** Generate unique credentials inside
   `deploy/staging/.env.staging` (never commit it and never copy production `.env`).

## Step-by-Step Deployment (on the new staging VPS)

```bash
# 1. Clone ONLY the feat/ffe-schedule branch into a dedicated staging path
sudo mkdir -p /opt/design-saga-staging
sudo chown "$USER:$USER" /opt/design-saga-staging
git clone --branch feat/ffe-schedule --single-branch \
  git@github.com:Dhruvsob/design_saga.git /opt/design-saga-staging
cd /opt/design-saga-staging

# 2. Configure isolated staging environment
cp deploy/staging/.env.staging.example deploy/staging/.env.staging
chmod 600 deploy/staging/.env.staging
# Edit STAGING_DOMAIN, STAGING_TLS_EMAIL, STAGING_SUPER_ADMIN_EMAILS, and generate:
#   STAGING_POSTGRES_PASSWORD: openssl rand -hex 20
#   STAGING_AUDIT_HMAC_KEY:    openssl rand -hex 40

# 3. Build, boot, verify health, and verify FF&E database indexes
chmod +x deploy/staging/*.sh
./deploy/staging/deploy-staging.sh
```

## Creating the Staging Admin Account Securely

Once `https://staging.gamaa.in` is live:
1. Open `https://staging.gamaa.in` and sign in / set password via the configured
   `STAGING_SUPER_ADMIN_EMAILS` bootstrap flow (or invite a dedicated staging tester
   account inside the workspace).
2. Create a sample-data-only tenant/project (never import production client data).
3. Verify `Projects → Work → FF&E Schedule` renders beside `Tasks`.

## Backup, Restore Verification & Rollback

```bash
# Take a verified staging backup (DB dump + uploaded files + SHA-256 sums)
./deploy/staging/backup-restore-staging.sh backup

# Test-restore into a throwaway database without touching live staging data
./deploy/staging/backup-restore-staging.sh verify-restore /opt/design-saga-staging-backups/<TIMESTAMP>

# Roll back backend & web images to the previous staging release
./deploy/staging/rollback-staging.sh
```

## Safety Guarantees

- Compose project name is `design-saga-staging` (isolated network + volumes + file path).
- Database name defaults to `design_saga_staging`; `deploy-staging.sh` refuses `design_saga`.
- Domain guard refuses `gamaa.in` and `www.gamaa.in`.
- Caddy adds `X-Robots-Tag: noindex, nofollow, noarchive` and automatic HTTPS.
- `ENABLE_SEED_DEMO` stays `false`.
- Never run `docker compose down -v` on a staging stack you want to keep.
