#!/bin/sh
# Restores a backup made by backup.sh into a running stack.
# Usage:  sh scripts/restore.sh backups/2026-12-05_0300.tar.gz
# Your .env must contain the SAME ENCRYPTION_KEY and HASHID_SALT as the old server.
set -e
cd "$(dirname "$0")/.."
FILE="$1"
[ -f "$FILE" ] || { echo "Usage: $0 backups/<file>.tar.gz"; exit 1; }
TMP=$(mktemp -d)
tar -xzf "$FILE" -C "$TMP"

echo "Restoring database..."
docker compose exec -T postgres psql -q -U gmaps -d gmapssaas < "$TMP/db.sql"

echo "Restoring gateway data..."
docker compose cp "$TMP/gateway-data/." gateway:/data/
docker compose restart gateway server worker ui

rm -rf "$TMP"
echo "Restore finished."
