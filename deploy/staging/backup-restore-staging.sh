#!/bin/sh
set -eu
umask 077

repo_root=$(cd "$(dirname "$0")/../.." && pwd -P)
compose_file="$repo_root/deploy/staging/docker-compose.staging.yml"
env_file="$repo_root/deploy/staging/.env.staging"
backup_root=${STAGING_BACKUP_ROOT:-/opt/design-saga-staging-backups}
file_root="$repo_root/staging-data/files"

if [ ! -f "$env_file" ]; then
  echo "Missing $env_file" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

cmd=${1:-}
case "$cmd" in
  backup)
    mkdir -p "$backup_root"
    chmod 700 "$backup_root"
    ts=$(date -u +%Y%m%dT%H%M%SZ)
    dest="$backup_root/$ts"
    mkdir -p "$dest/file-storage"
    docker compose -f "$compose_file" --env-file "$env_file" exec -T postgres sh -lc \
      'pg_dump -U "$POSTGRES_USER" -Fc postgres' > "$dest/postgres.dump"
    test -s "$dest/postgres.dump"
    cp -a "$file_root"/. "$dest/file-storage"/
    (
      cd "$dest"
      sha256sum postgres.dump > SHA256SUMS
      find file-storage -type f -print0 | sort -z | xargs -0 -r sha256sum >> SHA256SUMS
      sha256sum -c SHA256SUMS >/dev/null
    )
    echo "Staging backup completed: $dest"
    ;;

  verify-restore)
    target=${2:-}
    if [ -z "$target" ] || [ ! -f "$target/postgres.dump" ]; then
      echo "Usage: $0 verify-restore <backup_dir>" >&2
      exit 2
    fi
    (cd "$target" && sha256sum -c SHA256SUMS >/dev/null)
    check_db="staging_restore_verify_tmp"
    docker compose -f "$compose_file" --env-file "$env_file" exec -T postgres sh -lc \
      "dropdb -U \"\$POSTGRES_USER\" --if-exists $check_db && createdb -U \"\$POSTGRES_USER\" $check_db"
    docker compose -f "$compose_file" --env-file "$env_file" exec -T postgres sh -lc \
      "pg_restore -U \"\$POSTGRES_USER\" -d $check_db --no-owner --exit-on-error" < "$target/postgres.dump"
    tables=$(docker compose -f "$compose_file" --env-file "$env_file" exec -T postgres sh -lc \
      "psql -U \"\$POSTGRES_USER\" -d $check_db -tAc \"SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema');\"")
    docker compose -f "$compose_file" --env-file "$env_file" exec -T postgres sh -lc \
      "dropdb -U \"\$POSTGRES_USER\" --if-exists $check_db"
    echo "Staging restore verified OK (restored tables: $(echo "$tables" | tr -d '[:space:]'))"
    ;;

  *)
    echo "Usage: $0 {backup|verify-restore <backup_dir>}" >&2
    exit 2
    ;;
esac
