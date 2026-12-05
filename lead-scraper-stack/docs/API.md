# Lead Scraper — API & MCP documentation

Replace `api.example.com` with your `API_DOMAIN` and `scrape.example.com` with your `SCRAPE_DOMAIN`.
The same docs (with your real domain filled in) are on `https://scrape.example.com/developers`, where you also create API keys.

| What | URL |
|---|---|
| Search & verify page | `https://scrape.example.com` |
| API keys & docs | `https://scrape.example.com/developers` |
| REST API base | `https://api.example.com/v1` |
| MCP server | `https://api.example.com/mcp` |
| Health check | `https://api.example.com/v1/health` |

Each API key is shown only once. Store it in a password manager. Revoke a key on the developers page if it leaks.

---

## Authentication

Send the key on every request in one of these ways:

- Header `X-API-Key: YOUR_KEY`
- Header `Authorization: Bearer YOUR_KEY`
- MCP only, when an app has no header field: `?key=YOUR_KEY` in the URL (treat that URL like a password)

Request and response bodies are JSON.

---

## MCP server

| | |
|---|---|
| Server URL | `https://api.example.com/mcp` |
| Transport | Streamable HTTP |
| Auth | `Authorization: Bearer YOUR_KEY`, `X-API-Key`, or `?key=YOUR_KEY` |

### Tools

| Tool | What it does |
|---|---|
| `verify_email` | Check one address; returns status + verdict |
| `verify_emails` | Check up to 50 addresses |
| `start_scrape` | Queue Google Maps searches (one job per keyword) |
| `list_jobs` | Recent jobs with status and result counts |
| `get_job` | Status of one job |
| `get_leads` | Cleaned leads of a job, optionally verified, as JSON or CSV |
| `check_domain` | Free MX check: has mail server, provider, whether guessing is worthwhile |
| `find_owner_email` | Find the owner's name on the website and their personal email |
| `find_owner_emails` | Same for up to 10 businesses at once |

Typical flow: `start_scrape` → check `get_job` about once a minute until `completed` → `get_leads` (optionally with `verify: true`) → `find_owner_emails` for leads that only have info@/office@ style emails.

### Setup

**Claude (claude.ai / desktop):** Settings → Connectors → Add custom connector → URL `https://api.example.com/mcp?key=YOUR_KEY`

**Claude Code:**

```
claude mcp add --transport http lead-scraper https://api.example.com/mcp \
  --header "Authorization: Bearer YOUR_KEY"
```

**Cursor / Windsurf / VS Code** (`mcp.json`):

```json
{
  "mcpServers": {
    "lead-scraper": {
      "url": "https://api.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_KEY" }
    }
  }
}
```

**Apps that only support local (stdio) servers:** use `npx -y mcp-remote https://api.example.com/mcp --header "Authorization: Bearer YOUR_KEY"`.

**n8n:** *MCP Client Tool* node → Endpoint `https://api.example.com/mcp`, transport *HTTP Streamable*, *Bearer Auth* with your key.

---

## REST endpoints

### `POST /v1/verify` (also `GET /v1/verify?email=…`)
Checks one email against its mail server (1–30 s). Returns `email`, `status`, `verdict`, and `details`.

```
curl -X POST https://api.example.com/v1/verify \
  -H "X-API-Key: YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"email": "dr.smith@smithdental.com"}'
```

### `POST /v1/verify/bulk`
Up to 50 emails per request (`{"emails": [...]}`); about 60 per minute, so use a timeout of 120 s or more. Returns `count`, `summary`, `results`.

### `POST /v1/scrape`
Queues Google Maps searches, up to 50 keywords per request. Jobs run one at a time, typically 3–15 minutes each.

| Field | Type | Notes |
|---|---|---|
| `keywords` | string[] | Required, e.g. `"dentist in Austin, TX"` (or a single `keyword` string) |
| `max_depth` | number | 1–20, default 10; higher = more places, slower |
| `lang` | string | Default `"en"` |
| `extract_emails` | boolean | Default `true`; visits each website for emails |

### `GET /v1/jobs`, `GET /v1/jobs/{id}`
List jobs (`limit`, `cursor`) or get one job. `completed` = ready; `available`, `scheduled`, `running`, `retryable` = still working; `discarded`, `cancelled` = failed.

### `GET /v1/jobs/{id}/leads`
Cleaned leads. Query: `only_with_email=true`, `verify=true` (max 300 emails per job), `format=csv`.

### `POST /v1/domain/check` (also `GET /v1/domain/check?domain=…`)
Free DNS MX lookup. With `catch_all_test: true` it spends 1 check (cached 30 days).

### `POST /v1/owner/find`
Finds the owner and their personal email for one business (10–60 s). Fields: `website` (or `domain`), optional `owner_name`, `emails`, `max_checks` (default 8).

Steps, cheapest first: MX check (no mail server → skipped) → provider (Proofpoint / Mimecast / Barracuda / Yahoo → best guess, 0 checks) → owner name from the website → matching website email (1 check) → catch-all test (1 check) → permutations one at a time until one is valid (max 8 checks).

`owner_email_status`: `confirmed`, `found on website`, `unconfirmed best guess (…)`, `not found`, `no owner name found`, `skipped: …`.

### `POST /v1/owner/find/bulk`
`{"leads": [{website, owner_name?, emails?}, …]}`, up to 10 per request.

---

## Email statuses

| status | verdict | Meaning |
|---|---|---|
| valid | send | Mailbox exists and accepts mail |
| valid (shared inbox) | send | Exists, but a general address like info@ |
| catch-all | send_with_caution | Domain accepts every address |
| unknown: … | retry_later | Mail server didn't answer or verifier busy |
| full inbox | do_not_send | Mailbox can't receive mail right now |
| disposable | do_not_send | Throwaway email service |
| invalid: … | do_not_send | Mailbox doesn't exist / bad format / no mail server |

## Errors & limits

Errors return a non-2xx code with `{"error": "message"}`: `400`, `401` (bad or revoked key), `404`, `502` (scraper or verifier restarting).

Verification is shared across all keys: about 60 checks per minute and 3,000 per day (set in `.env`).
