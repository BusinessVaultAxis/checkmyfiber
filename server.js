import express from 'express';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { latLngToCell, gridDisk, cellToLatLng } from 'h3-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const SHEET_WEBHOOK = process.env.SHEET_WEBHOOK || '';
const SHEET_SECRET = process.env.SHEET_SECRET || '';

// coverage: { asOf, isps: {key: displayName}, hex: { h3: [[ispKey, maxDown, homes], ...] } }
const cov = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'data/coverage.json.gz'))));
const hexMap = new Map(Object.entries(cov.hex));
console.log(`coverage loaded: ${hexMap.size} hexes, as of ${cov.asOf}`);


// ---------- built-in stats (no cookies, no IPs) ----------
const STATS_DIR = process.env.STATS_DIR || '/data';
const STATS_FILE = path.join(STATS_DIR, 'stats.json');
let stats = { days: {} };
try { stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); } catch {}
if (stats.v !== 2) stats = { v: 2, days: {}, recent: [] };
// One-time fix: the Nov 27 (referral page) and Nov 28 (homepage) leads were the owner's own tests.
stats.fixes ||= [];
if (!stats.fixes.includes('test-leads-1127-1128')) {
  for (const day of ['2026-11-27', '2026-11-28']) { const d = stats.days[day]; if (!d || !d.leads) continue; d.leads--; for (const g of [d.pages, d.sources]) for (const v of Object.values(g || {})) if (v.leads) { v.leads--; break; } }
  stats.fixes.push('test-leads-1127-1128');
}
// Address checks are kept 90 days, then deleted (see privacy policy).
const ADDR_DAYS = 90;
stats.addrs = (stats.addrs || []).filter(a => Date.now() - a.t < ADDR_DAYS * 864e5);
stats.sessions ||= []; // v2: only real (JS-running, non-owner) visitors counted
let dirty = false;
setInterval(() => { if (!dirty) return; try { fs.mkdirSync(STATS_DIR, { recursive: true }); fs.writeFileSync(STATS_FILE, JSON.stringify(stats)); dirty = false; } catch (e) { console.error('stats save', e.message); } }, 30000).unref();
const BOT = /bot|crawl|spider|slurp|preview|monitor|curl|wget|python|headless|lighthouse|facebookexternalhit|google|bing|yandex|ahrefs|semrush|uptime|scan|httpclient|axios|node-fetch|go-http|java|okhttp/i;
const isOwner = req => /(?:^|;\s*)mfc_owner=1/.test(req.get('cookie') || '');
const device = req => /mobile|iphone|android/i.test(req.get('user-agent') || '') ? 'mobile' : 'desktop';
const crypto = await import('node:crypto');
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
function bump(kind, page, source, req) {
  if (req && (isOwner(req) || BOT.test(req.get('user-agent') || ''))) return;
  const d = (stats.days[today()] ||= { views: 0, checks: 0, leads: 0, uniq: [], mobile: 0, pages: {}, sources: {}, results: {} });
  d[kind]++;
  if (req) {
    if (kind === 'views') {
      const h = crypto.createHash('sha256').update(today() + (req.ip || '') + (req.get('user-agent') || '') + (process.env.STATS_KEY || '')).digest('hex').slice(0, 10);
      if (!d.uniq.includes(h)) { d.uniq.push(h); if (device(req) === 'mobile') d.mobile++; }
    }
    stats.recent.unshift({ t: Date.now(), kind, page, source, device: device(req) });
    stats.recent.length = Math.min(stats.recent.length, 60);
  }
  const pg = (d.pages[page] ||= { views: 0, checks: 0, leads: 0 }); pg[kind]++;
  const sr = (d.sources[source] ||= { views: 0, checks: 0, leads: 0 }); sr[kind]++;
  dirty = true;
}
function srcOf(req) {
  const q = req.query.src || req.query.utm_source;
  if (q) return String(q).slice(0, 60);
  try { const h = new URL(req.get('referer')).hostname; if (!h.endsWith(req.hostname)) return h.replace(/^www\./, '').slice(0, 60); } catch {}
  return 'direct';
}
const pageKey = p => String(p || '/').split('?')[0].slice(0, 120);

const app = express();
// One URL per page: /page/ -> /page (301), keeping any ?query. Without this, slash versions load as duplicate pages.
app.use((req, res, next) => { if (req.path.length > 1 && req.path.endsWith('/') && (req.method === 'GET' || req.method === 'HEAD')) { const q = req.url.slice(req.path.length); return res.redirect(301, req.path.replace(/\/+$/, '') + q); } next(); });
app.disable('x-powered-by');
// PREVIEW=1: isolated redesign preview. Never indexed, never delivers leads.
const PREVIEW = process.env.PREVIEW === '1';
if (PREVIEW) app.use((req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
// www → apex
app.use((req, res, next) => req.hostname?.startsWith('www.') ? res.redirect(301, `https://${req.hostname.slice(4)}${req.originalUrl}`) : next());
app.use(express.json({ limit: '20kb' }));

function lookup(lat, lng) {
  const cell = latLngToCell(lat, lng, 8);
  const exact = hexMap.get(cell) || [];
  if (exact.length) return { level: 'exact', rows: exact };
  const near = new Map();
  for (const c of gridDisk(cell, 1)) {
    for (const [k, down, homes] of hexMap.get(c) || []) {
      const p = near.get(k);
      if (!p || down > p[1]) near.set(k, [k, down, homes]);
    }
  }
  return { level: near.size ? 'nearby' : 'none', rows: [...near.values()] };
}

async function censusGeocode(address) {
  const u = new URL('https://geocoding.geo.census.gov/geocoder/locations/onelineaddress');
  u.searchParams.set('address', address);
  u.searchParams.set('benchmark', 'Public_AR_Current');
  u.searchParams.set('format', 'json');
  const r = await fetch(u, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('geocoder ' + r.status);
  const m = (await r.json())?.result?.addressMatches?.[0];
  if (!m) return null;
  return { matched: m.matchedAddress, lat: m.coordinates.y, lng: m.coordinates.x, zip: m.addressComponents?.zip, state: m.addressComponents?.state, city: m.addressComponents?.city, via: 'census' };
}
const inUS = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && lat > 17 && lat < 72 && lng > -180 && lng < -64;
const ST = {alabama:'AL',alaska:'AK',arizona:'AZ',arkansas:'AR',california:'CA',colorado:'CO',connecticut:'CT',delaware:'DE','district of columbia':'DC',florida:'FL',georgia:'GA',hawaii:'HI',idaho:'ID',illinois:'IL',indiana:'IN',iowa:'IA',kansas:'KS',kentucky:'KY',louisiana:'LA',maine:'ME',maryland:'MD',massachusetts:'MA',michigan:'MI',minnesota:'MN',mississippi:'MS',missouri:'MO',montana:'MT',nebraska:'NE',nevada:'NV','new hampshire':'NH','new jersey':'NJ','new mexico':'NM','new york':'NY','north carolina':'NC','north dakota':'ND',ohio:'OH',oklahoma:'OK',oregon:'OR',pennsylvania:'PA','rhode island':'RI','south carolina':'SC','south dakota':'SD',tennessee:'TN',texas:'TX',utah:'UT',vermont:'VT',virginia:'VA',washington:'WA','west virginia':'WV',wisconsin:'WI',wyoming:'WY','puerto rico':'PR'};
async function photonGeocode(address) {
  const r = await fetch('https://photon.komoot.io/api/?limit=1&lang=en&bbox=-180,17,-64,72&q=' + encodeURIComponent(address), { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'MyFiberCheck/1.0 (contact@myfibercheck.com)' } });
  if (!r.ok) return null;
  const f = (await r.json())?.features?.[0]; const p = f?.properties;
  if (!p || p.countrycode !== 'US' || !p.street || !p.housenumber) return null;
  if ((address.match(/\d+/) || [''])[0] !== String(p.housenumber).match(/\d+/)?.[0]) return null; // must be the same house number
  const [lng, lat] = f.geometry.coordinates; if (!inUS(lat, lng)) return null;
  const st = ST[String(p.state || '').toLowerCase()] || p.state;
  return { matched: [[p.housenumber, p.street].filter(Boolean).join(' '), p.city || p.town || p.village || p.county, [st, p.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', '), lat, lng, zip: p.postcode, state: st, via: 'photon' };
}
const stripUnit = a => a.replace(/\s*(,\s*)?(apt|apartment|unit|ste|suite|lot|#|bldg|building|fl|floor|rm|room)\.?\s*#?\s*[\w-]+/i, '').replace(/\s+,/g, ',').trim();
// Census first (most precise), then without unit number, then the coordinates of the suggestion the visitor picked, then a second geocoder
async function geocode(address, hint) {
  let g = null;
  try { g = await censusGeocode(address); } catch {}
  if (!g) { const s2 = stripUnit(address); if (s2 !== address) try { g = await censusGeocode(s2); } catch {} }
  if (!g && hint && inUS(+hint.lat, +hint.lng)) g = { matched: String(hint.label || address).slice(0, 200), lat: +hint.lat, lng: +hint.lng, zip: String(hint.zip || '').slice(0, 10), state: String(hint.state || '').slice(0, 20), via: hint.approx ? 'pick-street' : 'pick' };
  if (!g) try { g = await photonGeocode(address); } catch {}
  return g;
}

// Saves the address someone checked (no name, phone or email: we don't have those unless they submit).
function logAddr(req, o) {
  if (isOwner(req) || BOT.test(req.get('user-agent') || '')) return;
  stats.addrs ||= []; stats.addrs.unshift({ t: Date.now(), ...o, page: pageKey(req.body?.page), src: String(req.body?.source || 'direct').slice(0, 60) });
  const cut = Date.now() - ADDR_DAYS * 864e5; while (stats.addrs.length && (stats.addrs.length > 5000 || stats.addrs.at(-1).t < cut)) stats.addrs.pop();
  dirty = true;
}
// Backup route for address suggestions when the visitor's browser can't reach Photon directly.
const sugCache = new Map();
app.get('/api/suggest', async (req, res) => {
  const q = String(req.query.q || '').slice(0, 120); if (q.length < 4) return res.json({ features: [] });
  if (sugCache.has(q)) return res.json(sugCache.get(q));
  try {
    const u = 'https://photon.komoot.io/api/?limit=10&lang=en&layer=house&layer=street&bbox=-170,18,-65,72&q=' + encodeURIComponent(q);
    const r = await fetch(u, { signal: AbortSignal.timeout(3500), headers: { 'User-Agent': 'MyFiberCheck/1.0 (myfibercheck.com)' } });
    if (!r.ok) throw new Error('http ' + r.status);
    const d = await r.json(); if (sugCache.size > 2000) sugCache.clear(); sugCache.set(q, d); res.json(d);
  } catch (e) { console.log('suggest backup failed:', e.message); res.status(502).json({ features: [] }); }
});
app.post('/api/check', async (req, res) => {
  const address = String(req.body?.address || '').trim().slice(0, 200);
  if (address.length < 5) return res.status(400).json({ error: 'Please enter your street address.' });
  try {
    const g = await geocode(address, req.body?.hint);
    if (!g) { const d = stats.days[today()]; if (d && !isOwner(req)) d.results.unplaced = (d.results.unplaced || 0) + 1; logAddr(req, { a: address, level: 'not found' }); return res.json({ found: false }); }
    let { level, rows } = lookup(g.lat, g.lng);
    if (g.via === 'pick-street' && level === 'exact') level = 'nearby'; // street-level location only, so never claim the exact house
    const providers = rows
      .sort((a, b) => b[1] - a[1])
      .map(([k, down]) => ({ name: cov.isps[k], down }));
    bump('checks', pageKey(req.body?.page), String(req.body?.source || 'direct').slice(0, 60), req);
    const d = stats.days[today()]; if (d && !isOwner(req)) { d.results[level] = (d.results[level] || 0) + 1; d.states ||= {}; if (g.state) d.states[g.state] = (d.states[g.state] || 0) + 1; d.provs ||= {}; for (const p of providers) d.provs[p.name] = (d.provs[p.name] || 0) + 1; if (level !== 'exact' && g.zip) { d.misszip ||= {}; const k = level + ' ' + (g.state || '') + ' ' + g.zip; d.misszip[k] = (d.misszip[k] || 0) + 1; } }
    logAddr(req, { a: g.matched || address, zip: g.zip, st: g.state, level, provs: providers.map(p => p.name).join(', ') });
    res.json({ found: true, matched: g.matched, zip: g.zip, state: g.state, level, providers });
  } catch (e) {
    console.error('check failed', e.message);
    res.status(502).json({ error: 'We could not look that up right now. Please try again.' });
  }
});

// ---------- instant phone alerts (ntfy app) ----------
// No personal details are sent: no name, phone or address. Full lead is in the email/Sheet.
const NTFY_TOPIC = process.env.NTFY_TOPIC || '';
function pushAlert(title, body) {
  if (!NTFY_TOPIC) return;
  fetch('https://ntfy.sh/' + encodeURIComponent(NTFY_TOPIC), { method: 'POST', headers: { Title: title, Priority: 'urgent', Tags: 'rotating_light', Click: 'https://mail.google.com/mail/u/0/#inbox' }, body, signal: AbortSignal.timeout(8000) })
    .catch(e => console.error('ntfy alert failed:', e.message));
}

app.post('/api/lead', async (req, res) => {
  const b = req.body || {};
  const clean = (v, n = 120) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);
  const lead = {
    secret: SHEET_SECRET,
    name: clean(b.name, 60),
    phone: clean(b.phone, 30),
    email: clean(b.email, 120),
    address: clean(b.address, 200),
    matched: clean(b.matched, 200),
    zip: clean(b.zip, 10),
    state: clean(b.state, 4),
    status: clean(b.status, 40),
    providers: clean(b.providers, 300),
    source: clean(b.source, 80) + (b.page && b.page !== '/' ? ' · ' + clean(b.page, 100) : ''),
    consent: b.consent === true ? 'yes' : 'no',
    page: clean(b.page, 200),
  };
  if (lead.phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'Please add a 10-digit mobile number.' });
  if (lead.consent !== 'yes') return res.status(400).json({ error: 'Please check the box so we can text you.' });
  if (b.website) return res.json({ ok: true }); // honeypot
  if (PREVIEW) { console.log('PREVIEW lead (not delivered):', lead.name); return res.json({ ok: true, preview: true }); }
  pushAlert('New MyFiberCheck lead', [lead.status, (lead.providers || '').replace(/\s*\([^)]*\)/g, ''), lead.state].filter(Boolean).join(' · ') + '\nCheck your email for details and reply fast.');
  try {
    if (!SHEET_WEBHOOK) throw new Error('SHEET_WEBHOOK not set');
    const r = await fetch(SHEET_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(lead), redirect: 'manual', signal: AbortSignal.timeout(15000) });
    // Apps Script runs doPost, then answers 302 to its output page
    if (!(r.ok || r.status === 302)) throw new Error('sheet ' + r.status);
    bump('leads', pageKey(b.page), String(b.source || 'direct').slice(0, 60), req);
    res.json({ ok: true });
  } catch (e) {
    console.error('LEAD NOT SAVED', e.message, JSON.stringify({ ...lead, secret: undefined }));
    res.status(502).json({ error: 'Something went wrong saving your request. Please call or text us.' });
  }
});

// ---------- text / call taps: logged to the Sheet + email as leads (they reach out by text or phone) ----------
const tapSeen = new Map();
app.post('/api/tap', express.json({ type: '*/*', limit: '4kb' }), async (req, res) => {
  res.status(204).end();
  if (isOwner(req) || BOT.test(req.get('user-agent') || '') || PREVIEW) return;
  const ip = req.ip || ''; const t = tapSeen.get(ip); if (t && Date.now() - t < 10 * 60e3) return; tapSeen.set(ip, Date.now());
  const b = req.body || {}, clean = (v, n = 120) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);
  const kind = b.kind === 'call' ? 'CALL TAP' : 'TEXT TAP';
  const lead = { secret: SHEET_SECRET, name: `(${kind.toLowerCase()} - check your ${b.kind === 'call' ? 'calls' : 'texts'})`, phone: '', email: '',
    address: clean(b.address, 200), matched: clean(b.matched, 200), zip: clean(b.zip, 10), state: clean(b.state, 4),
    status: `${kind}${b.status ? ' · ' + clean(b.status, 30) : ''}`, providers: clean(b.providers, 300),
    source: clean(b.source, 80) + (b.page && b.page !== '/' ? ' · ' + clean(b.page, 100) : '') + (b.where ? ' · tapped: ' + clean(b.where, 40) : ''),
    consent: 'n/a (they contacted us)', page: clean(b.page, 200) };
  try {
    if (!SHEET_WEBHOOK) return;
    const r = await fetch(SHEET_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(lead), redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (!(r.ok || r.status === 302)) throw new Error('sheet ' + r.status);
  } catch (e) { console.error('TAP NOT SAVED', e.message); }
});

// ---------- customer referrals ----------
const REFER_TPL = fs.readFileSync(path.join(__dirname, 'views/refer.html'), 'utf8');
// $100 holiday reward through Dec 31, 2026 (Eastern), then $50. The page itself switches on its own too.
const promoOn = () => Date.now() < Date.parse('2027-01-01T00:00:00-05:00');
app.get(['/refer', '/refer/:rep'], (req, res) => {
  const html = promoOn() ? REFER_TPL : REFER_TPL
    .replace('content="Get $100 for every friend who gets fiber"', 'content="Get $50 for every friend who gets fiber"')
    .replace('<title>Get $100', '<title>Get $50');
  res.set('Cache-Control', 'no-cache').send(html.replace('https://myfibercheck.com/refer-card.png', `${origin(req)}/refer-card-${promoOn() ? 100 : 50}.png`));
});

app.post('/api/referral', async (req, res) => {
  const b = req.body || {}, f = b.friend || {}, me = b.referrer || {};
  const clean = (v, n = 120) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);
  if (b.website) return res.json({ ok: true }); // honeypot
  if (PREVIEW) return res.json({ ok: true, preview: true });
  const friendName = clean(f.name, 60), friendPhone = clean(f.phone, 30);
  const refName = clean(me.name, 60), refPhone = clean(me.phone, 30);
  if (!friendName || friendPhone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: "Please add your friend's name and a 10-digit phone number." });
  if (!refName || refPhone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'Please add your name and a 10-digit phone number.' });
  pushAlert('New MyFiberCheck referral', 'Check your email for details and reach out fast.');
  const rep = clean(b.rep, 40);
  const extras = [
    f.interest?.length && 'Wants: ' + clean([].concat(f.interest).join(', '), 80),
    f.time && 'Best time: ' + clean(f.time, 30),
    f.rel && 'Relationship: ' + clean(f.rel, 30),
    f.notes && 'Notes: ' + clean(f.notes, 300),
  ].filter(Boolean).join(' | ');
  const lead = {
    secret: SHEET_SECRET,
    name: friendName,
    phone: friendPhone,
    email: clean(f.email, 120),
    address: clean(f.addr, 200),
    matched: '', zip: '', state: '',
    status: 'Referral',
    providers: extras,
    source: `Referral from ${refName} ${refPhone}` + (rep ? ` · rep ${rep}` : '') + (b.reward ? ` · reward ${clean(b.reward, 8)}` : ''),
    consent: 'via referrer',
    page: clean(b.page, 100) || '/refer',
    // extra fields for a Referrals tab, if the sheet script uses them
    type: 'referral', referrer_name: refName, referrer_phone: refPhone, rep, reward: clean(b.reward, 8),
  };
  try {
    if (!SHEET_WEBHOOK) throw new Error('SHEET_WEBHOOK not set');
    const r = await fetch(SHEET_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(lead), redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (!(r.ok || r.status === 302)) throw new Error('sheet ' + r.status);
    bump('leads', '/refer', 'referral' + (rep ? ':' + rep : ''), req);
    res.json({ ok: true });
  } catch (e) {
    console.error('REFERRAL NOT SAVED', e.message, JSON.stringify({ ...lead, secret: undefined }));
    res.status(502).json({ error: 'Something went wrong saving your referral.' });
  }
});


// ---------- visitor sessions (from /t.js) ----------
const STEPS = [['view','Landed on the site'],['engaged','Scrolled or interacted'],['addr_focus','Clicked the address box'],['addr_typed','Typed an address'],['check_submit','Pressed "Check my address"'],['check_result','Saw their result'],['name_focus','Started the contact form'],['phone_focus','Clicked the phone field'],['consent_on','Checked the consent box'],['lead_submit','Pressed the submit button'],['lead_ok','Became a lead']];
const sessIdx = new Map(stats.sessions.map(x => [x.id, x]));
function uaInfo(ua) {
  const os = /iphone|ipad|ipod/i.test(ua) ? 'iOS' : /android/i.test(ua) ? 'Android' : /mac os x/i.test(ua) ? 'Mac' : /windows/i.test(ua) ? 'Windows' : /cros/i.test(ua) ? 'ChromeOS' : /linux/i.test(ua) ? 'Linux' : 'Other';
  const br = /FBAN|FBAV|FB_IAB/i.test(ua) ? 'Facebook app' : /Instagram/i.test(ua) ? 'Instagram app' : /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : 'Other';
  return { os, br, headless: /headless|phantom|puppeteer|playwright|lighthouse/i.test(ua) };
}
app.post('/api/e', express.text({ type: '*/*', limit: '4kb' }), (req, res) => {
  res.status(204).end();
  if (isOwner(req)) return;
  const ua = req.get('user-agent') || ''; if (BOT.test(ua)) return;
  let b; try { b = JSON.parse(req.body || '{}'); } catch { return; }
  const id = String(b.sid || '').slice(0, 16), e = String(b.e || '').slice(0, 24); if (!id || !e) return;
  const now = Date.now(), page = pageKey(b.page), d = b.d && typeof b.d === 'object' ? b.d : {};
  let x = sessIdx.get(id);
  if (!x) {
    if (e !== 'view') return;
    const u = uaInfo(ua);
    x = { id, start: now, last: now, page, pages: [page], source: String(d.source || 'direct').slice(0, 60), refHost: String(d.refHost || '').slice(0, 80), ref: String(d.ref || '').slice(0, 200),
      utm: d.utm || {}, tz: String(d.tz || '').slice(0, 40), lang: String(d.lang || '').slice(0, 12), scr: String(d.scr || '').slice(0, 12), vp: String(d.vp || '').slice(0, 12),
      device: device(req), os: u.os, br: u.br, auto: !!d.wd || u.headless, newVisit: !!d.newVisit,
      loc: [req.get('cf-ipcity'), req.get('cf-region-code') || req.get('cf-region'), req.get('cf-ipcountry')].filter(Boolean).join(', '),
      ev: [], secs: 0, scroll: 0 };
    stats.sessions.unshift(x); sessIdx.set(id, x);
    if (stats.sessions.length > 5000) sessIdx.delete(stats.sessions.pop().id);
    bump('views', page, x.source, req);
  } else if (e === 'view' && !x.pages.includes(page)) { x.pages.push(page); bump('views', page, x.source, req); }
  x.last = now;
  if (e === 'leave') { x.secs = Math.max(x.secs, Math.min(+d.secs || 0, 7200), Math.round((now - x.start) / 1000)); x.scroll = Math.max(x.scroll, Math.min(+d.scroll || 0, 100)); }
  else if (e !== 'view' && x.ev.length < 60) {
    if ((e === 'text_tap' || e === 'call_tap') && !x.ev.some(([, n]) => n === 'text_tap' || n === 'call_tap')) {
      const lv = (x.ev.find(([, n]) => n.startsWith('check_result:')) || [, ''])[1].split(':')[1];
      pushAlert(e === 'text_tap' ? 'Someone tapped "Text us" on MyFiberCheck' : 'Someone tapped "Call" on MyFiberCheck', (e === 'text_tap' ? 'Check your texts at (917) 720-6053 now.' : 'Watch for a call to (917) 720-6053.') + (lv ? ' Their address check: ' + lv + '.' : ''));
    }
    const extra = d.level ? ':' + d.level : d.why ? ':' + d.why : d.msg ? ':' + String(d.msg).slice(0, 40) : '';
    x.ev.push([Math.round((now - x.start) / 1000), e + extra]);
  }
  dirty = true;
});

// page-view beacon: sent by the page's own script, so only real browsers are counted
app.post('/api/v', express.text({ type: '*/*', limit: '2kb' }), (req, res) => {
  let b = {}; try { b = JSON.parse(req.body || '{}'); } catch {}
  bump('views', pageKey(b.page), String(b.source || 'direct').slice(0, 60), req);
  res.status(204).end();
});

app.get('/healthz', (_q, r) => r.send('ok'));

// ---------- pages ----------
const TPL = fs.readFileSync(path.join(__dirname, 'views/page.html'), 'utf8');
const cities = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/cities.json'), 'utf8'));
const INDEX_MIN = 2000; // homes with fiber needed for a city page to be indexed
const STATES = {AL:'Alabama',AK:'Alaska',AZ:'Arizona',AR:'Arkansas',CA:'California',CO:'Colorado',CT:'Connecticut',DE:'Delaware',DC:'District of Columbia',FL:'Florida',GA:'Georgia',HI:'Hawaii',ID:'Idaho',IL:'Illinois',IN:'Indiana',IA:'Iowa',KS:'Kansas',KY:'Kentucky',LA:'Louisiana',ME:'Maine',MD:'Maryland',MA:'Massachusetts',MI:'Michigan',MN:'Minnesota',MS:'Mississippi',MO:'Missouri',MT:'Montana',NE:'Nebraska',NV:'Nevada',NH:'New Hampshire',NJ:'New Jersey',NM:'New Mexico',NY:'New York',NC:'North Carolina',ND:'North Dakota',OH:'Ohio',OK:'Oklahoma',OR:'Oregon',PA:'Pennsylvania',RI:'Rhode Island',SC:'South Carolina',SD:'South Dakota',TN:'Tennessee',TX:'Texas',UT:'Utah',VT:'Vermont',VA:'Virginia',WA:'Washington',WV:'West Virginia',WI:'Wisconsin',WY:'Wyoming'};
const byState = new Map();
for (const c of cities) { if (!byState.has(c.st)) byState.set(c.st, new Map()); byState.get(c.st).set(c.slug, c); }
const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const num = n => n.toLocaleString('en-US');
const spd = d => d >= 1000 ? (Math.round(d / 100) / 10) + ' Gig' : d + ' Mbps';
const pname = k => cov.isps[k];
const stateLinks = [...byState.keys()].sort().map(st => `<a href="/fiber-internet/${st.toLowerCase()}">${STATES[st] || st}</a>`).join(' ');
const STATES_HTML = `<p style="color:#fff;font-weight:700;margin-top:14px">Fiber internet by state</p><p class="states">${stateLinks}</p>`;
const origin = req => (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
app.set('trust proxy', true);

const PLANS = {
  att: { from: 35, tiers: [['300 Mbps', 35], ['500 Mbps', 50], ['1 Gig', 60]], note: '12-month promo prices with AutoPay & paperless bill' },
  vz: { from: 30, tiers: [['300 Mbps', 30], ['1 Gig', 80], ['2 Gig', 90]], note: 'with Auto Pay' },
  fr: { from: 44.99, tiers: [['500 Mbps', 44.99], ['1 Gig', 64.99], ['2 Gig', 79.99]], note: 'with AutoPay & paperless bill' },
  kn: { from: 39.99 }, bs: { from: 49 }, qf: { from: 50 }, fi: { from: 50 }, bp: { from: 40 }, tg: { from: 89 }, rp: { from: 40 }, w3: { from: 60 },
};
const money = n => '$' + (Number.isInteger(n) ? n : n.toFixed(2));
const UPDATED = 'December 2026';
const ALL_KEYS = ['kn','bs','vz','att','fr','qf','fi','bp','tg','rp','w3','pb'];
const SHORT = { kn: ['Kinetic'], bs: ['Brightspeed'], vz: ['Verizon Fios'], att: ['AT&T Fiber'], fr: ['Frontier'], qf: ['Quantum Fiber'], fi: ['Fidium'], bp: ['Bluepeak'], tg: ['Ting'], rp: ['Ripple'], w3: ['Wire3'], pb: ['Point Broadband', 'Clearwave'] };
// Provider logos (official files from each provider's own site). Display-only; names stay as alt text.
const LOGOS = { 'Kinetic': ['kinetic.svg', 26], 'Brightspeed': ['brightspeed.png', 22, 'sil'], 'Verizon Fios': ['verizon.svg', 21], 'AT&T Fiber': ['att.png', 34], 'Frontier': ['frontier.svg', 24, '', 'Frontier'], 'Quantum Fiber': ['quantum.svg', 30, 'sil'], 'Fidium': ['fidium.svg', 30], 'Bluepeak': ['bluepeak.svg', 20], 'Ting': ['ting.svg', 26], 'Ripple': ['ripple.svg', 38], 'Wire3': ['wire3.png', 26], 'Point Broadband': ['pointbroadband.png', 32] };
const stripItem = n => { const L = LOGOS[n]; if (!L) return `<li class="txt">${esc(n)}</li>`; return `<li><img src="/logos/${L[0]}" alt="${esc(n)}" height="${L[1]}" style="height:${L[1]}px" class="${L[2] || ''}" loading="lazy">${L[3] ? `<span>${esc(L[3])}</span>` : ''}</li>`; };
const stripHtml = (keys, label) => `<p class="stripl">${esc(label)}</p>\n<ul class="strip">${keys.flatMap(k => SHORT[k] || [pname(k)]).map(stripItem).join('')}</ul>`;
function botName(ua) {
  if (/googlebot|google-inspectiontool|adsbot-google/i.test(ua)) return 'Google';
  if (/bingbot|msnbot/i.test(ua)) return 'Bing';
  if (/facebookexternalhit|meta-externalagent/i.test(ua)) return 'Facebook link preview';
  if (/applebot/i.test(ua)) return 'Apple';
  if (/ahrefs|semrush|mj12|dotbot|rogerbot|screaming/i.test(ua)) return 'SEO tools';
  if (/gptbot|oai-searchbot|chatgpt-user/i.test(ua)) return 'AI: ChatGPT (OpenAI)';
  if (/claudebot|claude-searchbot|claude-user|anthropic/i.test(ua)) return 'AI: Claude (Anthropic)';
  if (/perplexity/i.test(ua)) return 'AI: Perplexity';
  if (/google-extended|gemini/i.test(ua)) return 'AI: Google Gemini';
  if (/amazonbot/i.test(ua)) return 'AI: Amazon';
  if (/ccbot|bytespider|meta-externalagent|cohere|diffbot|youbot/i.test(ua)) return 'AI: other';
  if (BOT.test(ua)) return 'Other bots';
  return null;
}
function render(req, o) {
  const bn = botName(req.get('user-agent') || '');
  if (bn) { const d = (stats.days[today()] ||= { views: 0, checks: 0, leads: 0, uniq: [], mobile: 0, pages: {}, sources: {}, results: {} }); d.bots ||= {}; d.bots[bn] = (d.bots[bn] || 0) + 1; if (bn === 'Google') { d.gpages ||= {}; d.gpages[pageKey(req.path)] = 1; } dirty = true; }
  const v = {
    TITLE: o.title, DESC: o.desc, H1: o.h1, LEDE: o.lede,
    CANON: origin(req) + (o.path || req.path), ROBOTS: o.noindex ? '<meta name="robots" content="noindex,follow">' : '',
    CITY: o.city || '', STRIP: stripHtml(o.strip || ALL_KEYS, o.stripLabel || 'Networks we check'), SCHEMA: o.schema ? `<script type="application/ld+json">${JSON.stringify(o.schema).replace(/</g, '\\u003c')}</script>` : '',
    STATES: STATES_HTML, REPNAME: esc(process.env.REP_NAME || 'Aidan'), REPTITLE: esc(process.env.REP_TITLE || 'Founder, MyFiberCheck'),
  };
  return TPL.replace(/\{\{(TITLE|DESC|H1|LEDE|CANON|ROBOTS|CITY|SCHEMA|STATES|STRIP|REPNAME|REPTITLE)\}\}/g, (_, k) => k === 'H1' ? esc(v.H1).replace(/(your (?:[^.?]* )?address[.?]?)/i, '<span class="hl">$1</span>').replace(/^(Fiber internet in )(.+)$/, '$1<span class="hl">$2</span>') : (k === 'TITLE' || k === 'DESC' || k === 'LEDE' || k === 'CANON') ? esc(v[k]) : v[k]);
}

app.get('/', (req, res) => res.send(render(req, {
  path: '/',
  title: 'Is Fiber Available at My Address? Free Check | MyFiberCheck',
  desc: 'Free fiber availability check. Enter your address to see which fiber internet providers report service on your block, then get your options by text.',
  h1: 'Find fiber internet at your address.',
  lede: 'Check participating fiber networks at your address for free. See preliminary results instantly and get confirmed options from our team.',
})));

// ---------- AT&T Fiber availability guide (matches "att fiber availability" searches) ----------
const ATT_CITIES = cities.filter(c => c.homes >= INDEX_MIN && STATES[c.st]).map(c => ({ c, n: (c.providers.find(p => p[0] === 'att') || [0, 0])[1] })).filter(x => x.n > 0).sort((a, b) => b.n - a.n);
const ATT_STATES = [...ATT_CITIES.reduce((m, x) => m.set(x.c.st, (m.get(x.c.st) || 0) + x.n), new Map())].sort((a, b) => b[1] - a[1]);
app.get('/att-fiber-availability', (req, res) => {
  const fl = ATT_CITIES.filter(x => x.c.st === 'FL').slice(0, 24), top = ATT_CITIES.slice(0, 30);
  const li = x => `<li><a href="/fiber-internet/${x.c.st.toLowerCase()}/${x.c.slug}">${esc(x.c.name.replace(/ city \(balance\)/i, '').replace(/\/.*$/, ''))}, ${x.c.st}</a></li>`;
  const faq = [
    ['How do I check if AT&T Fiber is available at my address?', 'Enter your home address in the checker above. We look up whether AT&T reports fiber service at your address on the FCC National Broadband Map, then our team confirms it with AT&T and texts you the plans actually available. It’s free and takes about 10 seconds.'],
    ['Why does AT&T Fiber show on my street but not my house?', 'Fiber is built street by street and building by building, so neighbors can have different options. Map data can also lag new construction. That’s why we confirm your exact address before you sign up.'],
    ['How much does AT&T Fiber cost?', `AT&T’s public offers start at ${PLANS.att.tiers.map(([sp, pz]) => `${money(pz)}/mo for ${sp}`).join(', ')} (${PLANS.att.note}). Prices and promotions vary by address; our team confirms yours.`],
    ['What if AT&T Fiber isn’t available at my address?', 'You may still have other fiber networks, or AT&T Internet Air, AT&T’s 5G home internet, from $55/mo where wireless coverage allows. Check your address and we’ll show every option we can find.'],
    ['Is MyFiberCheck part of AT&T?', 'No. MyFiberCheck is operated by Quota, an independent fiber sales company. We check availability across several fiber networks, including AT&T, and may be paid when you sign up through us.'],
  ];
  const city = `<section class="city">
<h2>Is AT&amp;T Fiber available at my address?</h2>
<p class="body">AT&amp;T reports fiber service to millions of homes, but coverage changes from one street to the next. The checker above looks up your exact address in FCC National Broadband Map data (June 2026) and shows whether AT&amp;T Fiber and other fiber networks report service there. If it does, our team confirms it and texts you your real plans and prices.</p>
<h3 style="font-size:20px;margin:28px 0 8px">AT&amp;T Fiber plans</h3>
<table><thead><tr><th>Plan</th><th>Starting price</th></tr></thead><tbody>${PLANS.att.tiers.map(([sp, pz]) => `<tr><td><strong>Internet ${esc(sp.replace(' Mbps', ''))}</strong> (${esc(sp)})</td><td>${money(pz)}/mo</td></tr>`).join('')}</tbody></table>
<p class="src" style="color:#4A5D70">From AT&amp;T’s public offers, ${esc(PLANS.att.note)}, checked ${UPDATED}. Faster plans may be available at your address.</p>
<h3 style="font-size:20px;margin:28px 0 8px">Where AT&amp;T Fiber is available in Florida</h3>
<ul class="links">${fl.map(li).join('')}</ul>
<h3 style="font-size:20px;margin:28px 0 8px">Top AT&amp;T Fiber cities nationwide</h3>
<ul class="links">${top.map(li).join('')}</ul>
<p class="body">AT&amp;T reports the most fiber coverage in ${ATT_STATES.slice(0, 6).map(([st]) => `<a href="/fiber-internet/${st.toLowerCase()}">${esc(STATES[st])}</a>`).join(', ')}.</p>
<p class="ccta"><a class="cta" href="#addr">Check AT&amp;T Fiber at my address →</a></p>
<h3 style="font-size:20px;margin:32px 0 0">AT&amp;T Fiber questions</h3>
<div class="faq">${faq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}</div>
<p class="src" style="color:#4A5D70">AT&amp;T and AT&amp;T Fiber are trademarks of AT&amp;T Intellectual Property. MyFiberCheck is not affiliated with AT&amp;T. Updated ${UPDATED}.</p>
</section>`;
  res.send(render(req, {
    title: 'AT&T Fiber Availability: Check Your Address Free (2026) | MyFiberCheck',
    desc: 'Is AT&T Fiber available at your address? Check free in 10 seconds, see AT&T Fiber plans from $35/mo, and get your confirmed options by text.',
    h1: 'Check AT&T Fiber at your address.',
    lede: 'See if AT&T Fiber and other fiber networks report service at your home. Free, about 10 seconds, and we confirm your real plans by text.',
    city, strip: ['att'], stripLabel: 'Checking AT&T Fiber and other networks',
    schema: { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
  }));
});

app.get('/fiber-internet/:st', (req, res, next) => {
  const st = req.params.st.toUpperCase(), m = byState.get(st);
  if (!m || !STATES[st]) return next();
  const list = [...m.values()].sort((a, b) => b.homes - a.homes);
  const provs = new Map();
  for (const c of list) for (const [k, n, d] of c.providers) { const p = provs.get(k) || [0, 0]; p[0] += n; p[1] = Math.max(p[1], d); provs.set(k, p); }
  const top = list.slice(0, 120);
  const city = `<section class="city">
<h2>Fiber internet in ${esc(STATES[st])}</h2>
<p class="body">Fiber providers we check report service in ${num(list.length)} ${esc(STATES[st])} cities and towns. Here's where coverage is strongest, based on FCC National Broadband Map data. Pick your city for details, or check your exact address above.</p>
<table><thead><tr><th>Provider</th><th>Top speed in ${esc(st)}</th></tr></thead><tbody>${[...provs.entries()].sort((a, b) => b[1][0] - a[1][0]).map(([k, p]) => `<tr><td><strong>${esc(pname(k))}</strong></td><td>up to ${spd(p[1])}</td></tr>`).join('')}</tbody></table>
<h3 style="font-size:20px;margin:24px 0 8px">Cities with fiber in ${esc(STATES[st])}</h3>
<ul class="links">${top.map(c => `<li><a href="/fiber-internet/${st.toLowerCase()}/${c.slug}">${esc(c.name)}</a></li>`).join('')}</ul>
</section>`;
  res.send(render(req, {
    title: `Fiber Internet in ${STATES[st]}: Providers by City (2026) | MyFiberCheck`,
    desc: `See which fiber internet providers serve ${STATES[st]} cities, top speeds by provider, and check fiber availability at your exact address for free.`,
    h1: `Find fiber internet at your ${STATES[st]} address.`,
    lede: `We check ${provs.size} fiber providers across ${num(list.length)} ${STATES[st]} communities. Free, and we'll text you your exact options.`,
    city, strip: [...provs.entries()].sort((a, b) => b[1][0] - a[1][0]).map(e => e[0]), stripLabel: `Fiber providers in ${STATES[st]}`,
    schema: { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: origin(req) + '/' },
      { '@type': 'ListItem', position: 2, name: STATES[st], item: origin(req) + req.path }] },
  }));
});


// Where fiber is inside a city: FCC hexes within ~6 miles of the city center, grouped by side of town, plus a dot map.
const areaCache = new Map();
const PCOL = ['#1F8A7A', '#E07A2E', '#3B5BDB', '#A23B72', '#7A8B99'];
function cityAreas(c) {
  const key = c.st + '/' + c.slug; if (areaCache.has(key)) return areaCache.get(key);
  const keep = c.providers.slice(0, 4).map(p => p[0]);
  const kx = 111.32 * Math.cos(c.lat * Math.PI / 180), pts = [];
  for (const h of gridDisk(latLngToCell(c.lat, c.lng, 8), 13)) {
    const v = hexMap.get(h); if (!v) continue;
    const [la, ln] = cellToLatLng(h), x = (ln - c.lng) * kx, y = (la - c.lat) * 111.32;
    const top = v.reduce((a, b) => b[2] > a[2] ? b : a); const homes = v.reduce((t, r) => t + r[2], 0);
    pts.push({ x, y, homes, by: v, top: top[0] });
  }
  if (pts.length < 8) { areaCache.set(key, null); return null; }
  const side = p => Math.hypot(p.x, p.y) < 2 ? 'Central' : (a => a < 45 || a >= 315 ? 'East' : a < 135 ? 'North' : a < 225 ? 'West' : 'South')((Math.atan2(p.y, p.x) * 180 / Math.PI + 360) % 360);
  const sides = {};
  for (const p of pts) { const s = (sides[side(p)] ||= { homes: 0, by: {} }); for (const [k, , n] of p.by) { s.homes += n; s.by[k] = (s.by[k] || 0) + n; } }
  const total = Object.values(sides).reduce((t, s) => t + s.homes, 0);
  const rows = ['Central', 'North', 'East', 'South', 'West'].filter(k => sides[k]).map(k => { const s = sides[k]; const lead = Object.entries(s.by).sort((a, b) => b[1] - a[1]); return { k, homes: s.homes, pct: Math.round(100 * s.homes / total), lead: lead[0][0], more: lead.slice(1, 3).map(e => e[0]) }; });
  const R = Math.max(...pts.map(p => Math.max(Math.abs(p.x), Math.abs(p.y)))) || 1, W = 520, sc = (W / 2 - 14) / R, mx = Math.max(...pts.map(p => p.homes));
  const col = k => PCOL[keep.includes(k) ? keep.indexOf(k) : 4];
  const dots = pts.sort((a, b) => a.homes - b.homes).map(p => `<circle cx="${(W / 2 + p.x * sc).toFixed(1)}" cy="${(W / 2 - p.y * sc).toFixed(1)}" r="${(2 + 7 * Math.sqrt(p.homes / mx)).toFixed(1)}" fill="${col(p.top)}" fill-opacity=".75"/>`).join('');
  const used = [...new Set(pts.map(p => keep.includes(p.top) ? p.top : 'other'))];
  const legend = used.map(k => `<span style="display:inline-flex;align-items:center;gap:6px;margin-right:14px"><i style="width:10px;height:10px;border-radius:50%;background:${k === 'other' ? PCOL[4] : col(k)};display:inline-block"></i>${esc(k === 'other' ? 'Other fiber' : pname(k))}</span>`).join('');
  const svg = `<svg viewBox="0 0 ${W} ${W}" role="img" aria-label="Map of where fiber providers report service around ${esc(c.name)}" style="width:100%;max-width:520px;background:#F4F7F8;border-radius:12px;display:block"><line x1="${W / 2}" y1="8" x2="${W / 2}" y2="${W - 8}" stroke="#D5DEE4"/><line x1="8" y1="${W / 2}" x2="${W - 8}" y2="${W / 2}" stroke="#D5DEE4"/>${dots}<text x="${W / 2 + 6}" y="20" font-size="12" fill="#4A5D70">N</text><circle cx="${W / 2}" cy="${W / 2}" r="4" fill="#0F1B2A"/><text x="${W / 2 + 8}" y="${W / 2 - 8}" font-size="12" fill="#0F1B2A">${esc(c.name)} center</text></svg>`;
  const out = { rows, svg, legend, miles: Math.round(R * 0.621) };
  areaCache.set(key, out); return out;
}
app.get('/fiber-internet/:st/:slug', (req, res, next) => {
  const st = req.params.st.toUpperCase(), c = byState.get(st)?.get(req.params.slug);
  if (!c) return next();
  const S = STATES[st], place = `${c.name}, ${st}`;
  const [k0, n0, d0] = c.providers[0];
  const fastest = c.providers.reduce((a, b) => b[2] > a[2] ? b : a);
  const names = c.providers.map(p => pname(p[0]));
  const listStr = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0];
  const nearby = c.nearby.map(s => byState.get(st).get(s)).filter(Boolean);
  const priced = c.providers.filter(([k]) => PLANS[k]);
  const tiered = c.providers.filter(([k]) => PLANS[k] && PLANS[k].tiers);
  const faq = [
    [`Is fiber internet available in ${place}?`, `Yes, in many parts of ${c.name}. Fiber providers we check report service to at least ${num(c.homes)} homes in and around ${c.name}, according to FCC National Broadband Map data. Coverage changes street by street, so check your exact address.`],
    [`Which fiber providers serve ${c.name}?`, `${listStr} ${names.length > 1 ? 'report' : 'reports'} fiber service in the ${c.name} area. ${pname(k0)} covers the most homes (about ${num(n0)}).`],
    [`What is the fastest fiber internet in ${c.name}?`, `${pname(fastest[0])} reports plans up to ${spd(fastest[2])} in the ${c.name} area. Actual speeds and pricing depend on your address and the plan you choose.`],
    ...c.providers.slice(0, 3).map(([k, n]) => [`Is ${pname(k)} available in ${c.name}?`, `${pname(k)} reports fiber service to about ${num(n)} homes in and around ${c.name}${PLANS[k] ? `, with plans starting around ${money(PLANS[k].from)}/mo` : ''}. It isn't available on every street, so check your exact address to see if ${pname(k)} reaches your home.`]),
    ...(priced.length ? [[`How much does fiber internet cost in ${c.name}?`, `Starting prices from providers' public offers: ${priced.map(([k]) => `${pname(k)} from ${money(PLANS[k].from)}/mo`).join(', ')}. Prices usually require AutoPay and can vary by address and promotion; our team confirms yours before you sign up.`]] : []),
    [`Is fiber better than cable internet in ${c.name}?`, `Fiber usually offers the same speed for uploads and downloads, lower lag and more consistent speeds at busy times, which helps with video calls, gaming and working from home. Cable upload speeds are usually much lower. If fiber reaches your street in ${c.name}, it's typically the faster choice.`],
  ];
  const city = `<section class="city">
<h2>Fiber internet in ${esc(place)}</h2>
<p class="body">Fiber providers we check report service to at least <strong>${num(c.homes)} homes</strong> in and around ${esc(c.name)}. ${esc(pname(k0))} covers the most, and ${esc(pname(fastest[0]))} offers the fastest plans, up to ${spd(fastest[2])}. Availability changes from one street to the next, so the only way to know for sure is to check your address.</p>
<table><thead><tr><th>Provider</th><th>Homes with fiber reported</th><th>Top speed</th></tr></thead><tbody>${c.providers.map(([k, n, d]) => `<tr><td><strong>${esc(pname(k))}</strong></td><td>${num(n)}</td><td>up to ${spd(d)}</td></tr>`).join('')}</tbody></table>
<p class="src" style="color:#4A5D70">Source: FCC National Broadband Map, June 2026 data. Counts are homes in and near ${esc(c.name)} where each provider reports fiber. Updated ${UPDATED}.</p>
${priced.length ? `<h3 style="font-size:20px;margin:28px 0 8px">Fiber plans and prices in ${esc(c.name)}</h3>
<table><thead><tr><th>Provider</th><th>Plans</th></tr></thead><tbody>${priced.map(([k]) => `<tr><td><strong>${esc(pname(k))}</strong></td><td>${PLANS[k].tiers ? PLANS[k].tiers.map(([sp, pz]) => `${sp} ${money(pz)}/mo*`).join(' · ') : `from ${money(PLANS[k].from)}/mo*`}</td></tr>`).join('')}</tbody></table>
<p class="src" style="color:#4A5D70">*Starting prices from each provider's public offers${tiered.length ? ` (${tiered.map(([k]) => `${pname(k)}: ${PLANS[k].note}`).join('; ')})` : ''}, checked ${UPDATED}. Plans and promotions vary by address; our team confirms yours before you sign up.${c.providers.some(p => p[0] === 'att') ? ' <a href="/att-fiber-availability">How to check AT&amp;T Fiber availability</a>' : ''}</p>` : ''}
${(ar => ar ? `<h3 style="font-size:20px;margin:28px 0 8px">Where fiber is in ${esc(c.name)}</h3>
<p class="body">Each dot is a small area (about a third of a square mile) where a provider reports fiber, sized by how many homes it covers and colored by the provider covering the most homes there. It covers about ${ar.miles} miles around the city center.</p>
${ar.svg}<p class="src" style="color:#4A5D70;margin-top:8px">${ar.legend}</p>
<table><thead><tr><th>Part of town</th><th>Share of fiber homes</th><th>Main provider</th><th>Also there</th></tr></thead><tbody>${ar.rows.map(r => `<tr><td><strong>${r.k}</strong></td><td>${r.pct || "<1"}% (${num(r.homes)} homes)</td><td>${esc(pname(r.lead))}</td><td>${r.more.map(k => esc(pname(k))).join(', ') || '–'}</td></tr>`).join('')}</tbody></table>
<p class="src" style="color:#4A5D70">Source: FCC National Broadband Map, June 2026 data. Coverage can differ house to house, so check your exact address.</p>` : '')(cityAreas(c))}
<h3 style="font-size:20px;margin:28px 0 8px">No fiber on your street yet?</h3>
<p class="body">Fiber in ${esc(c.name)} is still expanding street by street. If it hasn't reached you, 5G home internet can be a fast option: AT&amp;T Internet Air (from $55/mo) and Verizon 5G Home (from $35/mo with a Verizon phone plan) depend on wireless coverage at your address. Check your address and we'll tell you what's available.</p>
<p class="ccta"><a class="cta" href="#addr">Check your ${esc(c.name)} address →</a></p>
<h3 style="font-size:20px;margin:32px 0 0">${esc(c.name)} fiber questions</h3>
<div class="faq">${faq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}</div>
${nearby.length ? `<h3 style="font-size:20px;margin:28px 0 8px">Fiber near ${esc(c.name)}</h3><ul class="links">${nearby.map(n => `<li><a href="/fiber-internet/${st.toLowerCase()}/${n.slug}">${esc(n.name)}</a></li>`).join('')}<li><a href="/fiber-internet/${st.toLowerCase()}">All ${esc(S)} cities</a></li></ul>` : ''}
</section>`;
  res.send(render(req, {
    title: `Fiber Internet in ${place}: ${names[0]}${names.length > 1 ? ' & More' : ''} (2026)`,
    desc: `${names.length} fiber provider${names.length > 1 ? 's' : ''} report service in ${place}, with plans up to ${spd(fastest[2])}. Check fiber availability at your exact ${c.name} address for free.`,
    h1: `Fiber internet in ${place}.`,
    lede: `${names.length > 1 ? `${names.length} fiber providers report` : `${names[0]} reports`} service in ${c.name}. Check your exact address for free and see preliminary results instantly.`,
    city, noindex: c.homes < INDEX_MIN, strip: c.providers.map(p => p[0]), stripLabel: `Fiber providers in ${c.name}`,
    schema: [
      { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
      { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: origin(req) + '/' },
        { '@type': 'ListItem', position: 2, name: S, item: `${origin(req)}/fiber-internet/${st.toLowerCase()}` },
        { '@type': 'ListItem', position: 3, name: c.name, item: origin(req) + req.path }] },
    ],
  }));
});


app.get('/stats', (req, res) => {
  if (!process.env.STATS_KEY || req.query.key !== process.env.STATS_KEY) return res.status(404).send('Not found');
  // opening this page marks the device as yours so your own visits stop counting
  res.cookie('mfc_owner', '1', { maxAge: 365 * 864e5, httpOnly: true, sameSite: 'lax', secure: true });
  if (req.query.exclude) { stats.excluded = [...new Set([...(stats.excluded || []), ...String(req.query.exclude).split(',').map(v => v.trim()).filter(Boolean)])]; dirty = true; return res.redirect('/stats?key=' + encodeURIComponent(req.query.key)); }
  if (req.query.export === '1') return res.json({ days: stats.days, sessions: stats.sessions, excluded: stats.excluded || [], addrs: stats.addrs || [] });
  const days = Object.keys(stats.days).sort().reverse().slice(0, 30);
  const pct = (a, b) => b ? Math.round(100 * a / b) + '%' : '–';
  const U = d => (d.uniq || []).length;
  const agg = key => { const m = {}; for (const day of days) for (const [k, v] of Object.entries(stats.days[day][key])) { const t = (m[k] ||= { views: 0, checks: 0, leads: 0 }); t.views += v.views; t.checks += v.checks; t.leads += v.leads; } return Object.entries(m).sort((a, b) => b[1].leads - a[1].leads || b[1].checks - a[1].checks || b[1].views - a[1].views).slice(0, 30); };
  const td = stats.days[today()] || { views: 0, checks: 0, leads: 0, uniq: [], mobile: 0, results: {} };
  const tot = days.reduce((t, d) => { const x = stats.days[d]; t.u += U(x); t.c += x.checks; t.l += x.leads; return t; }, { u: 0, c: 0, l: 0 });
  const tile = (n, label, sub = '') => `<div class="tile"><b>${n}</b>${label}${sub ? `<span>${sub}</span>` : ''}</div>`;
  const row = (name, v) => `<tr><td>${esc(name)}</td><td>${v.views}</td><td>${v.checks}</td><td>${v.leads}</td></tr>`;
  const fmtT = t => new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const label = { views: 'Visited', checks: 'Checked an address', leads: 'Became a lead' };

  // ----- funnel + journeys -----
  // ----- date range (Eastern days) -----
  const dk = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const back = n => Array.from({ length: n }, (_, i) => dk(Date.now() - i * 864e5));
  const R = String(req.query.r || ''), DAY = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day || '') ? req.query.day : '';
  const rng = DAY ? { days: [DAY], name: DAY } : R === 'today' ? { days: back(1), name: 'Today' } : R === 'yesterday' ? { days: [back(2)[1]], name: 'Yesterday' } : R === '30' ? { days: back(30), name: 'Last 30 days' } : R === 'all' ? { days: null, name: 'All time' } : { days: back(7), name: 'Last 7 days' };
  const inRange = x => !rng.days || rng.days.includes(dk(x.start));
  // only the owner's own confirmed tests are removed
  const excl = new Set(stats.excluded || []);
  const valid = x => !excl.has(x.id) && x.source !== 'test';
  const all = stats.sessions.filter(valid);
  const ss = all.filter(inRange);
  const evHas = (x, k) => x.ev.some(([, n]) => n.split(':')[0] === k);
  const reached = (x, k) => { if (k === 'view') return true; const i = STEPS.findIndex(s => s[0] === k); return STEPS.slice(i).some(([kk]) => evHas(x, kk)) || (k === 'engaged' && x.ev.length > 0); };
  // Automated: flagged by the browser, or a Linux desktop that stayed 0 seconds and did nothing but load
  // (no typing, checks, taps or form). Anyone who interacts at all is never counted as automated.
  const isBot = x => x.auto || (x.os === 'Linux' && x.device === 'desktop' && x.secs === 0 && x.ev.every(([, n]) => n === 'engaged'));
  const human = x => !isBot(x) && (x.ev.length > 0 || x.secs >= 5);
  const hs = ss.filter(human);
  const funnelRows = STEPS.map(([k, l], i) => { const n = hs.filter(x => reached(x, k)).length; return { k, l, n }; });
  const funnel = funnelRows.map((r, i) => { const prev = i ? funnelRows[i - 1].n : r.n; const drop = i && prev ? Math.round(100 * (prev - r.n) / prev) : 0;
    return `<tr${drop >= 50 && prev >= 3 ? ' class="warn"' : ''}><td>${i + 1}. ${r.l}</td><td><b>${r.n}</b></td><td>${pct(r.n, funnelRows[0].n)}</td><td>${i ? (drop ? '−' + drop + '%' : '0%') : ''}</td></tr>`; }).join('');
  const stepLabel = Object.fromEntries(STEPS);
  const furthest = x => { let f = 'Landed on the site'; for (const [k, l] of STEPS) if (reached(x, k)) f = l; return f; };
  const dur = s => s >= 60 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : s + 's';
  const tzName = tz => ({ 'America/New_York': 'Eastern', 'America/Detroit': 'Eastern', 'America/Chicago': 'Central', 'America/Denver': 'Mountain', 'America/Boise': 'Mountain', 'America/Phoenix': 'Arizona', 'America/Los_Angeles': 'Pacific', 'America/Anchorage': 'Alaska', 'Pacific/Honolulu': 'Hawaii' }[tz] || tz || '?');
  const journeys = ss.slice(0, 50).map(x => `<tr class="${x.ev.some(([, n]) => n === 'lead_ok') ? 'lead' : ''}">
<td>${fmtT(x.start)}</td><td>${human(x) ? '<span class="h">Person</span>' : isBot(x) ? '<span class="b">Automated</span>' : '<span class="u">Unconfirmed</span>'}</td>
<td>${esc(x.pages.join(' → '))}</td><td>${esc(x.utm && x.utm.c ? x.source + ' / ' + x.utm.c : x.source)}${x.refHost && x.refHost !== x.source ? `<br><small>${esc(x.refHost)}</small>` : ''}</td>
<td>${esc(x.loc || tzName(x.tz))}<br><small>${esc(x.lang)}</small></td><td>${x.device} · ${esc(x.br)} · ${esc(x.os)}<br><small>${esc(x.scr)}${x.newVisit ? ' · new' : ' · returning'}</small></td>
<td>${dur(x.secs)}<br><small>${x.scroll}% scrolled</small></td><td>${esc(furthest(x))}</td>
<td><small>${x.ev.map(([t, n]) => `${dur(t)} ${esc(n)}`).join('<br>') || '–'}</small></td></tr>`).join('');
  const srcRows = (() => { const m = {}; for (const x of hs) { const k = x.source; const t = (m[k] ||= { v: 0, c: 0, l: 0, secs: 0 }); t.v++; t.secs += x.secs; if (reached(x, 'check_submit')) t.c++; if (reached(x, 'lead_ok')) t.l++; } return Object.entries(m).sort((a, b) => b[1].l - a[1].l || b[1].v - a[1].v).map(([k, t]) => `<tr><td>${esc(k)}</td><td>${t.v}</td><td>${t.c}</td><td>${t.l}</td><td>${pct(t.l, t.v)}</td><td>${dur(Math.round(t.secs / t.v))}</td></tr>`).join(''); })();
  const devRows = (() => { const m = {}; for (const x of hs) { const k = x.device + ' · ' + x.br; const t = (m[k] ||= { v: 0, c: 0, l: 0 }); t.v++; if (reached(x, 'check_submit')) t.c++; if (reached(x, 'lead_ok')) t.l++; } return Object.entries(m).sort((a, b) => b[1].v - a[1].v).map(([k, t]) => `<tr><td>${esc(k)}</td><td>${t.v}</td><td>${t.c}</td><td>${t.l}</td></tr>`).join(''); })();
  const issues = (() => { const m = {}; for (const x of hs) for (const [, n] of x.ev) { const k = n.split(':')[0]; if (['check_notfound','check_error','check_too_short','lead_invalid','lead_error'].includes(k)) m[n] = (m[n] || 0) + 1; } return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v}</td></tr>`).join(''); })();
  const owner = isOwner(req);
  const sumMap = key => { const m = {}; for (const d of days) for (const [k, v] of Object.entries(stats.days[d][key] || {})) m[k] = (m[k] || 0) + v; return Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 25); };
  res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>MyFiberCheck stats</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;color:#0B1B2B;background:#F5F7FA}main{max-width:980px;margin:0 auto;padding:24px 18px 60px}h1{margin:0;font-size:26px}h2{margin:30px 0 10px;font-size:17px}.note{color:#4A5D70;font-size:14px;margin:4px 0 0}.ok{display:inline-block;margin-top:10px;background:#E7F6EE;color:#0E5E36;font-size:13px;font-weight:600;padding:5px 10px;border-radius:999px}.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:16px}.tile{background:#fff;border:1px solid #E3E8EF;border-radius:14px;padding:16px;font-size:13px;color:#4A5D70}.tile b{display:block;font-size:30px;color:#0B1B2B;line-height:1.1;margin-bottom:4px}.tile span{display:block;margin-top:4px;font-size:12px}table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #E3E8EF;border-radius:12px;overflow:hidden;font-size:14px}td,th{text-align:left;padding:9px 12px;border-bottom:1px solid #EEF1F5}th{font-size:12px;text-transform:uppercase;color:#4A5D70;background:#FAFBFC}tr:last-child td{border-bottom:0}.warn td{background:#FDECEA}.h{color:#0E5E36;font-weight:700}.u{color:#7A5B00}.b{color:#B3261E}small{color:#4A5D70}.j td{vertical-align:top;font-size:13px}.lead td{background:#E7F6EE;font-weight:600}.rng{margin:18px 0 0;display:flex;gap:8px;flex-wrap:wrap}.rng a{padding:7px 14px;border-radius:999px;background:#fff;border:1px solid #E3E8EF;color:#0B1B2B;text-decoration:none;font-size:14px;font-weight:600}.rng a.on{background:#0B1B2B;color:#fff}@media(max-width:700px){.tiles{grid-template-columns:repeat(2,1fr)}}</style>
<main><h1>MyFiberCheck stats</h1><p class="note">Only real people are counted: browsers that load the page. Bots, crawlers and your own devices are excluded. Times are Eastern.</p>
${owner ? '<span class="ok">✓ This device is excluded from the stats</span>' : '<span class="ok">✓ This device is now excluded (refresh to confirm)</span>'}
<p class="rng">${[['today','Today'],['yesterday','Yesterday'],['7','7 days'],['30','30 days'],['all','All time']].map(([k, l]) => `<a href="?key=${encodeURIComponent(req.query.key)}&r=${k}"${!DAY && (R || '7') === k ? ' class="on"' : ''}>${l}</a>`).join('')}</p>
<h2>${esc(rng.name)}</h2><div class="tiles">${(() => { const p = hs.length, m = hs.filter(x => x.device === 'mobile').length, c = hs.filter(x => reached(x, 'check_submit')).length, l = hs.filter(x => reached(x, 'lead_ok')).length, tc = hs.filter(x => !reached(x, 'lead_ok') && x.ev.some(([, n]) => n === 'text_tap' || n === 'call_tap')).length; return tile(p, 'Real visitors', `${m} on phones`) + tile(c, 'Address checks', pct(c, p) + ' of visitors') + tile(l + tc, 'Leads', `${l} form · ${tc} text/call tap${tc === 1 ? '' : 's'}`) + tile(pct(l + tc, p), 'Visitor → lead'); })()}</div>
<h2>Where people drop off (${esc(rng.name)}, real people only)</h2><p class="note" style="margin-bottom:10px">Each step counts people who got at least that far. Red rows lose half or more of the people from the step before; that's what to fix first.</p><table><tr><th>Step</th><th>People</th><th>Of all visitors</th><th>Lost from previous step</th></tr>${funnel}</table>
<h2>Problems people hit</h2><table><tr><th>What went wrong</th><th>Times</th></tr>${issues || '<tr><td colspan="2">None yet</td></tr>'}</table>
<h2>Visitor journeys (${esc(rng.name)}, latest 50)</h2><p class="note" style="margin-bottom:10px"><b>Person</b> = scrolled, clicked or stayed 5+ seconds. <b>Unconfirmed</b> = loaded the page but never interacted (often a link preview or scanner). <b>Automated</b> = the browser reported itself as automated. Location is the visitor's time zone unless Cloudflare location headers are on.</p><div style="overflow-x:auto"><table class="j"><tr><th>When</th><th>Who</th><th>Pages</th><th>Came from</th><th>Where</th><th>Device</th><th>Time</th><th>Got as far as</th><th>Step by step</th></tr>${journeys || '<tr><td colspan="9">No visitors yet.</td></tr>'}</table></div>
<h2>Sources (real people, ${esc(rng.name)})</h2><table><tr><th>Source</th><th>People</th><th>Checked</th><th>Leads</th><th>Visitor → lead</th><th>Avg time</th></tr>${srcRows || '<tr><td colspan="6">–</td></tr>'}</table>
<h2>Devices and apps (real people, ${esc(rng.name)})</h2><table><tr><th>Device · browser</th><th>People</th><th>Checked</th><th>Leads</th></tr>${devRows || '<tr><td colspan="4">–</td></tr>'}</table>
<h2>Live activity (latest 60)</h2><table><tr><th>When</th><th>What happened</th><th>Page</th><th>Came from</th><th>Device</th></tr>${(stats.recent || []).map(e => `<tr class="${e.kind === 'leads' ? 'lead' : ''}"><td>${fmtT(e.t)}</td><td>${label[e.kind]}</td><td>${esc(e.page)}</td><td>${esc(e.source)}</td><td>${e.device}</td></tr>`).join('') || '<tr><td colspan="5">No real visitors yet.</td></tr>'}</table>
<h2>By day</h2><p class="note" style="margin-bottom:10px">Click a day to see only that day.</p><table><tr><th>Day</th><th>Real visitors</th><th>Checks</th><th>Form leads</th><th>Text/call taps</th><th>Visitor → lead</th></tr>${[...new Set(all.map(x => dk(x.start)))].sort().reverse().map(d => { const h = all.filter(x => dk(x.start) === d && human(x)), c = h.filter(x => reached(x, 'check_submit')).length, l = h.filter(x => reached(x, 'lead_ok')).length, tc = h.filter(x => !reached(x, 'lead_ok') && x.ev.some(([, n]) => n === 'text_tap' || n === 'call_tap')).length; return `<tr><td><a href="?key=${encodeURIComponent(req.query.key)}&day=${d}">${d}</a></td><td>${h.length}</td><td>${c}</td><td>${l}</td><td>${tc}</td><td>${pct(l + tc, h.length)}</td></tr>`; }).join('') || '<tr><td colspan="6">–</td></tr>'}</table>
<h2>Where visitors come from</h2><table><tr><th>Source</th><th>Page views</th><th>Checks</th><th>Leads</th></tr>${agg('sources').map(([k, v]) => row(k, v)).join('') || '<tr><td colspan="4">–</td></tr>'}</table>
<h2>Which pages they land on</h2><table><tr><th>Page</th><th>Page views</th><th>Checks</th><th>Leads</th></tr>${agg('pages').map(([k, v]) => row(k, v)).join('') || '<tr><td colspan="4">–</td></tr>'}</table>
<h2>What people's checks found</h2><table><tr><th>Result</th><th>Checks (30 days)</th></tr>${[['exact','Fiber reported at the address'],['nearby','Fiber reported next door'],['none','Nothing on the map (manual check)']].map(([k,l]) => `<tr><td>${l}</td><td>${days.reduce((n, d) => n + ((stats.days[d].results || {})[k] || 0), 0)}</td></tr>`).join('')}</table>
<h2>Providers found in checks</h2><table><tr><th>Provider</th><th>Times found (30 days)</th></tr>${sumMap('provs').map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v}</td></tr>`).join('') || '<tr><td colspan="2">–</td></tr>'}</table>
<h2>No-fiber and nearby results by ZIP</h2><p class="note" style="margin-bottom:10px">ZIP only, no street addresses. Use this to spot-check the FCC map: if one ZIP keeps coming up, check a few addresses there with the provider.</p><table><tr><th>Result · state · ZIP</th><th>Checks (30 days)</th></tr>${sumMap('misszip').map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v}</td></tr>`).join('') || '<tr><td colspan="2">–</td></tr>'}</table>
<h2>Address checks</h2><p class="note" style="margin-bottom:10px">Every address checked in this range (latest 200). No names or numbers: visitors only give those if they submit. Kept ${ADDR_DAYS} days.</p><table><tr><th>When (ET)</th><th>Address</th><th>Result</th><th>Providers</th><th>From</th></tr>${(stats.addrs || []).filter(a => !rng.days || rng.days.includes(dk(a.t))).slice(0, 200).map(a => `<tr><td>${esc(new Date(a.t).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</td><td>${esc(a.a)}</td><td>${esc(a.level)}</td><td>${esc(a.provs || '–')}</td><td>${esc(a.src)}${a.page !== '/' ? ' · ' + esc(a.page) : ''}</td></tr>`).join('') || '<tr><td colspan="5">–</td></tr>'}</table>
<h2>Checks by state</h2><table><tr><th>State</th><th>Checks (30 days)</th></tr>${sumMap('states').map(([k, v]) => `<tr><td>${esc(STATES[k] || k)}</td><td>${v}</td></tr>`).join('') || '<tr><td colspan="2">–</td></tr>'}</table>
<h2>Crawlers (not counted as visitors)</h2><p class="note" style="margin-bottom:10px">Google and Bing reading your pages is how search traffic starts. ${days.reduce((n, d) => n + Object.keys(stats.days[d].gpages || {}).length, 0)} page-visits by Google in the last 30 days.</p><table><tr><th>Crawler</th><th>Page hits (30 days)</th><th>Today</th></tr>${sumMap('bots').map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v}</td><td>${(td.bots || {})[k] || 0}</td></tr>`).join('') || '<tr><td colspan="3">–</td></tr>'}</table>
</main>`);
});

const INDEXNOW_KEY = 'd7bf88932d967e4ca55c59dfa98b994d';
app.get(`/${INDEXNOW_KEY}.txt`, (req, res) => res.type('text/plain').send(INDEXNOW_KEY));
app.get('/robots.txt', (req, res) => PREVIEW ? res.type('text/plain').send('User-agent: *\nDisallow: /\n') : res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /stats\nSitemap: ${origin(req)}/sitemap.xml\n`));
// Sitemap: lastmod = when this version of the site was deployed
const DEPLOYED = new Date().toISOString().slice(0, 10);
const sitemapUrls = o => [`${o}/`, `${o}/about`, `${o}/att-fiber-availability`, ...[...byState.keys()].filter(st => STATES[st]).map(st => `${o}/fiber-internet/${st.toLowerCase()}`),
    ...cities.filter(c => c.homes >= INDEX_MIN && STATES[c.st]).map(c => `${o}/fiber-internet/${c.st.toLowerCase()}/${c.slug}`)];
app.get('/sitemap.xml', (req, res) => {
  const o = origin(req), d = DEPLOYED, urls = sitemapUrls(o);
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `<url><loc>${u}</loc><lastmod>${d}</lastmod></url>`).join('\n')}\n</urlset>`);
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h', index: false }));
app.use((req, res) => res.status(404).send(render(req, {
  title: 'Page not found | MyFiberCheck', desc: 'Check fiber availability at your address.', noindex: true, noCount: true,
  h1: "That page doesn't exist, but your fiber check does.", lede: 'Enter your address to see which fiber providers report service on your block.',
})));
// IndexNow: tells Bing (and other IndexNow search engines) about updated pages after each production deploy. Free, no account needed.
async function pingIndexNow() {
  const host = 'myfibercheck.com', o = 'https://' + host;
  try {
    const r = await fetch('https://api.indexnow.org/indexnow', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host, key: INDEXNOW_KEY, keyLocation: `${o}/${INDEXNOW_KEY}.txt`, urlList: sitemapUrls(o).slice(0, 10000) }), signal: AbortSignal.timeout(20000) });
    console.log('IndexNow ping:', r.status);
  } catch (e) { console.log('IndexNow ping failed:', e.message); }
}
app.listen(PORT, () => { console.log('listening on ' + PORT); if (!PREVIEW && process.env.RAILWAY_ENVIRONMENT && (process.env.SITE_URL || '').includes('myfibercheck.com')) setTimeout(pingIndexNow, 300000); });
