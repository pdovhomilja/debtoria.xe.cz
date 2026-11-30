# 15 — Backup and restore (Postgres + MinIO)

> Purpose: how the database and the document store are backed up, how a backup is restored, and the
> record of every restore drill (E06). Code: `scripts/backup.sh`, `scripts/restore.sh`.

## 1. What a backup holds

`scripts/backup.sh` writes one folder per run, `$BACKUP_DIR/<UTC timestamp>/`:

| File | Content |
|---|---|
| `db.dump` | `pg_dump --format=custom --no-owner` of the whole app database (tables, triggers, `_prisma_migrations`) |
| `objects/` | every object of the MinIO bucket (`mc mirror`), same keys |
| `SHA256SUMS` | hash of every file above; `restore.sh` refuses a folder that does not match |

Both tools run in throwaway containers (`postgres:17.12`, `cgr.dev/chainguard/minio-client`), so the host
needs only Docker. The database and the bucket are read, never changed.

## 2. Configuration (env only)

| Variable | Example | Notes |
|---|---|---|
| `DATABASE_URL` | `postgresql://<user>:<password>@postgres:5432/<db>` | Host name as seen from `BACKUP_NETWORK`. A `?schema=` suffix is dropped. |
| `MINIO_URL` | `http://minio:9000` | |
| `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET` | same values as the app | |
| `BACKUP_DIR` | `/srv/backups/debtoria` | On a disk that is not the Docker volume disk. |
| `BACKUP_NETWORK` | the stack's compose network (`docker network ls`) | Default `host` (published ports). Postgres and MinIO are not published in `docker-compose.prod.yaml`, so production needs the compose network. |

Values live on the server (Coolify), never in the repo.

## 3. The job

Daily, on the Docker host of the production stack, as a Coolify scheduled task or a cron line:

```cron
15 3 * * *  cd /path/to/debtoria && scripts/backup.sh >> /var/log/debtoria-backup.log 2>&1
```

Then, in order of importance:

- [ ] Copy each new folder **off the box** (second host or truenas), encrypted (e.g. `restic` or `age`).
      A backup on the same disk as the volumes does not survive losing that disk.
- [ ] Keep 14 daily + 8 weekly folders; delete older ones only after the off-box copy is confirmed.
- [ ] Alert when the newest folder is older than 26 hours.
- [ ] Run a backup by hand **before every `prisma migrate deploy`** in production (docs/11 §5).

Coolify's own Postgres backups (database resource → Backups) can replace the `pg_dump` half; MinIO
still needs `mc mirror`. Whichever runs, restore it once with section 4 before relying on it.

## 4. Restore

Restore goes into an **empty** database and an **empty** bucket, never over the live stack:

```bash
# fresh Postgres + MinIO (a test VM, or a second compose project), empty database created
DATABASE_URL=postgresql://postgres:<pw>@<pg>:5432/restore_test \
MINIO_URL=http://<minio>:9000 MINIO_ACCESS_KEY=… MINIO_SECRET_KEY=… MINIO_BUCKET=documents \
BACKUP_NETWORK=<network> \
scripts/restore.sh /srv/backups/debtoria/<timestamp>
```

Check after a restore:

1. `prisma migrate status` against the restored database → "Database schema is up to date".
2. Row counts of `Case`, `DocumentVersion`, `Dispatch`, `AuditLog` equal the source at backup time.
3. The audit trigger still guards the log: `DELETE FROM "AuditLog"` fails with `audit_log_append_only`.
4. Pick 3 `DocumentVersion` rows: the object at `objectKey` exists and its SHA-256 equals `sha256`.
5. Start the app against the restored stack and open one case card and one document.

To bring a restored copy into service, point the app's `DATABASE_URL` / `MINIO_*` at it (Coolify env)
and redeploy. That step is a production change: Pavel decides it.

## 5. Restore drills

| Date | Where | Source | Result | By |
|---|---|---|---|---|
| 2026-11-30 | Mac, throwaway Docker network (`postgres:17.12` + Chainguard MinIO, source and target stacks) | test DB after `tests/int/dispatch.test.ts` (all migrations, 360 audit rows) + 2 objects (195 KB) | content hash of every public table equal source ↔ restore; 8 triggers present, `AuditLog` delete refused; `prisma migrate status` up to date; object SHA-256 equal | Chopper (E06) |
| _open_ | test VM 109 (prox5) | a production backup | _not run yet_: Pavel or Jarvis, then add the row here | |
