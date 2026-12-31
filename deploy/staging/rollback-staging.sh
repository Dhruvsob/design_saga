#!/bin/sh
set -eu

repo_root=$(cd "$(dirname "$0")/../.." && pwd -P)
compose_file="$repo_root/deploy/staging/docker-compose.staging.yml"
env_file="$repo_root/deploy/staging/.env.staging"

if [ ! -f "$env_file" ]; then
  echo "Missing $env_file" >&2
  exit 1
fi

for svc in backend web; do
  if ! docker image inspect "design-saga-staging-${svc}:prev" >/dev/null 2>&1; then
    echo "No previous staging image tag found for ${svc} (design-saga-staging-${svc}:prev)" >&2
    exit 1
  fi
done

for svc in backend web; do
  docker tag "design-saga-staging-${svc}:prev" "design-saga-staging-${svc}:latest"
done

docker compose -f "$compose_file" --env-file "$env_file" up -d --no-deps --force-recreate backend web

attempt=0
until [ "$(docker inspect design-saga-staging-backend-1 --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || true)" = "healthy" ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo "Staging rollback backend did not become healthy" >&2
    exit 1
  fi
  sleep 2
done

echo "Staging rollback completed successfully."
