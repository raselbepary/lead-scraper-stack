#!/bin/sh
# Prints fresh random values to paste into .env (fresh installs only).
# When moving an existing install, copy your OLD values instead.
hex() { openssl rand -hex "$1"; }
echo "POSTGRES_PASSWORD=$(hex 16)"
echo "ENCRYPTION_KEY=$(hex 32)"
echo "HASHID_SALT=$(hex 16)"
echo "ADMIN_TOKEN=$(hex 24)"
echo "REACHER_SECRET=$(hex 24)"
