#!/bin/sh
# Backs up a stack that runs inside Coolify (run on the Coolify server over SSH).
# Usage:  sh backup-coolify.sh <coolify-service-uuid>
# The uuid is in the Coolify URL of the service, e.g. abc123def456ghi789jkl012
# Produces lead-backup-<date>.tar.gz that scripts/restore.sh can restore on a new server.
set -e
UUID="$1"
[ -n "$UUID" ] || { echo "Usage: $0 <coolify-service-uuid>"; exit 1; }
PG=$(docker ps -qf "name=postgres-$UUID" | head -1)
GW=$(docker ps -qf "name=gateway-$UUID" | head -1)
[ -n "$PG" ] || { echo "postgres container for $UUID not found"; exit 1; }
[ -n "$GW" ] || { echo "gateway container for $UUID not found"; exit 1; }
STAMP=$(date +%Y-%m-%d_%H%M)
TMP=$(mktemp -d)
echo "Dumping database..."
docker exec "$PG" pg_dump -U gmaps -d gmapssaas --clean --if-exists > "$TMP/db.sql"
echo "Copying gateway data..."
docker cp "$GW:/data" "$TMP/gateway-data"
tar -czf "lead-backup-$STAMP.tar.gz" -C "$TMP" db.sql gateway-data
rm -rf "$TMP"
echo "Saved lead-backup-$STAMP.tar.gz"
