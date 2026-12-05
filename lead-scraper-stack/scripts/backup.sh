#!/bin/sh
# Backs up the scraper database (jobs, leads, scraper API keys) and the gateway
# data (your public API keys, owner-finder cache) into backups/<date>.tar.gz
# Run from the project folder:  sh scripts/backup.sh
set -e
cd "$(dirname "$0")/.."
STAMP=$(date +%Y-%m-%d_%H%M)
TMP=$(mktemp -d)
mkdir -p backups

echo "Dumping database..."
docker compose exec -T postgres pg_dump -U gmaps -d gmapssaas --clean --if-exists > "$TMP/db.sql"

echo "Copying gateway data..."
docker compose cp gateway:/data "$TMP/gateway-data"

tar -czf "backups/$STAMP.tar.gz" -C "$TMP" db.sql gateway-data
rm -rf "$TMP"
echo "Saved backups/$STAMP.tar.gz  (keep a copy OFF this server, plus your .env)"
