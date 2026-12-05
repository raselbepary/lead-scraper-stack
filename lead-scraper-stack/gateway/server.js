'use strict';
// Lead API gateway: API keys + clean public API over the Maps scraper and Reacher.
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const PORT = 3000;
const DATA = process.env.DATA_DIR || '/data';
const KEYS_FILE = DATA + '/keys.json';
const MAPS = process.env.MAPS_URL || 'http://server:8080';
const MAPS_KEY = process.env.MAPS_KEY || '';
const REACHER = process.env.REACHER_URL || 'http://reacher:8080';
const REACHER_SECRET = process.env.REACHER_SECRET || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const DOCS_URL = process.env.DOCS_URL || '';
const BULK_MAX = 50;

// ---------- key store ----------
let keys = [];
try { keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')); } catch (e) { keys = []; }
let saveTimer = null;
function saveKeys(now) {
  const write = () => {
    try {
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(KEYS_FILE + '.tmp', JSON.stringify(keys, null, 1));
      fs.renameSync(KEYS_FILE + '.tmp', KEYS_FILE);
    } catch (e) { console.error('save keys failed', e.message); }
  };
  if (now) { clearTimeout(saveTimer); saveTimer = null; write(); return; }
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; write(); }, 5000);
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function publicKey(k) {
  return { id: k.id, name: k.name, prefix: k.prefix, created_at: k.created_at, last_used_at: k.last_used_at || null, requests: k.requests || 0, revoked: !!k.revoked };
}
function findKey(raw) {
  if (!raw) return null;
  const h = sha(raw);
  const k = keys.find((x) => x.hash === h && !x.revoked);
  if (!k) return null;
  k.last_used_at = new Date().toISOString();
  k.requests = (k.requests || 0) + 1;
  saveKeys(false);
  return k;
}

// ---------- helpers ----------
function send(res, code, obj, extra) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  res.writeHead(code, Object.assign({
    'Content-Type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
  }, extra || {}));
  res.end(body);
}
const err = (res, code, message) => send(res, code, { error: message });
function readBody(req, limit) {
  return new Promise((ok, bad) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { bad(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s.trim()) return ok({});
      try { ok(JSON.parse(s)); } catch (e) { bad(new Error('invalid JSON body')); }
    });
    req.on('error', bad);
  });
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function maps(path, opts) {
  const r = await fetch(MAPS + '/api/v1' + path, Object.assign({}, opts, {
    headers: Object.assign({ 'X-API-Key': MAPS_KEY, 'Content-Type': 'application/json' }, (opts && opts.headers) || {})
  }));
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  if (!r.ok) { const e = new Error((data && (data.error || data.message)) || ('scraper returned ' + r.status)); e.status = r.status; throw e; }
  return data;
}

// ---------- email verification ----------
function reasonFrom(d) {
  const syn = d.syntax || {}, mx = d.mx || {}, misc = d.misc || {}, smtp = d.smtp || {};
  if (syn.is_valid_syntax === false) return 'invalid: bad format';
  if (mx.accepts_mail === false) return 'invalid: domain has no mail server';
  if (misc.is_disposable) return 'disposable';
  if (!smtp || typeof smtp.is_deliverable !== 'boolean') return 'unknown: mail server did not answer';
  if (smtp.can_connect_smtp === false) return 'unknown: mail server did not answer';
  if (smtp.has_full_inbox) return 'full inbox';
  if (smtp.is_disabled) return 'invalid: mailbox disabled';
  const role = misc.is_role_account ? ' (shared inbox)' : '';
  if (smtp.is_catch_all) return 'catch-all' + role;
  if (!smtp.is_deliverable) return 'invalid: mailbox does not exist';
  return 'valid' + role;
}
function verdictOf(status) {
  if (status.startsWith('valid')) return 'send';
  if (status.startsWith('catch-all')) return 'send_with_caution';
  if (status.startsWith('unknown')) return 'retry_later';
  return 'do_not_send';
}
const cache = new Map();
async function verifyEmail(email) {
  email = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { email, status: 'invalid: bad format', verdict: 'do_not_send', details: null };
  const hit = cache.get(email);
  if (hit && hit.t > Date.now() - 7 * 864e5) return hit.v;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const r = await fetch(REACHER + '/v1/check_email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-reacher-secret': REACHER_SECRET },
        body: JSON.stringify({ to_email: email })
      });
      if (r.status === 429 || r.status >= 500) { await sleep(4000); continue; }
      if (!r.ok) break;
      const d = await r.json();
      const status = reasonFrom(d);
      const misc = d.misc || {}, smtp = d.smtp || {}, mx = d.mx || {};
      const v = {
        email,
        status,
        verdict: verdictOf(status),
        details: {
          valid_format: (d.syntax || {}).is_valid_syntax !== false,
          has_mail_server: mx.accepts_mail !== false,
          mailbox_exists: typeof smtp.is_deliverable === 'boolean' ? smtp.is_deliverable : null,
          catch_all: !!smtp.is_catch_all,
          shared_inbox: !!misc.is_role_account,
          disposable: !!misc.is_disposable,
          full_inbox: !!smtp.has_full_inbox,
          free_provider: !!misc.is_free,
          reacher_result: d.is_reachable || null
        }
      };
      if (!status.startsWith('unknown')) cache.set(email, { t: Date.now(), v });
      if (cache.size > 50000) cache.delete(cache.keys().next().value);
      return v;
    } catch (e) { await sleep(3000); }
  }
  return { email, status: 'unknown: verifier busy, try again', verdict: 'retry_later', details: null };
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// ---------- lead cleaning (same rules as the search page) ----------
const JUNK = /(greensock|sentry|wixpress|example\.|domain\.com|email\.com|yourdomain|godaddy|squarespace|wordpress|w3\.org|schema\.org|googleapis|cloudflare|jquery|bootstrap|fontawesome|placeholder|test\.com|mysite|company\.com|weebly|shopify)/i;
const FREE = new Set(['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com', 'icloud.com', 'msn.com', 'live.com', 'comcast.net', 'sbcglobal.net', 'att.net', 'me.com', 'verizon.net', 'cox.net', 'ymail.com', 'protonmail.com']);
const ROLE = ['info', 'office', 'contact', 'hello', 'frontdesk', 'appointments'];
function baseDomain(d) {
  d = String(d || '').toLowerCase().split(':')[0].replace(/^www\./, '');
  const p = d.split('.');
  return p.length >= 2 ? p.slice(-2).join('.') : d;
}
function cleanEmails(list, website) {
  let site = '';
  try { site = website ? baseDomain(new URL(website).hostname) : ''; } catch (e) {}
  const out = [];
  for (let e of (list || [])) {
    e = String(e || '').trim().toLowerCase().replace(/^(u00[0-9a-f]{2})+/, '');
    if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(e)) continue;
    if (/\.(png|jpe?g|gif|webp|svg)$/.test(e)) continue;
    const dom = e.split('@')[1];
    if (JUNK.test(dom)) continue;
    const b = baseDomain(dom);
    if (site && b !== site && !FREE.has(b)) continue;
    if (!out.includes(e)) out.push(e);
  }
  out.sort((a, b) => {
    const sa = baseDomain(a.split('@')[1]) === site ? 0 : 1, sb = baseDomain(b.split('@')[1]) === site ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return (ROLE.includes(a.split('@')[0]) ? 0 : 1) - (ROLE.includes(b.split('@')[0]) ? 0 : 1);
  });
  return out;
}
function leadsOf(job) {
  let results = job.results;
  if (results && !Array.isArray(results)) results = results.results || results.data || [results];
  return (results || []).map((r) => {
    const emails = cleanEmails(r.emails, r.web_site);
    const a = r.complete_address || {};
    return {
      search: job.keyword || '',
      name: r.title || '',
      category: r.category || '',
      email: emails[0] || '',
      other_emails: emails.slice(1),
      phone: r.phone || '',
      website: (r.web_site || '').split('?')[0],
      address: r.address || '',
      city: a.city || '',
      state: a.state || '',
      country: a.country || '',
      rating: r.review_rating || null,
      reviews: r.review_count || 0,
      business_status: r.status || '',
      google_maps_url: r.link || '',
      place_id: r.place_id || ''
    };
  });
}
function toCsv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const cell = (v) => { const s = Array.isArray(v) ? v.join('; ') : String(v == null ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return '﻿' + [cols.join(',')].concat(rows.map((r) => cols.map((c) => cell(r[c])).join(','))).join('\r\n');
}
function jobSummary(j) {
  return {
    id: j.job_id || j.id,
    keyword: j.keyword || '',
    status: (j.status || '').toLowerCase(),
    result_count: j.result_count != null ? j.result_count : undefined,
    created_at: j.created_at || null,
    error: j.error || undefined
  };
}

//__OWNER__
// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (req.method === 'OPTIONS') return send(res, 204, '');

  // health
  if (p === '/' || p === '/v1' || p === '/v1/health' || p === '/healthz') {
    return send(res, 200, { ok: true, service: 'lead-api', docs: DOCS_URL });
  }

  // admin (only reachable through the password-protected search page proxy)
  if (p.startsWith('/admin/')) {
    if (!ADMIN_TOKEN || req.headers['x-admin-token'] !== ADMIN_TOKEN) return err(res, 403, 'forbidden');
    if (p === '/admin/keys' && req.method === 'GET') return send(res, 200, { keys: keys.filter((k) => !k.revoked).map(publicKey) });
    if (p === '/admin/keys' && req.method === 'POST') {
      const body = await readBody(req, 4096);
      const name = String(body.name || '').trim().slice(0, 80) || 'Untitled key';
      const raw = 'lk_' + crypto.randomBytes(24).toString('base64url');
      const k = { id: crypto.randomBytes(6).toString('hex'), name, prefix: raw.slice(0, 10), hash: sha(raw), created_at: new Date().toISOString(), requests: 0 };
      keys.push(k); saveKeys(true);
      return send(res, 201, Object.assign(publicKey(k), { key: raw }));
    }
    const m = p.match(/^\/admin\/keys\/([a-f0-9]+)$/);
    if (m && req.method === 'DELETE') {
      const k = keys.find((x) => x.id === m[1]);
      if (!k) return err(res, 404, 'key not found');
      k.revoked = true; k.revoked_at = new Date().toISOString(); saveKeys(true);
      return send(res, 200, { ok: true });
    }
    return err(res, 404, 'not found');
  }

  if (p === '/mcp' || p === '/v1/mcp') return handleMcp(req, res, url);

  // internal (search page, via nginx with admin token)
  if (p.startsWith('/internal/')) {
    if (!ADMIN_TOKEN || req.headers['x-admin-token'] !== ADMIN_TOKEN) return err(res, 403, 'forbidden');
    if (p === '/internal/owner' && req.method === 'POST') return send(res, 200, await findOwner(await readBody(req, 64 * 1024)));
    if (p === '/internal/domain' && req.method === 'POST') { const b = await readBody(req, 4096); return send(res, 200, await checkDomain(b.domain, { catchAllTest: b.catch_all_test !== false })); }
    return err(res, 404, 'not found');
  }
  if (!p.startsWith('/v1/')) return err(res, 404, 'not found');

  // auth
  if (!authKey(req, url)) return err(res, 401, 'missing, invalid or revoked API key: send it in the X-API-Key header');

  try {
    if (p === '/v1/verify' && req.method === 'POST') {
      const b = await readBody(req, 8192);
      if (!b.email) return err(res, 400, 'send {"email": "name@domain.com"}');
      return send(res, 200, await verifyEmail(b.email));
    }
    if (p === '/v1/verify' && req.method === 'GET') {
      const e = url.searchParams.get('email');
      if (!e) return err(res, 400, 'add ?email=name@domain.com');
      return send(res, 200, await verifyEmail(e));
    }
    if (p === '/v1/verify/bulk' && req.method === 'POST') {
      const b = await readBody(req, 64 * 1024);
      return send(res, 200, await coreVerifyBulk(b.emails));
    }
    if (p === '/v1/domain/check') {
      const b = req.method === 'POST' ? await readBody(req, 4096) : { domain: url.searchParams.get('domain'), catch_all_test: url.searchParams.get('catch_all_test') !== 'false' };
      if (!b.domain) return err(res, 400, 'send {"domain": "example.com"}');
      return send(res, 200, await checkDomain(b.domain, { catchAllTest: b.catch_all_test !== false }));
    }
    if (p === '/v1/owner/find' && req.method === 'POST') {
      const b = await readBody(req, 64 * 1024);
      if (!b.website && !b.domain && !(b.emails && b.emails.length)) return err(res, 400, 'send {"website": "https://example.com"}');
      return send(res, 200, await findOwner(b));
    }
    if (p === '/v1/owner/find/bulk' && req.method === 'POST') {
      const b = await readBody(req, 256 * 1024);
      return send(res, 200, await coreOwnerBulk(b.leads));
    }
    if (p === '/v1/scrape' && req.method === 'POST') {
      const b = await readBody(req, 64 * 1024);
      return send(res, 202, await coreScrape(b));
    }
    if (p === '/v1/jobs' && req.method === 'GET') {
      return send(res, 200, await coreJobs(url.searchParams.get('limit'), url.searchParams.get('cursor')));
    }
    let m = p.match(/^\/v1\/jobs\/([^/]+)$/);
    if (m && req.method === 'GET') return send(res, 200, await coreJob(m[1]));
    m = p.match(/^\/v1\/jobs\/([^/]+)\/leads$/);
    if (m && req.method === 'GET') {
      const out = await coreLeads(m[1], url.searchParams.get('only_with_email') === 'true', url.searchParams.get('verify') === 'true');
      if (url.searchParams.get('format') === 'csv') {
        return send(res, 200, toCsv(out.leads), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="leads-' + m[1] + '.csv"' });
      }
      return send(res, 200, out);
    }
  } catch (e) {
    if (e.userError) return err(res, 400, e.message);
    throw e;
  }
  return err(res, 404, 'unknown endpoint — see the docs');
}

// ---------- shared core (used by REST and MCP) ----------
function userErr(msg) { const e = new Error(msg); e.userError = true; return e; }
function authKey(req, url) {
  let raw = req.headers['x-api-key'] || '';
  const auth = req.headers['authorization'] || '';
  if (!raw && /^bearer /i.test(auth)) raw = auth.slice(7).trim();
  if (!raw && url) raw = url.searchParams.get('key') || url.searchParams.get('api_key') || '';
  return raw ? findKey(String(raw).trim()) : null;
}
async function coreVerifyBulk(emails) {
  const list = [...new Set((Array.isArray(emails) ? emails : []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  if (!list.length) throw userErr('send {"emails": ["a@x.com", "b@y.com"]}');
  if (list.length > BULK_MAX) throw userErr('max ' + BULK_MAX + ' emails per request');
  const results = await pool(list, 4, verifyEmail);
  const summary = {};
  results.forEach((r) => { summary[r.status] = (summary[r.status] || 0) + 1; });
  return { count: results.length, summary, results };
}
async function coreOwnerBulk(leads) {
  if (!Array.isArray(leads) || !leads.length) throw userErr('send {"leads": [{"website": "https://example.com"}]}');
  if (leads.length > 10) throw userErr('max 10 leads per request');
  const results = await pool(leads, 3, (l) => findOwner(l || {}).catch((e) => ({ website: l && l.website, error: e.message })));
  const summary = {};
  results.forEach((r) => { const k = String(r.owner_email_status || 'error').replace(/ \(.*$/, ''); summary[k] = (summary[k] || 0) + 1; });
  return { count: results.length, summary, results };
}
async function coreScrape(b) {
  let kws = Array.isArray(b.keywords) ? b.keywords : (b.keyword ? [b.keyword] : []);
  kws = kws.map((s) => String(s).trim()).filter(Boolean);
  if (!kws.length) throw userErr('send {"keywords": ["dentist in Austin, TX"]}');
  if (kws.length > 50) throw userErr('max 50 keywords per request');
  const depth = Math.max(1, Math.min(20, parseInt(b.max_depth, 10) || 10));
  const jobs = [];
  for (const keyword of kws) {
    try {
      const d = await maps('/scrape', { method: 'POST', body: JSON.stringify({ keyword, lang: b.lang || 'en', max_depth: depth, email: b.extract_emails !== false }) });
      jobs.push({ id: d.job_id || d.id || (d.job && d.job.id) || null, keyword, status: 'queued' });
    } catch (e) { jobs.push({ id: null, keyword, status: 'failed', error: e.message }); }
  }
  return { jobs };
}
async function coreJobs(limit, cursor) {
  limit = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
  const d = await maps('/jobs?limit=' + limit + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
  return { jobs: (d.jobs || []).map(jobSummary), has_more: !!d.has_more, next_cursor: d.next_cursor || null };
}
async function coreJob(id) {
  const j = await maps('/jobs/' + encodeURIComponent(id));
  const s = jobSummary(j);
  if (!s.id) s.id = id;
  s.result_count = leadsOf(j).length;
  return s;
}
async function coreLeads(id, onlyWithEmail, verify) {
  const j = await maps('/jobs/' + encodeURIComponent(id));
  let leads = leadsOf(j);
  if (onlyWithEmail) leads = leads.filter((l) => l.email);
  if (verify) {
    const all = [...new Set(leads.flatMap((l) => [l.email].concat(l.other_emails)).filter(Boolean))];
    if (all.length > 300) throw userErr('too many emails to verify in one request (' + all.length + '). Fetch without verify and use bulk verification in batches.');
    const res2 = await pool(all, 4, verifyEmail);
    const st = {}; res2.forEach((r) => { st[r.email] = r.status; });
    leads.forEach((l) => {
      l.email_status = l.email ? st[l.email] : '';
      l.other_emails = l.other_emails.filter((e) => verdictOf(st[e] || 'unknown') !== 'do_not_send');
      if (l.email && verdictOf(l.email_status) === 'do_not_send') {
        const next = l.other_emails.shift();
        l.removed_email = l.email + ' (' + l.email_status + ')';
        l.email = next || '';
        l.email_status = next ? st[next] : '';
      }
    });
  }
  return { id, keyword: j.keyword || '', status: (j.status || '').toLowerCase(), count: leads.length, leads };
}

// ---------- MCP (Streamable HTTP, JSON responses) ----------
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_TOOLS = [
  {
    name: 'verify_email',
    title: 'Verify one email',
    description: 'Check whether an email address can receive mail by asking its mail server. Returns a status (valid, valid (shared inbox), catch-all, full inbox, disposable, invalid: <reason>, unknown: <reason>) and a verdict (send, send_with_caution, retry_later, do_not_send). Takes 1-30 seconds.',
    inputSchema: { type: 'object', properties: { email: { type: 'string', description: 'The email address to check.' } }, required: ['email'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'verify_emails',
    title: 'Verify many emails',
    description: 'Check up to 50 email addresses at once (about 60 per minute). Returns a summary count per status and a result for each email.',
    inputSchema: { type: 'object', properties: { emails: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Email addresses to check (max 50).' } }, required: ['emails'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'start_scrape',
    title: 'Start Google Maps scrape',
    description: 'Queue Google Maps searches to collect local business leads (name, phone, website, address, rating, emails found on the website). One job per keyword. Jobs run in the background, one at a time, typically 3-15 minutes each. Use get_job to check progress and get_leads to download results.',
    inputSchema: {
      type: 'object',
      properties: {
        keywords: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Searches as typed in Google Maps, e.g. "dentist in Austin, TX". Use one keyword per city for best coverage.' },
        max_depth: { type: 'integer', minimum: 1, maximum: 20, description: 'How far to scroll the results list (default 10). Higher = more places, slower.' },
        lang: { type: 'string', description: 'Language code, default "en".' },
        extract_emails: { type: 'boolean', description: 'Visit each website to find emails (default true).' }
      },
      required: ['keywords']
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: 'list_jobs',
    title: 'List scrape jobs',
    description: 'List Google Maps scrape jobs, newest first, with status and result counts.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20.' }, cursor: { type: 'string', description: 'next_cursor from a previous call.' } } },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'get_job',
    title: 'Get job status',
    description: 'Status of one scrape job. "completed" means leads are ready; available, scheduled, running or retryable mean still working; discarded or cancelled mean it failed.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'get_leads',
    title: 'Get leads from a job',
    description: 'Cleaned leads from a completed scrape job: junk emails removed, best email first. Set verify=true to check every email and drop undeliverable ones (slower, max 300 emails). Set format="csv" to get CSV text instead of JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        only_with_email: { type: 'boolean', description: 'Skip places without an email (default false).' },
        verify: { type: 'boolean', description: 'Verify emails and remove bad ones (default false).' },
        format: { type: 'string', enum: ['json', 'csv'], description: 'Default json.' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max leads to return (default 200).' }
      },
      required: ['job_id']
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }
];
MCP_TOOLS.push(
  {
    name: 'check_domain',
    title: 'Check a domain (free MX + catch-all)',
    description: 'Check if a domain can receive email and whether guessing emails there can be confirmed. Free DNS mail-server lookup and mail provider label, then (unless catch_all_test=false) one verifier check to see if the domain is catch-all. Results are cached 30 days per domain.',
    inputSchema: { type: 'object', properties: { domain: { type: 'string', description: 'Domain or email, e.g. smithdental.com' }, catch_all_test: { type: 'boolean', description: 'Spend 1 verifier check on a catch-all test (default true).' } }, required: ['domain'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'find_owner_email',
    title: 'Find the owner and their email',
    description: 'For one business: free DNS check (skips domains with no mail server), finds the owner/doctor/founder name on the website (About, Team, Meet the Doctor pages), uses an email from the site if it matches the name, otherwise tests one random address for catch-all and then tries common formats (first@, first.last@, flast@, drlast@ …) with the verifier until one is confirmed. owner_email_status says confirmed, found on website, unconfirmed best guess (catch-all / cannot verify), or not found. Takes 10-60 seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        website: { type: 'string', description: 'Business website URL.' },
        owner_name: { type: 'string', description: 'Optional: owner name if already known (skips the website search).' },
        domain: { type: 'string', description: 'Optional: email domain if different from the website.' },
        emails: { type: 'array', items: { type: 'string' }, description: 'Optional: emails already known for this business.' },
        max_checks: { type: 'integer', minimum: 1, maximum: 12, description: 'Max verifier checks to spend (default 8).' }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'find_owner_emails',
    title: 'Find owners for several businesses',
    description: 'Same as find_owner_email for up to 10 businesses at once. Each lead: {website, owner_name?, domain?, emails?}.',
    inputSchema: { type: 'object', properties: { leads: { type: 'array', maxItems: 10, items: { type: 'object', properties: { website: { type: 'string' }, owner_name: { type: 'string' }, domain: { type: 'string' }, emails: { type: 'array', items: { type: 'string' } } } } } }, required: ['leads'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }
);
async function runTool(name, a) {
  a = a || {};
  switch (name) {
    case 'verify_email':
      if (!a.email) throw userErr('email is required');
      return verifyEmail(a.email);
    case 'verify_emails': return coreVerifyBulk(a.emails);
    case 'start_scrape': return coreScrape(a);
    case 'check_domain':
      if (!a.domain) throw userErr('domain is required');
      return checkDomain(a.domain, { catchAllTest: a.catch_all_test !== false });
    case 'find_owner_email':
      if (!a.website && !a.domain && !(a.emails && a.emails.length)) throw userErr('website is required');
      return findOwner(a);
    case 'find_owner_emails': return coreOwnerBulk(a.leads);
    case 'list_jobs': return coreJobs(a.limit || 20, a.cursor);
    case 'get_job':
      if (!a.job_id) throw userErr('job_id is required');
      return coreJob(a.job_id);
    case 'get_leads': {
      if (!a.job_id) throw userErr('job_id is required');
      const out = await coreLeads(a.job_id, !!a.only_with_email, !!a.verify);
      const limit = Math.max(1, Math.min(1000, parseInt(a.limit, 10) || 200));
      const total = out.leads.length;
      out.leads = out.leads.slice(0, limit);
      if (total > limit) out.note = 'Showing ' + limit + ' of ' + total + ' leads. Raise limit to get more.';
      if (a.format === 'csv') return { csv: toCsv(out.leads).replace(/^﻿/, ''), count: out.leads.length, total };
      return out;
    }
    default: { const e = userErr('unknown tool: ' + name); e.unknownTool = true; throw e; }
  }
}
function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }; }
async function mcpDispatch(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id, -32600, 'invalid request');
  const isNotification = msg.id === undefined || msg.id === null;
  const params = msg.params || {};
  let out;
  switch (msg.method) {
    case 'initialize': {
      const want = params.protocolVersion;
      out = rpcResult(msg.id, {
        protocolVersion: MCP_VERSIONS.includes(want) ? want : MCP_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'lead-scraper', title: 'Lead Scraper', version: '1.0.0' },
        instructions: 'Tools for finding local business leads from Google Maps and verifying email addresses. Typical flow: start_scrape -> poll get_job every minute until completed -> get_leads (optionally verify=true) -> find_owner_emails for leads with only shared inboxes (info@, office@) to get the owner personal email. Use verify_email / verify_emails to check any address before sending cold email.'
      });
      break;
    }
    case 'ping': out = rpcResult(msg.id, {}); break;
    case 'tools/list': out = rpcResult(msg.id, { tools: MCP_TOOLS }); break;
    case 'tools/call': {
      try {
        const data = await runTool(params.name, params.arguments);
        const text = data && typeof data.csv === 'string' ? data.csv : JSON.stringify(data, null, 2);
        const result = { content: [{ type: 'text', text }] };
        if (!(data && typeof data.csv === 'string')) result.structuredContent = data;
        out = rpcResult(msg.id, result);
      } catch (e) {
        if (e.unknownTool) out = rpcError(msg.id, -32602, e.message);
        else out = rpcResult(msg.id, { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true });
      }
      break;
    }
    case 'resources/list': out = rpcResult(msg.id, { resources: [] }); break;
    case 'prompts/list': out = rpcResult(msg.id, { prompts: [] }); break;
    default:
      if (isNotification) return null;
      out = rpcError(msg.id, -32601, 'method not found: ' + msg.method);
  }
  return isNotification ? null : out;
}
async function handleMcp(req, res, url) {
  if (req.method === 'GET' || req.method === 'DELETE') return send(res, 405, { error: 'use POST' }, { Allow: 'POST' });
  if (req.method !== 'POST') return err(res, 405, 'use POST');
  if (!authKey(req, url)) {
    return send(res, 401, rpcError(null, -32001, 'missing or invalid API key: send it as Authorization: Bearer <key>, X-API-Key, or ?key= in the URL'));
  }
  let body;
  try { body = await readBody(req, 256 * 1024); } catch (e) { return send(res, 400, rpcError(null, -32700, 'parse error')); }
  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  const outs = (await Promise.all(msgs.map(mcpDispatch))).filter(Boolean);
  if (!outs.length) { res.writeHead(202, { 'Access-Control-Allow-Origin': '*' }); return res.end(); }
  return send(res, 200, batch ? outs : outs[0]);
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(req.method, req.url, e.message);
    if (!res.headersSent) err(res, e.status && e.status < 500 ? e.status : 502, e.message);
  });
}).listen(PORT, () => console.log('lead-api listening on ' + PORT + ', keys: ' + keys.length));
