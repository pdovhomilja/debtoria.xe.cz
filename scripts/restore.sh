#!/usr/bin/env bash
# Restore one backup folder written by scripts/backup.sh into an EMPTY Postgres database and an EMPTY
# MinIO bucket (docs/15-backup-restore.md). Never point it at the live stack: it does not ask.
#   scripts/restore.sh <backup folder>
set -euo pipefail

src="${1:?backup folder}"
: "${DATABASE_URL:?}" "${MINIO_URL:?}" "${MINIO_ACCESS_KEY:?}" "${MINIO_SECRET_KEY:?}" "${MINIO_BUCKET:?}"
NETWORK="${BACKUP_NETWORK:-host}"
PG_IMAGE="${BACKUP_PG_IMAGE:-postgres:17.12}"
MC_IMAGE="${BACKUP_MC_IMAGE:-cgr.dev/chainguard/minio-client:latest}"
src="$(cd "$src" && pwd)"

(cd "$src" && shasum -a 256 -c --quiet SHA256SUMS)

docker run --rm -i --network "$NETWORK" -e DATABASE_URL "$PG_IMAGE" \
  sh -c 'pg_restore --no-owner --exit-on-error --dbname="${DATABASE_URL%%\?*}"' < "$src/db.dump"

mc() { docker run --rm --network "$NETWORK" -v "$src/objects:/backup:ro" \
  -e MC_HOST_dst="${MINIO_URL/:\/\//://$MINIO_ACCESS_KEY:$MINIO_SECRET_KEY@}" "$MC_IMAGE" "$@"; }
mc mb --ignore-existing "dst/$MINIO_BUCKET"
mc mirror --quiet /backup "dst/$MINIO_BUCKET"
echo "restored $src"
