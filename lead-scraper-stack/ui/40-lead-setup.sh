#!/bin/sh
# Runs inside the ui container before nginx starts.
set -e
: "${UI_USER:?UI_USER is not set}"
: "${UI_PASSWORD:?UI_PASSWORD is not set}"

# Login for the search page
printf '%s:%s\n' "$UI_USER" "$(openssl passwd -apr1 "$UI_PASSWORD")" > /etc/nginx/.htpasswd

# Put your domains into the pages
HTML=/usr/share/nginx/html
sed -i "s#__API_HOST__#${API_DOMAIN:-api.example.com}#g" "$HTML/api.html"
sed -i "s#__LEADS_HOST__#${LEADS_DOMAIN:-leads.example.com}#g" "$HTML/index.html"
echo "lead-setup: login and domains configured"
