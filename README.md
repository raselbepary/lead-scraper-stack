# Lead Scraper

Self-hosted lead generation stack:

- **Google Maps scraper** ([gosom/google-maps-scraper](https://github.com/gosom/google-maps-scraper) SaaS edition): searches, jobs, emails from websites
- **Email verifier** ([Reacher](https://github.com/reacherhq/check-if-email-exists)): checks mailboxes over SMTP
- **Search page** (`ui/`): run searches, download cleaned + verified CSVs, verify a CSV file, find owner emails, API keys & docs
- **Gateway** (`gateway/`): public REST API, MCP server for Claude / Cursor / n8n, API keys, owner email finder

| Service | Domain (from `.env`) | What it is |
|---|---|---|
| `ui` | `SCRAPE_DOMAIN` | Search page (login: `UI_USER` / `UI_PASSWORD`) |
| `gateway` | `API_DOMAIN` | REST API + MCP (`/v1/...`, `/mcp`) |
| `server` | `LEADS_DOMAIN` | Scraper admin panel (login: `ADMIN_USER` / `ADMIN_PASSWORD`) |
| `worker`, `reacher`, `postgres` | none | Internal |

API and MCP docs: [docs/API.md](docs/API.md). How everything works (architecture, data, common tasks, troubleshooting): [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md). AI agents: see [AGENTS.md](AGENTS.md).

---

## Requirements

- A VPS with **4 GB RAM or more** (2 vCPU recommended), Ubuntu 22.04/24.04
- **Outbound port 25 open.** The email verifier talks to mail servers on port 25. Many providers block it by default (DigitalOcean, AWS, GCP, Vultr until you ask). Hetzner, OVH and Contabo usually allow it or open it on request.
- Three domains/subdomains with DNS **A records pointing at the VPS IP**

---

## Option A: Plain VPS (Docker + automatic HTTPS)

```bash
# 1. Install Docker
curl -fsSL https://get.docker.com | sh

# 2. Get the code
git clone https://github.com/raselbepary/lead-scraper-stack.git
cd lead-scraper-stack

# 3. Settings
cp .env.example .env
sh scripts/gen-secrets.sh        # paste these into .env (fresh install only)
nano .env                       # domains, logins, verifier domain

# 4. Start everything
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d --build
```

Caddy gets HTTPS certificates for your three domains automatically (takes a minute after DNS points at the server).

**Fresh install only: connect the search page to the scraper**
1. Open `https://LEADS_DOMAIN` and log in with `ADMIN_USER` / `ADMIN_PASSWORD`.
2. Create an API key there (starts with `gms_`).
3. Put it in `.env` as `MAPS_API_KEY=...` and run the start command again.

## Option B: Coolify

1. In Coolify: **New resource → Docker Compose** (from this GitHub repo, or paste `docker-compose.yml`).
2. Add every variable from `.env.example` in the resource's **Environment Variables**.
3. Set domains: `ui` → `https://SCRAPE_DOMAIN`, `gateway` → `https://API_DOMAIN`, `server` → `https://LEADS_DOMAIN` (reacher optional, keep it private).
4. Deploy. Then do the `MAPS_API_KEY` step above (fresh install only).

Do not use `docker-compose.caddy.yml` with Coolify (Coolify has its own proxy).

---

## Moving to a new server (keep all data)

On the **old** server:
```bash
sh scripts/backup.sh            # creates backups/<date>.tar.gz
```
Copy that file **and your `.env`** somewhere safe (your computer, Google Drive).

On the **new** server: follow Option A or B **using your old `.env` unchanged**, then:
```bash
sh scripts/restore.sh backups/<date>.tar.gz
```
Point the DNS records at the new IP. Your jobs, leads, scraper API key and public API keys all come back.

> `ENCRYPTION_KEY` and `HASHID_SALT` must stay the same as the old server, or the restored data won't work.

Run `sh scripts/backup.sh` regularly (e.g. a daily cron job) and keep copies off the server:
```bash
0 3 * * * cd /root/lead-scraper-stack && sh scripts/backup.sh >/dev/null 2>&1
```

---

## Pinned versions and your own copies

This stack uses two open-source projects. Each is pinned to the exact version that was tested, so a redeploy never pulls in surprise updates:

| Part | Original | Your fork | Pinned to |
|---|---|---|---|
| Google Maps scraper | [gosom/google-maps-scraper](https://github.com/gosom/google-maps-scraper) | [raselbepary/google-maps-scraper](https://github.com/raselbepary/google-maps-scraper) | v1.30.1 (`a53d666`), image digest `sha256:96bc6430...` |
| Email verifier | [reacherhq/check-if-email-exists](https://github.com/reacherhq/check-if-email-exists) | [raselbepary/check-if-email-exists](https://github.com/raselbepary/check-if-email-exists) | image digest `sha256:6f05f029...` (built 2026-10-05) |

The database setup step already builds from your fork.

**Keep your own copy of the images** (do this once): in this repo open **Actions -> Mirror images -> Run workflow**. It copies both images to your GitHub packages (`ghcr.io/raselbepary/...`). If the originals ever disappear, set `SCRAPER_IMAGE` and `REACHER_IMAGE` in `.env` to your copies (see `.env.example`). If the packages are private, run `docker login ghcr.io` on the server first, or make them public under your GitHub profile -> Packages -> package settings.

**Upgrading on purpose:** change the digests in `docker-compose.yml` (or the `.env` overrides), deploy on a test server first, then commit.

## Useful commands

```bash
docker compose ps                      # status
docker compose logs -f gateway         # logs of one service
docker compose pull && docker compose up -d --build   # re-pull pinned images, rebuild
docker compose up -d ui                # apply changed .env values (restart does not)
```

## Project layout

```
docker-compose.yml        all services (secrets come from .env)
docker-compose.caddy.yml  HTTPS reverse proxy for a plain VPS
caddy/Caddyfile
gateway/                  REST API + MCP + API keys + owner finder (Node 22, no dependencies)
ui/                       search page, CSV tools, developers page (nginx)
scripts/                  gen-secrets.sh, backup.sh, restore.sh
docs/API.md               API & MCP documentation
docs/HOW-IT-WORKS.md      architecture, data, tasks, troubleshooting
AGENTS.md, CLAUDE.md      instructions for AI coding agents
```

## Security notes

- Never commit `.env`. It is in `.gitignore`.
- If the repo is public, nothing in it is secret; all passwords live in `.env`.
- The `?key=` MCP URL contains your API key. Treat it like a password.
