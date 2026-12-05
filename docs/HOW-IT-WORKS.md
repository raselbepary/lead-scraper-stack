# How it works

This guide explains how the Lead Scraper stack fits together, what every part does, where data lives, and how to change, deploy, back up and debug it. It is written for both people and AI agents.

- Setup and moving servers: [README.md](../README.md)
- API and MCP reference: [API.md](API.md)
- Quick rules for AI agents: [AGENTS.md](../AGENTS.md)

---

## 1. The big picture

```
                    Internet (HTTPS via Caddy or Coolify's proxy)
          ┌───────────────────────┬─────────────────────────┬──────────────────────┐
          │                       │                         │                      │
   SCRAPE_DOMAIN            API_DOMAIN                LEADS_DOMAIN       (reacher: internal)
          │                       │                         │
   ┌──────▼──────┐         ┌──────▼──────┐           ┌──────▼──────┐
   │     ui      │──/gw/──▶│   gateway   │──────────▶│   server    │◀──── worker
   │ nginx +     │─/manage/▶│ Node 22     │  /api/v1  │ gosom SaaS  │  (runs scrape jobs,
   │ static HTML │          │ REST + MCP  │           │ web + API   │   headless browser)
   └──┬──────┬───┘         └──────┬──────┘           └──────┬──────┘
      │      │                    │                         │
      │      └──/api/─────────────┼────────────────────────▶│
      │                           │                         │
      └──/verify──▶┌──────────────▼┐                 ┌──────▼──────┐
                   │    reacher    │                 │  postgres   │
                   │ email verifier│                 │  (jobs,     │
                   │ (SMTP, port 25)│                │   leads)    │
                   └───────────────┘                 └─────────────┘
```

| Service | Image / build | Port | Public? | Job |
|---|---|---|---|---|
| `postgres` | `postgres:18-alpine` | 5432 | no | Scraper database: users, API keys, jobs, results |
| `migrate` | `golang:1.27-alpine` | none | no | One-off: creates/updates database tables, then exits |
| `create-admin` | gosom image | none | no | One-off: creates the scraper admin login (fails harmlessly if it exists) |
| `server` | gosom image, `serve` | 8080 | `LEADS_DOMAIN` | Scraper web app + REST API (`/api/v1/...`) |
| `worker` | gosom image, `worker` | none | no | Picks queued jobs from postgres and scrapes Google Maps |
| `reacher` | Reacher image | 8080 | no (optional) | Checks whether a mailbox exists by talking SMTP to the mail server |
| `gateway` | `./gateway` (Node 22) | 3000 | `API_DOMAIN` | Public REST API, MCP server, API keys, owner email finder |
| `ui` | `./ui` (nginx) | 80 | `SCRAPE_DOMAIN` | Search page, CSV tools, API keys & docs page |
| `caddy` | `caddy:2-alpine` | 80/443 | yes | Plain VPS only: HTTPS for the three domains |

Start order: `postgres` (healthy) → `migrate` (completes) → `create-admin`, `server`, `worker`. `gateway`, `reacher` and `ui` start in parallel.

---

## 2. What's ours and what's upstream

| Part | Owner | Where |
|---|---|---|
| Google Maps scraper (`server`, `worker`, `create-admin`, `migrate`) | [gosom/google-maps-scraper](https://github.com/gosom/google-maps-scraper), MIT | Fork: `raselbepary/google-maps-scraper`, image mirror `ghcr.io/raselbepary/google-maps-scraper-saas:v1.30.1` |
| Email verifier (`reacher`) | [reacherhq/check-if-email-exists](https://github.com/reacherhq/check-if-email-exists) | Fork: `raselbepary/check-if-email-exists`, image mirror `ghcr.io/raselbepary/reacher-backend:2026-10-05` |
| `gateway/`, `ui/`, `scripts/`, compose files, docs | This repo | Here |

Upstream versions are **pinned by digest** in `docker-compose.yml` and can be overridden in `.env` (`SCRAPER_IMAGE`, `REACHER_IMAGE`, `MIGRATIONS_REPO`, `MIGRATIONS_REF`). The `migrate` step builds the database code from the fork at commit `a53d666` (= v1.30.1) through a Go `replace` directive. The **Mirror images** GitHub Action (`.github/workflows/mirror-images.yml`) copies the pinned upstream images into this account's GitHub packages. Run it again after changing the pinned digests.

Never edit the upstream code in this repo. To change scraper behaviour, change the fork, build your own image and point `SCRAPER_IMAGE` at it.

---

## 3. The search page (`ui/`)

An nginx container serving two static pages, protected by HTTP Basic auth (`UI_USER` / `UI_PASSWORD`).

**At startup** (`ui/40-lead-setup.sh`, runs before nginx):
1. Builds `/etc/nginx/.htpasswd` from `UI_USER` / `UI_PASSWORD` (`openssl passwd -apr1`).
2. Replaces `__LEADS_HOST__` in `index.html` and `__API_HOST__` in `api.html` with the real domains.

nginx's template step then fills `${ADMIN_TOKEN}`, `${MAPS_API_KEY}` and `${REACHER_SECRET}` into `default.conf.template`.

**Proxy routes** (`ui/default.conf.template`). The browser never sees any secret, because nginx adds them server-side:

| Browser calls | nginx forwards to | Secret added |
|---|---|---|
| `/api/...` | `server:8080/api/...` (scraper) | `X-API-Key: MAPS_API_KEY` |
| `POST /verify` | `reacher:8080/v1/check_email` | `x-reacher-secret: REACHER_SECRET` |
| `POST /gw/owner`, `/gw/domain` | `gateway:3000/internal/...` | `X-Admin-Token: ADMIN_TOKEN` |
| `/manage/keys...` | `gateway:3000/admin/keys...` | `X-Admin-Token: ADMIN_TOKEN` |
| `/developers` | `api.html` | none |
| `/healthz` | `200 ok`, no login | none |

**`index.html` sections** (all logic is plain JavaScript in the page, no build step):
- **New search**: keywords, depth, language, email extraction. Creates scraper jobs via `/api/v1/jobs`.
- **Verify emails**: paste addresses; each is checked through `/verify`.
- **Find owner emails**: lines of `website, Owner Name` (name optional), up to 500, 3 at a time via `/gw/owner`. **Bulk from a CSV file**: pick the domain/website column plus either a full-name column or first + last name columns. Rows are de-duplicated by domain + name, free-mail domains (gmail, yahoo…) are skipped, and the download appends `owner_name`, `owner_title`, `owner_email`, `owner_email_status`.
- **Verify a CSV file**: upload a CSV, choose the email column, get it back with statuses (optionally find owners too).
- **Jobs**: list of scrape jobs. Download cleaned CSVs, optionally verified and/or with owners.

**`api.html`** (`/developers`): create, list and revoke public API keys, plus the API and MCP docs with examples.

---

## 4. The gateway (`gateway/`)

A single Node 22 process with **no npm dependencies**. `gateway/Dockerfile` inserts `owner.js` into `server.js` at the `//__OWNER__` marker to produce `app.js`, then runs `node --check`. Edit the two source files, never `app.js`.

**Environment:** `MAPS_URL`, `MAPS_KEY` (scraper API key), `REACHER_URL`, `REACHER_SECRET`, `ADMIN_TOKEN`, `DOCS_URL`, `DATA_DIR` (default `/data`).

**Routes:**

| Path | Auth | Purpose |
|---|---|---|
| `/`, `/v1`, `/v1/health`, `/healthz` | none | Health / info |
| `/admin/keys` (GET, POST), `/admin/keys/{id}` (DELETE) | `X-Admin-Token` | Manage public API keys (used by the developers page) |
| `/internal/owner`, `/internal/domain` | `X-Admin-Token` | Owner finder and domain check for the search page |
| `/v1/verify`, `/v1/verify/bulk` | API key | Email verification (via Reacher) |
| `/v1/domain/check` | API key | MX lookup, provider, catch-all test |
| `/v1/owner/find`, `/v1/owner/find/bulk` | API key | Owner name + personal email |
| `/v1/scrape`, `/v1/jobs`, `/v1/jobs/{id}`, `/v1/jobs/{id}/leads` | API key | Scraper jobs and cleaned leads (proxied to `server`) |
| `/mcp` (also `/v1/mcp`) | API key (header or `?key=`) | MCP server, Streamable HTTP, JSON-RPC 2.0 |

Full request/response formats: [API.md](API.md).

**API keys.** Stored in `/data/keys.json` as **SHA-256 hashes** (the raw key is shown once when created). Each key records name, prefix, created date, last use and request count. Revoked keys stay in the file, marked `revoked`.

**Lead cleaning** (`cleanEmails`, `leadsOf`): drops junk addresses (tracking/CDN/template domains, placeholders), prefers emails on the business's own domain, puts role addresses (info@, office@ …) after personal ones, and returns the best email first with the rest in `other_emails`. With `verify=true`, bad emails move to `removed_email` and the next good one moves up.

**Verification** (`verifyEmail`): calls Reacher, maps the result to a `status` + `verdict` (see the table in API.md), and caches definite results in memory (cleared on restart). Throughput limits live in Reacher itself (`VERIFY_PER_MINUTE`, `VERIFY_PER_DAY`) and apply to everything combined: search page, API, MCP and owner finder.

**MCP tools:** `verify_email`, `verify_emails`, `start_scrape`, `list_jobs`, `get_job`, `get_leads`, `check_domain`, `find_owner_email`, `find_owner_emails`. Each maps to the same core functions as the REST routes.

---

## 5. Owner email finder (`gateway/owner.js`)

Goal: for a business website, find the owner's name and their personal email, spending as few verifier checks as possible.

1. **Domain check** (`checkDomain`, free): DNS MX lookup. No mail server → stop (`no mail server`). Provider is labelled from the MX host (google, microsoft, proofpoint, mimecast, barracuda, yahoo …). Free-mail domains and site builders (facebook, wix, linktr.ee …) are not guessable.
2. **Unverifiable providers**: for Proofpoint / Mimecast / Barracuda / Yahoo the SMTP check can't give an answer, so the result is an **unconfirmed best guess** with 0 checks.
3. **Owner name** (`findOwnerName`): fetches the homepage, then up to 5 likely pages (about, team, staff, meet the doctor, our story, leadership, contact …). Candidates come from schema.org JSON-LD `Person` data and text patterns such as "Dr. Jane Smith, DDS", "John Doe, Owner" and "Founder Jane Smith". Each is scored by title, degree and page, and the best candidate wins. Skipped when `owner_name` is supplied.
4. **Website email match**: if an email on the site (or passed in `emails`) matches the name, it's used after 1 check.
5. **Catch-all test**: 1 check of a random address, cached 30 days per domain. Catch-all domain → unconfirmed best guess.
6. **Permutations** (`permutations()`): `first@`, `first.last@`, `flast@`, `firstlast@`, `last@`, `firstl@`, `f.last@`, `first_last@`, `last.first@`, `lastf@`. Doctors get `drlast@`, `dr.last@`, `doctorlast@` and `drfirst@` inserted near the front. They are verified one at a time, stopping at the first valid one, with a maximum of 8 checks.

Results (`owner_email_status`: `confirmed`, `found on website`, `unconfirmed best guess (…)`, `not found`, `no owner name found`, `no mail server`) are cached in `/data/owner-cache.json`.

---

## 6. Where data lives

| Data | Location | In backups? |
|---|---|---|
| Jobs, leads, scraper users and scraper API keys | postgres volume `gmaps-pgdata` | yes (`db.sql`) |
| Public API keys (hashed), owner/domain cache | gateway volume `gateway-data` (`/data/keys.json`, `/data/owner-cache.json`) | yes (`gateway-data/`) |
| Email verification cache | gateway memory | no (rebuilt automatically) |
| Go module cache for `migrate` | volume `gmaps-gocache` | no (re-downloaded) |
| HTTPS certificates (plain VPS) | caddy volumes | no (re-issued) |
| All passwords, keys and domains | `.env` (never in git) | **keep it yourself** |

`ENCRYPTION_KEY` and `HASHID_SALT` must never change for an existing database, or restored data and API keys stop working.

---

## 7. Configuration (`.env`)

Every variable is documented in [`.env.example`](../.env.example). In short:

- **Domains:** `SCRAPE_DOMAIN`, `API_DOMAIN`, `LEADS_DOMAIN`, `ACME_EMAIL` (Caddy).
- **Logins:** `UI_USER`/`UI_PASSWORD` (search page), `ADMIN_USER`/`ADMIN_PASSWORD` (scraper admin).
- **Secrets:** `POSTGRES_PASSWORD`, `ENCRYPTION_KEY` (64 hex), `HASHID_SALT` (32 hex), `ADMIN_TOKEN`, `REACHER_SECRET`. Generate them with `sh scripts/gen-secrets.sh`, fresh installs only.
- **`MAPS_API_KEY`:** created inside the scraper admin panel (`gms_...`). The ui and gateway use it to call the scraper.
- **Verifier:** `VERIFY_HELLO_NAME`, `VERIFY_FROM_EMAIL` (use your own domain), `VERIFY_PER_MINUTE`, `VERIFY_PER_DAY`.
- **Scraper:** `WORKER_CONCURRENCY`, `PROXIES`.
- **Pinned versions:** `SCRAPER_IMAGE`, `REACHER_IMAGE`, `MIGRATIONS_REPO`, `MIGRATIONS_REF` (leave empty for the tested defaults).

After changing `.env`, recreate the containers (`docker compose up -d`). A plain `restart` does not reload environment variables.

---

## 8. Common tasks

**Change the search page or developers page.** Edit `ui/index.html` / `ui/api.html`, then `docker compose up -d --build ui`. Keep the `__LEADS_HOST__` / `__API_HOST__` placeholders.

**Change the API, MCP or owner finder.** Edit `gateway/server.js` / `gateway/owner.js`. Check it with `docker compose build gateway`: the build merges the two files and runs `node --check`, so a syntax error fails the build. Then `docker compose up -d --build gateway`. When adding an endpoint, also add it to `docs/API.md` and the docs section of `ui/api.html`. When adding an MCP tool, add it to `MCP_TOOLS` and `runTool`.

**Upgrade the scraper or verifier.** Look up the new image digest, update `docker-compose.yml` (and `MIGRATIONS_REF` for the scraper), test on a spare server, re-run the **Mirror images** workflow with the new digests, then commit.

**Back up.** Plain VPS: `sh scripts/backup.sh` writes `backups/<date>.tar.gz`. On Coolify (on the server over SSH), run `sh scripts/backup-coolify.sh <service-uuid>`. Copy the file and `.env` off the server.

**Restore / move server.** Install with the old `.env`, then `sh scripts/restore.sh <file>.tar.gz`, then point DNS at the new IP (see README).

---

## 9. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Search page asks for login again and again | Wrong `UI_USER`/`UI_PASSWORD`. After changing them, recreate `ui` |
| Jobs list empty or "401" in the search page | `MAPS_API_KEY` missing or wrong. Create one in the scraper admin (`LEADS_DOMAIN`), put it in `.env`, recreate `ui` and `gateway` |
| Every email shows `unknown: …` | Outbound port 25 blocked by the VPS provider, or Reacher not running (`docker compose logs reacher`) |
| Many `catch-all` results | Normal for some domains. The mailbox can't be confirmed there |
| `502` from the API | `server` or `reacher` restarting. Retry in a minute, check `docker compose ps` |
| `migrate` fails | Check `docker compose logs migrate`. Usually a network or Go download problem. The pinned fork commit must exist in `MIGRATIONS_REPO` |
| Jobs stay queued | `worker` not running or out of memory (`docker compose logs worker`). Lower `WORKER_CONCURRENCY` or add RAM |
| API key stopped working after a move | `gateway-data` not restored, or the key was revoked |
| Restored data looks broken | `ENCRYPTION_KEY` / `HASHID_SALT` differ from the old server |

Logs: `docker compose logs -f <service>`. Health: `https://API_DOMAIN/v1/health`, `https://SCRAPE_DOMAIN/healthz`.

---

## 10. The current live deployment (Coolify)

At the time of writing, the stack runs on a Coolify server as one Docker Compose **service** (domains under `theclaymediasolutions.com`: `scrape.`, `api.`, `leads.`, `reacher.`).

That live service was deployed **before** this repo existed, so its compose file differs from `docker-compose.yml`:
- The custom code (`index.html`, `api.html`, gateway JS) is stored in Coolify environment variables, gzip + base64 encoded and split into chunks (`IX_01..`, `AP_01..`, `JS_01..`). Small inline scripts decode them when the containers start. Secrets are plain Coolify environment variables.
- Images there still use `:latest` tags. They currently resolve to the same versions this repo pins.

**This repo is the source of truth.** To bring the live server in line with it, create a new Coolify Docker Compose resource from this repo with the same environment values and data restored from a backup, rather than editing the chunked variables by hand. Changes made directly on the live server must be copied back here, or they will be lost on the next redeploy.
