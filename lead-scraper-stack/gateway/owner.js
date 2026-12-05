// ---------- owner finder: domain checks, owner-name extraction, email permutations ----------
// (concatenated into server.js at build time; uses verifyEmail, DATA, fs from server.js)
const dnsP = require('dns').promises;

const CACHE_FILE = DATA + '/owner-cache.json';
let ocache = { domains: {}, owners: {} };
try { ocache = Object.assign(ocache, JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'))); } catch (e) {}
let ocacheTimer = null;
function saveOcache() {
  if (ocacheTimer) return;
  ocacheTimer = setTimeout(() => {
    ocacheTimer = null;
    try {
      const now = Date.now();
      for (const k of Object.keys(ocache.domains)) if (ocache.domains[k].t < now - 30 * 864e5) delete ocache.domains[k];
      for (const k of Object.keys(ocache.owners)) if (ocache.owners[k].t < now - 30 * 864e5) delete ocache.owners[k];
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(CACHE_FILE + '.tmp', JSON.stringify(ocache));
      fs.renameSync(CACHE_FILE + '.tmp', CACHE_FILE);
    } catch (e) { console.error('save owner cache failed', e.message); }
  }, 5000);
}

const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com', 'icloud.com', 'msn.com', 'live.com', 'comcast.net', 'sbcglobal.net', 'att.net', 'me.com', 'verizon.net', 'cox.net', 'ymail.com', 'protonmail.com', 'mail.com', 'gmx.com', 'zoho.com', 'yandex.com', 'bellsouth.net', 'charter.net', 'earthlink.net']);
const SITE_HOSTS = /(^|\.)(facebook\.com|instagram\.com|wixsite\.com|business\.site|godaddysites\.com|squarespace\.com|linktr\.ee|yelp\.com|google\.com|goo\.gl|weebly\.com|wordpress\.com|blogspot\.com|square\.site|carrd\.co|webflow\.io|myshopify\.com|youtube\.com|twitter\.com|x\.com|linkedin\.com|tiktok\.com|booksy\.com|vagaro\.com|zocdoc\.com|healthgrades\.com|mapquest\.com|yellowpages\.com|bbb\.org|nextdoor\.com|sites\.google\.com)$/i;

function hostOf(u) {
  try { return new URL(/^https?:\/\//i.test(u) ? u : 'http://' + u).hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { return ''; }
}

// ---- step 1: free DNS checks ----
function providerOf(mx) {
  const all = mx.map((m) => m.exchange.toLowerCase()).join(' ');
  if (/google\.com|googlemail\.com/.test(all)) return { provider: 'Google Workspace', guessable: true };
  if (/protection\.outlook\.com|outlook\.com|hotmail\.com/.test(all)) return { provider: 'Microsoft 365', guessable: true };
  if (/pphosted\.com|ppe-hosted\.com|proofpoint/.test(all)) return { provider: 'Proofpoint filter', guessable: false, reason: 'email security filter (accepts all, cannot confirm)' };
  if (/mimecast/.test(all)) return { provider: 'Mimecast filter', guessable: false, reason: 'email security filter (accepts all, cannot confirm)' };
  if (/barracudanetworks|ess\.barracuda/.test(all)) return { provider: 'Barracuda filter', guessable: false, reason: 'email security filter (accepts all, cannot confirm)' };
  if (/yahoodns\.net|yahoo\.com/.test(all)) return { provider: 'Yahoo', guessable: false, reason: 'Yahoo mail cannot be verified' };
  if (/secureserver\.net/.test(all)) return { provider: 'GoDaddy', guessable: true };
  if (/zoho/.test(all)) return { provider: 'Zoho', guessable: true };
  if (/messagingengine\.com/.test(all)) return { provider: 'Fastmail', guessable: true };
  if (/emailsrvr\.com/.test(all)) return { provider: 'Rackspace', guessable: true };
  if (/ionos|1and1|perfora\.net|kundenserver/.test(all)) return { provider: 'IONOS', guessable: true };
  if (/titan\.email/.test(all)) return { provider: 'Titan', guessable: true };
  return { provider: mx[0] ? mx[0].exchange.toLowerCase() : 'unknown', guessable: true };
}

async function checkDomain(domain, opts) {
  opts = opts || {};
  domain = String(domain || '').trim().toLowerCase().replace(/^.*@/, '').replace(/^www\./, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return { domain, has_mx: false, verifiable: false, reason: 'not a valid domain', checks_used: 0 };
  const hit = ocache.domains[domain];
  let info;
  if (hit && hit.t > Date.now() - 30 * 864e5) info = Object.assign({}, hit.v);
  else {
    info = { domain, has_mx: false, mx: [], provider: null, guessable: false, catch_all: null, free_provider: FREE_MAIL.has(domain) };
    try {
      const mx = (await dnsP.resolveMx(domain)).filter((m) => m.exchange && m.exchange !== '.').sort((a, b) => a.priority - b.priority);
      info.has_mx = mx.length > 0;
      info.mx = mx.slice(0, 3).map((m) => m.exchange);
      if (info.has_mx) Object.assign(info, providerOf(mx));
      else info.reason = 'domain has no mail server';
    } catch (e) {
      info.reason = e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? 'domain has no mail server' : 'DNS lookup failed (' + e.code + ')';
      if (e.code !== 'ENOTFOUND' && e.code !== 'ENODATA') { info.checks_used = 0; info.verifiable = false; return info; }
    }
    if (info.free_provider) { info.guessable = false; info.reason = 'free email provider (gmail, yahoo…), guessing not possible'; }
  }
  let used = 0;
  // ---- step 2: catch-all test (1 verifier check per domain, cached 30 days) ----
  if (opts.catchAllTest !== false && info.has_mx && info.guessable && info.catch_all === null) {
    const probe = 'zq' + crypto.randomBytes(5).toString('hex') + '@' + domain;
    const r = await verifyEmail(probe);
    used = 1;
    if (r.status.startsWith('valid') || r.status.startsWith('catch-all')) { info.catch_all = true; info.reason = 'catch-all: accepts every address, cannot confirm'; }
    else if (r.status === 'invalid: mailbox does not exist') info.catch_all = false;
    else if (r.status.startsWith('unknown')) { info.catch_all = null; info.reason = 'mail server did not answer'; info.unknown_probe = true; }
    else { info.catch_all = false; }
  }
  info.verifiable = !!(info.has_mx && info.guessable && info.catch_all === false);
  if (info.verifiable) delete info.reason;
  if (!info.unknown_probe) { ocache.domains[domain] = { t: Date.now(), v: Object.assign({}, info) }; saveOcache(); }
  delete info.unknown_probe;
  info.checks_used = used;
  return info;
}

// ---- step 3: find the owner's name on the website ----
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';
async function fetchPage(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 9000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' }, redirect: 'follow', signal: ctrl.signal });
    const ct = r.headers.get('content-type') || '';
    if (!r.ok || (ct && !/html|text/i.test(ct))) return null;
    const reader = r.body.getReader();
    const chunks = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length; chunks.push(value);
      if (size > 2.5e6) { try { ctrl.abort(); } catch (e) {} break; }
    }
    return { url: r.url || url, html: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8') };
  } catch (e) { return null; } finally { clearTimeout(timer); }
}
function decodeEntities(s) {
  return s.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;|&rsquo;|&#8217;/gi, "'")
    .replace(/&ndash;|&#8211;/gi, '–').replace(/&mdash;|&#8212;/gi, '—').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (m, n) => { const c = +n; return c < 65536 ? String.fromCharCode(c) : ' '; });
}
function htmlText(html) {
  return decodeEntities(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ').replace(/<\/(p|div|li|h[1-6]|td|tr|section|article|header|footer|span|a|strong|b|em)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ').replace(/\n\s*/g, '\n');
}
const STOP = new Set(('our the and for with your you about contact privacy policy terms home team staff meet more read learn call book schedule appointment appointments new patients patient ' +
  'dental dentistry dentist family cosmetic general implant implants orthodontics orthodontic pediatric smile smiles care center centre clinic office practice group services service ' +
  'health medical medicine wellness spa salon studio law firm legal attorney attorneys group associates partners company inc llc ltd pllc pc pa corp co street road avenue suite ' +
  'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december ' +
  'north south east west new san los las saint st mount fort lake city county state united states america usa texas california florida york ' +
  'google maps facebook instagram twitter linkedin youtube review reviews testimonials blog news faq gallery insurance financing pay payment online forms ' +
  'welcome hello thank thanks click here view see all best top award awards certified board member american association academy society college university school ' +
  'emergency same day free consultation request quote get started visit location locations hours open closed directions copyright reserved rights website design powered ' +
  'chief executive officer president owner founder director manager doctor doctors physician surgeon hygienist assistant coordinator receptionist front desk ' +
  'invisalign botox crown crowns bridge veneers whitening root canal cleaning exam exams sedation oral surgery periodontics endodontics prosthodontics ' +
  'real estate auto repair plumbing heating cooling roofing restaurant bar grill cafe coffee kitchen').split(' '));
const TITLE_WORDS = ['Owner', 'Founder', 'Co-Founder', 'Cofounder', 'Co-founder', 'President', 'CEO', 'Principal', 'Managing Partner', 'Proprietor', 'Owner/Operator', 'Managing Director', 'Lead Dentist', 'Practice Owner', 'Medical Director', 'Clinical Director', 'Head Chef', 'Executive Chef', 'Broker', 'Managing Broker', 'Founding Partner', 'Senior Partner'];
const DEGREES = 'D\\.?D\\.?S\\.?|D\\.?M\\.?D\\.?|M\\.?D\\.?|D\\.?O\\.?|D\\.?C\\.?|D\\.?V\\.?M\\.?|O\\.?D\\.?|D\\.?P\\.?M\\.?|Ph\\.?D\\.?|Esq\\.?|CPA|DPT|PT|NP|FNP|PA-C|LAc|DNP|MSD|MS|FAGD|MAGD';
const NAME = "([A-Z][a-z]{1,14}(?:-[A-Z][a-z]+)?)(?:\\s+[A-Z]\\.?)?\\s+((?:Mc|Mac|O'|De|Di|Van|Le|La)?[A-Z][a-zA-Z'\\-]{1,24})";
function titleAlt(list) {
  const v = new Set();
  list.forEach((t) => { v.add(t); v.add(t.toLowerCase()); v.add(t.toUpperCase()); });
  return [...v].map((t) => t.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')).join('|');
}
const TITLES = titleAlt(TITLE_WORDS);
const PATTERNS = [
  { re: new RegExp('\\b(' + TITLES + ')\\s*(?:[:,\\-–—|]|is|of[^\\n]{0,40}?[:,\\-–—])?\\s*(?:Dr\\.?\\s+)?' + NAME, 'g'), score: 6, title: (m) => m[1], f: 2, l: 3 },
  { re: new RegExp(NAME + '\\s*(?:,|\\-|–|—|\\||\\()\\s*(?:[^\\n]{0,30}?)\\b(' + TITLES + ')\\b', 'g'), score: 6, title: (m) => m[3], f: 1, l: 2 },
  { re: new RegExp('\\bDr\\.?\\s+' + NAME, 'g'), score: 3, title: () => 'Doctor', f: 1, l: 2, doctor: true },
  { re: new RegExp(NAME + ',?\\s+(' + DEGREES + ')(?![a-zA-Z])', 'g'), score: 3, title: (m) => m[3].replace(/\./g, '').toUpperCase(), f: 1, l: 2, doctorIf: (m) => /^(DDS|DMD|MD|DO|DC|DVM|OD|DPM|MSD)$/.test(m[3].replace(/\./g, '').toUpperCase()) },
  { re: new RegExp('\\b(?:Meet|meet|MEET)\\s+(?:Dr\\.?\\s+)?' + NAME, 'g'), score: 2, title: () => '', f: 1, l: 2 }
];
function okName(first, last) {
  if (!first || !last) return false;
  const f = first.toLowerCase(), l = last.toLowerCase();
  if (STOP.has(f) || STOP.has(l) || f === l) return false;
  if (first.length < 2 || last.length < 2) return false;
  if (/^(dr|mr|mrs|ms|miss|the|and)$/i.test(first)) return false;
  return true;
}
function addCand(cands, first, last, score, title, url, doctor) {
  if (!okName(first, last)) return;
  const key = (first + ' ' + last).toLowerCase();
  const c = cands[key] || (cands[key] = { first, last, score: 0, hits: 0, title: '', source: url, doctor: false });
  c.score += score; c.hits++;
  if (title && (!c.title || /owner|founder|president|ceo|principal|proprietor|partner|director/i.test(title))) c.title = c.title && !/owner|founder|president|ceo|principal|proprietor|partner|director/i.test(c.title) ? title : (c.title || title);
  if (doctor) c.doctor = true;
}
function jsonLdPeople(html, url, cands) {
  const blocks = html.match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const b of blocks) {
    let data;
    try { data = JSON.parse(b.replace(/^<script[^>]*>|<\/script>$/gi, '').trim()); } catch (e) { continue; }
    const walk = (o, role) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) return o.forEach((x) => walk(x, role));
      const t = [].concat(o['@type'] || []).join(' ');
      if (/Person|Physician|Dentist/.test(t) && typeof o.name === 'string') {
        const parts = o.name.replace(/^Dr\.?\s+/i, '').replace(/,.*$/, '').trim().split(/\s+/);
        if (parts.length >= 2) addCand(cands, parts[0], parts[parts.length - 1], role ? 8 : 3, role || o.jobTitle || '', url, /Dentist|Physician/.test(t) || /^Dr/i.test(o.name));
      }
      for (const k of Object.keys(o)) {
        if (k === 'founder' || k === 'founders') walk(o[k], 'Founder');
        else if (k === 'employee' || k === 'member' || k === 'author') walk(o[k], role);
        else if (typeof o[k] === 'object') walk(o[k], role);
      }
    };
    walk(data, '');
  }
}
function extractCandidates(html, url, cands, pageWeight) {
  jsonLdPeople(html, url, cands);
  const text = htmlText(html);
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text))) addCand(cands, m[p.f], m[p.l], p.score * pageWeight, p.title(m), url, p.doctorIf ? p.doctorIf(m) : p.doctor);
  }
  const ttl = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  const tm = new RegExp('(?:Dr\\.?\\s+)?' + NAME).exec(decodeEntities(ttl));
  if (tm) addCand(cands, tm[1], tm[2], 1, '', url, /Dr\.?\s/.test(ttl));
}
const LINK_RE = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
const PAGE_HINT = /(about|team|staff|doctor|dentist|meet|our-practice|our-story|who-we-are|leadership|founder|owner|bio|provider|physician|attorney|people|lawyer|our-firm|management|story|contact)/i;
function pickPages(home) {
  const base = hostOf(home.url);
  const found = new Map();
  let m;
  LINK_RE.lastIndex = 0;
  while ((m = LINK_RE.exec(home.html))) {
    let href;
    try { href = new URL(decodeEntities(m[1]), home.url).href.split('#')[0]; } catch (e) { continue; }
    if (hostOf(href) !== base || !/^https?:/.test(href)) continue;
    if (/\.(pdf|jpe?g|png|gif|webp|svg|zip|mp4|docx?)(\?|$)/i.test(href)) continue;
    const label = htmlText(m[2]).trim();
    const hay = href.replace(/^https?:\/\/[^/]+/, '') + ' ' + label;
    if (!PAGE_HINT.test(hay)) continue;
    let pri = /contact/i.test(hay) ? 1 : 3;
    if (/doctor|dentist|meet|owner|founder|team|staff|physician|attorney|people|provider|bio/i.test(hay)) pri = 5;
    else if (/about|story|who-we-are|leadership|our-practice|our-firm/i.test(hay)) pri = 4;
    if (!found.has(href) || found.get(href) < pri) found.set(href, pri);
  }
  return [...found.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]).filter((u) => u.replace(/\/$/, '') !== home.url.replace(/\/$/, '')).slice(0, 5);
}
const EMAIL_IN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
async function findOwnerName(website) {
  const start = /^https?:\/\//i.test(website) ? website : 'https://' + website;
  let home = await fetchPage(start);
  if (!home && /^https:/.test(start)) home = await fetchPage(start.replace(/^https:/, 'http:'));
  if (!home) return { error: 'website did not load', candidates: [], emails: [] };
  const cands = {};
  const emails = new Set();
  const collectEmails = (html) => (decodeEntities(html).match(EMAIL_IN) || []).forEach((e) => emails.add(e.toLowerCase().replace(/^(u00[0-9a-f]{2})+/, '')));
  extractCandidates(home.html, home.url, cands, 1);
  collectEmails(home.html);
  let pages = pickPages(home);
  if (!pages.length) {
    const root = home.url.replace(/^(https?:\/\/[^/]+).*$/, '$1');
    pages = ['/about', '/about-us', '/our-team', '/meet-the-doctor'].map((p) => root + p);
  }
  const results = await Promise.all(pages.map((u) => fetchPage(u, 8000)));
  results.forEach((pg) => { if (pg) { extractCandidates(pg.html, pg.url, cands, /contact/i.test(pg.url) ? 1 : 1.5); collectEmails(pg.html); } });
  const list = Object.values(cands).filter((c) => c.score >= 3 || (c.hits >= 2 && c.score >= 2)).sort((a, b) => b.score - a.score);
  return { candidates: list.slice(0, 5), emails: [...emails], pages_checked: 1 + results.filter(Boolean).length };
}

// ---- step 4: guess & verify ----
function slug(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, ''); }
function permutations(first, last, doctor) {
  const f = slug(first), l = slug(last);
  if (!f || !l) return [];
  const list = [f, f + '.' + l, f[0] + l, f + l, l, f + l[0], f[0] + '.' + l, f + '_' + l, l + '.' + f, l + f[0]];
  if (doctor) list.splice(2, 0, 'dr' + l, 'dr.' + l, 'doctor' + l, 'dr' + f);
  return [...new Set(list)];
}
function nameMatchesEmail(local, first, last) {
  const lp = slug(local), f = slug(first), l = slug(last);
  if (!lp || !f || !l) return false;
  return lp.includes(l) || lp === f || lp === f + l[0] || lp.startsWith(f + l.slice(0, 2)) || (lp.includes(f) && lp.length <= f.length + 3);
}
async function findOwner(input) {
  input = input || {};
  const maxChecks = Math.max(1, Math.min(12, parseInt(input.max_checks, 10) || 8));
  const website = String(input.website || '').trim().split('?')[0];
  const knownEmails = [].concat(input.emails || []).map((e) => String(e).trim().toLowerCase()).filter((e) => /@/.test(e));
  let domain = String(input.domain || '').trim().toLowerCase().replace(/^www\./, '');
  const siteHost = hostOf(website);
  if (!domain && siteHost && !SITE_HOSTS.test(siteHost)) domain = siteHost;
  if (!domain) {
    const custom = knownEmails.map((e) => e.split('@')[1]).find((d) => d && !FREE_MAIL.has(d));
    if (custom) domain = custom;
  }
  const out = { website: website || null, domain: domain || null, owner_name: '', owner_title: '', owner_email: '', owner_email_status: '', name_source: '', candidates: [], tried: [], checks_used: 0 };
  if (!domain) { out.owner_email_status = 'no website domain'; return out; }

  const ck = 'o:' + domain + '|' + (input.owner_name || '');
  const cached = ocache.owners[ck];
  if (cached && cached.t > Date.now() - 30 * 864e5 && input.no_cache !== true) return Object.assign({}, cached.v, { checks_used: 0, cached: true });

  // free DNS check first: no mail server -> stop, nothing spent
  const dinfo = await checkDomain(domain, { catchAllTest: false });
  out.domain_info = dinfo;
  if (!dinfo.has_mx) { out.owner_email_status = 'skipped: ' + (dinfo.reason || 'no mail server'); return out; }

  // owner name: given, or from the website
  let first = '', last = '', title = '', doctor = false;
  if (input.owner_name) {
    const parts = String(input.owner_name).replace(/^Dr\.?\s+/i, '').replace(/,.*$/, '').trim().split(/\s+/);
    first = parts[0] || ''; last = parts.length > 1 ? parts[parts.length - 1] : ''; doctor = /^Dr/i.test(input.owner_name);
    out.name_source = 'given';
  } else if (website && siteHost && !SITE_HOSTS.test(siteHost)) {
    const found = await findOwnerName(website);
    out.candidates = (found.candidates || []).map((c) => ({ name: (c.doctor ? 'Dr. ' : '') + c.first + ' ' + c.last, title: c.title, score: Math.round(c.score), source: c.source }));
    (found.emails || []).forEach((e) => { if (!knownEmails.includes(e)) knownEmails.push(e); });
    const best = (found.candidates || [])[0];
    if (best) { first = best.first; last = best.last; title = best.title; doctor = best.doctor; out.name_source = best.source; }
    if (found.error) out.website_error = found.error;
  }
  if (!first) { out.owner_email_status = 'no owner name found'; return out; }
  out.owner_name = (doctor ? 'Dr. ' : '') + first + ' ' + last;
  out.owner_title = title || (doctor ? 'Doctor' : '');

  // an email on the website/lead that matches the owner's name?
  const onDomain = knownEmails.filter((e) => e.endsWith('@' + domain));
  const match = onDomain.find((e) => nameMatchesEmail(e.split('@')[0], first, last)) || knownEmails.find((e) => FREE_MAIL.has(e.split('@')[1]) && nameMatchesEmail(e.split('@')[0], first, last));
  if (match) {
    const r = await verifyEmail(match);
    out.checks_used += 1;
    out.tried.push({ email: match, status: r.status });
    if (verdictOf(r.status) !== 'do_not_send') {
      out.owner_email = match;
      out.owner_email_status = r.status.startsWith('valid') ? 'confirmed (found on website)' : 'found on website (' + r.status + ')';
      return finish(out, ck);
    }
  }

  // catch-all test (1 check, cached per domain)
  const full = await checkDomain(domain);
  out.checks_used += full.checks_used;
  out.domain_info = full;
  const perms = permutations(first, last, doctor);
  if (!full.verifiable) {
    out.owner_email = perms.length ? perms[0] + '@' + domain : '';
    out.owner_email_status = out.owner_email ? 'unconfirmed best guess (' + (full.reason || 'domain cannot be verified') + ')' : 'not found';
    return finish(out, ck);
  }
  for (const p of perms) {
    if (out.checks_used >= maxChecks) break;
    const email = p + '@' + domain;
    const r = await verifyEmail(email);
    out.checks_used += 1;
    out.tried.push({ email, status: r.status });
    if (r.status.startsWith('valid')) { out.owner_email = email; out.owner_email_status = 'confirmed'; return finish(out, ck); }
    if (r.status.startsWith('catch-all')) {
      ocache.domains[domain] = { t: Date.now(), v: Object.assign({}, full, { catch_all: true, verifiable: false, reason: 'catch-all: accepts every address, cannot confirm' }) };
      saveOcache();
      out.owner_email = perms[0] + '@' + domain; out.owner_email_status = 'unconfirmed best guess (catch-all)';
      return finish(out, ck);
    }
  }
  out.owner_email_status = out.checks_used >= maxChecks ? 'not found (check limit reached)' : 'not found';
  return finish(out, ck);
}
function finish(out, ck) {
  if (!/unknown|busy/.test(JSON.stringify(out.tried))) { ocache.owners[ck] = { t: Date.now(), v: Object.assign({}, out) }; saveOcache(); }
  return out;
}
