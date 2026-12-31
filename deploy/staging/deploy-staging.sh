#!/bin/sh
set -eu

repo_root=$(cd "$(dirname "$0")/../.." && pwd -P)
compose_file="$repo_root/deploy/staging/docker-compose.staging.yml"
env_file="$repo_root/deploy/staging/.env.staging"

case "$repo_root" in
  /opt/design-saga-git*|*/design-saga-prod*)
    echo "Refusing to run staging deploy inside a production checkout: $repo_root" >&2
    exit 1
    ;;
esac

if [ ! -f "$env_file" ]; then
  echo "Missing $env_file (copy from .env.staging.example and set fresh secrets)" >&2
  exit 1
fi

branch=$(git -C "$repo_root" branch --show-current)
if [ "$branch" != "feat/ffe-schedule" ]; then
  echo "Refusing: staging deploys only feat/ffe-schedule (current: $branch)" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

case "${STAGING_DOMAIN:-}" in
  ""|gamaa.in|www.gamaa.in)
    echo "Refusing invalid or production STAGING_DOMAIN: ${STAGING_DOMAIN:-<empty>}" >&2
    exit 1
    ;;
esac

case "${STAGING_DB_NAME:-}" in
  *staging*) ;;
  *)
    echo "Refusing: STAGING_DB_NAME must contain 'staging' (got: ${STAGING_DB_NAME:-<empty>})" >&2
    exit 1
    ;;
esac

case "${STAGING_POSTGRES_PASSWORD:-}" in
  ""|*REPLACE_WITH*)
    echo "Refusing: set a real STAGING_POSTGRES_PASSWORD in .env.staging" >&2
    exit 1
    ;;
esac

case "${STAGING_AUDIT_HMAC_KEY:-}" in
  ""|*REPLACE_WITH*)
    echo "Refusing: set a real STAGING_AUDIT_HMAC_KEY in .env.staging" >&2
    exit 1
    ;;
esac

if [ "${#STAGING_AUDIT_HMAC_KEY}" -lt 32 ]; then
  echo "Refusing: STAGING_AUDIT_HMAC_KEY must be at least 32 characters" >&2
  exit 1
fi

if [ "${STAGING_COOKIE_SECURE:-true}" != "true" ]; then
  echo "Refusing: STAGING_COOKIE_SECURE must remain true on HTTPS staging" >&2
  exit 1
fi

mkdir -p "$repo_root/staging-data/files"
chown 10001:10001 "$repo_root/staging-data/files" 2>/dev/null || true
chmod 700 "$repo_root/staging-data/files"

# Preserve previous release images for quick rollback
for svc in backend web; do
  img="design-saga-staging-${svc}:latest"
  if docker image inspect "$img" >/dev/null 2>&1; then
    docker tag "$img" "design-saga-staging-${svc}:prev"
  fi
done

docker compose -f "$compose_file" --env-file "$env_file" build --pull
docker compose -f "$compose_file" --env-file "$env_file" up -d

echo "Waiting for staging backend health..."
attempt=0
until [ "$(docker inspect design-saga-staging-backend-1 --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || true)" = "healthy" ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    docker compose -f "$compose_file" --env-file "$env_file" logs --tail 80 backend ferretdb postgres >&2 || true
    echo "Staging backend failed to become healthy" >&2
    exit 1
  fi
  sleep 2
done

# Verify FF&E indexes exist in the staging database
docker compose -f "$compose_file" --env-file "$env_file" exec -T backend python - <<'PY'
import asyncio, os
from motor.motor_asyncio import AsyncIOMotorClient

async def main():
    db = AsyncIOMotorClient(os.environ["MONGO_URL"])[os.environ["DB_NAME"]]
    required = ("ffe_areas", "ffe_categories", "ffe_items", "ffe_settings")
    for coll in required:
        info = await db[coll].index_information()
        print(f"{coll}: {sorted(info.keys())}")
        assert len(info) >= 2, f"Missing expected indexes on {coll}"
    settings_idx = await db.ffe_settings.index_information()
    assert "ffe_settings_org_project_unique" in settings_idx

asyncio.run(main())
PY

docker compose -f "$compose_file" --env-file "$env_file" exec -T web wget -qO- http://127.0.0.1/ >/dev/null
docker compose -f "$compose_file" --env-file "$env_file" exec -T backend python -c \
  "import http.client; c=http.client.HTTPConnection('127.0.0.1', 8000, timeout=5); c.request('GET', '/api/auth/me'); r=c.getresponse(); assert r.status == 401, r.status"

echo "Staging deployment healthy. Verify external HTTPS:"
echo "  curl -fsS https://${STAGING_DOMAIN}/api/"
echo "  Open https://${STAGING_DOMAIN}"
