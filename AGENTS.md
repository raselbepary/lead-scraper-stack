# AGENTS.md

Instructions for AI coding agents (Claude Code, Cursor, Codex, Copilot …) working on this repo. Humans: start with [README.md](README.md).

## What this is

A self-hosted lead generation stack run with Docker Compose: a Google Maps scraper (upstream gosom), an SMTP email verifier (upstream Reacher), and our own code: a search page (`ui/`) and an API/MCP gateway with an owner email finder (`gateway/`).

**Read [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) before changing anything.** It explains every service, route, data store and common task. The API contract is in [docs/API.md](docs/API.md).

## Map

| Path | What |
|---|---|
| `docker-compose.yml` | All services; every secret comes from `.env` |
| `docker-compose.caddy.yml`, `caddy/Caddyfile` | HTTPS proxy, plain VPS only (not Coolify) |
| `gateway/server.js` | REST API, MCP server, API keys, lead cleaning, verification |
| `gateway/owner.js` | Owner email finder; inserted into server.js at `//__OWNER__` at build time |
| `ui/index.html` | Search page (all JS inline, no build step) |
| `ui/api.html` | API keys page + docs (`/developers`) |
| `ui/default.conf.template` | nginx routes; adds secrets server-side |
| `ui/40-lead-setup.sh` | Builds the login file and fills in domains at container start |
| `scripts/` | `gen-secrets.sh`, `backup.sh`, `backup-coolify.sh`, `restore.sh` (run with `sh`) |
| `.github/workflows/mirror-images.yml` | Copies the pinned upstream images to `ghcr.io/raselbepary/...` |

## Rules

1. **Never commit secrets.** No `.env`, passwords, API keys, tokens or real customer data. `.env.example` holds placeholders only. This repo is public.
2. **No npm dependencies in the gateway.** Use Node 22 built-ins only (`http`, `https`, `crypto`, `dns`, `fs`, `fetch`).
3. **No build step for the UI.** Plain HTML/CSS/JS in one file per page. Keep the `__LEADS_HOST__` / `__API_HOST__` placeholders.
4. **Don't edit upstream code here.** Scraper and verifier versions are pinned by digest in `docker-compose.yml`. Upgrade deliberately: change the digest (and `MIGRATIONS_REF` for the scraper), then re-run the Mirror images workflow with the new digests.
5. **Keep docs in sync.** A new or changed endpoint or MCP tool must be updated in `docs/API.md`, the docs section of `ui/api.html`, and (if structural) `docs/HOW-IT-WORKS.md`.
6. **Respect the verifier budget.** Every SMTP check counts against `VERIFY_PER_MINUTE` / `VERIFY_PER_DAY` and the server IP's reputation. Prefer free checks (MX lookup, caches) before verifying.
7. **Data compatibility.** Never change how `/data/keys.json` (SHA-256 hashed keys) or `/data/owner-cache.json` are read in a way that breaks existing files. Never suggest changing `ENCRYPTION_KEY` / `HASHID_SALT` on an existing install.

## Check your work

```bash
# gateway: the build merges owner.js into server.js and runs node --check
docker compose build gateway

# compose file is valid with the example env
docker compose --env-file .env.example config -q

# run locally (needs real values in .env)
docker compose up -d --build && docker compose ps
```

## Live deployment

Production runs on Coolify and was deployed before this repo existed: its code is stored in chunked environment variables, not built from this repo (see section 10 of HOW-IT-WORKS.md). This repo is the source of truth. Don't change production unless the user asks, and copy any production change back here.
