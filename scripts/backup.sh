#!/usr/bin/env bash
# Postgres + MinIO backup (E06, docs/15-backup-restore.md). Writes one dated folder:
#   $BACKUP_DIR/<UTC timestamp>/db.dump       pg_dump custom format
#   $BACKUP_DIR/<UTC timestamp>/objects/      every object of $MINIO_BUCKET
#   $BACKUP_DIR/<UTC timestamp>/SHA256SUMS
# Tools run in throwaway containers, so the host needs only Docker. BACKUP_NETWORK is the Docker network
# that reaches Postgres and MinIO (the compose network in Coolify; "host" for published ports).
set -euo pipefail

: "${DATABASE_URL:?}" "${MINIO_URL:?}" "${MINIO_ACCESS_KEY:?}" "${MINIO_SECRET_KEY:?}" "${MINIO_BUCKET:?}" "${BACKUP_DIR:?}"
NETWORK="${BACKUP_NETWORK:-host}"
PG_IMAGE="${BACKUP_PG_IMAGE:-postgres:17.12}"
MC_IMAGE="${BACKUP_MC_IMAGE:-cgr.dev/chainguard/minio-client:latest}"

out="$BACKUP_DIR/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$out/objects"

docker run --rm --network "$NETWORK" -e DATABASE_URL "$PG_IMAGE" \
  sh -c 'pg_dump --format=custom --no-owner --dbname="${DATABASE_URL%%\?*}"' > "$out/db.dump"

docker run --rm --network "$NETWORK" -v "$out/objects:/backup" \
  -e MC_HOST_src="${MINIO_URL/:\/\//://$MINIO_ACCESS_KEY:$MINIO_SECRET_KEY@}" \
  "$MC_IMAGE" mirror --quiet "src/$MINIO_BUCKET" /backup

(cd "$out" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS)
echo "$out"
