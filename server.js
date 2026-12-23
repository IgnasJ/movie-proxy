require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('stream');
const { execFile } = require('child_process');
const express = require('express');
const stremioSetup = require('./stremio-setup');
// cheerio is loaded with import() just before the server starts listening (see
// the end of this file), not with require(): its selector parser css-what is
// pinned to 8.x in package.json "overrides" for security fixes, and that version
// is ESM-only. require() of an ES module needs Node 20.19+/22.12+, while the
// import() route works on every Node the app runs on.
let cheerio;

const PORT = process.env.PORT || 3000;
const SOURCE = (process.env.SOURCE_URL || 'https://176.97.124.32').replace(/\/$/, '');
const TOPFILMAI = (process.env.TOPFILMAI_URL || 'https://213.111.148.194').replace(/\/$/, '');
const TMDB_KEY = process.env.TMDB_API_KEY || '';
const TMDB_BASE = 'https://api.themoviedb.org/3';
const enc = encodeURIComponent;
const AUTH_USER = process.env.AUTH_USER || 'admin';
const AUTH_PASS = process.env.AUTH_PASS || 'pass';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

if (process.env.INSECURE_TLS === '1') {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

// undici tuning for the proxy paths (P1). Default keep-alive is only 4s, so a
// pause / seek after an idle gap forces a fresh TLS handshake to the CDN; hold
// sockets open longer and pool generously so resumes and segment bursts reuse
// warm connections. The global dispatcher keeps normal TLS verification (TMDB,
// source, /stream); `insecureAgent` additionally ignores cert mismatches and is
// used only for /tvproxy, whose CDNs sit on raw IPs with certs for another name.
// `request` is undici's low-level API: it returns a native Node stream (no
// web-stream wrapper) and follows redirects via maxRedirections — used by the
// byte proxy so piping is cheaper per chunk.
let request = null, insecureAgent = null;
try {
  const undici = require('undici');
  request = undici.request;
  const KA = { keepAliveTimeout: 30_000, keepAliveMaxTimeout: 60_000, connections: 128 };
  undici.setGlobalDispatcher(new undici.Agent(KA));
  insecureAgent = new undici.Agent({ ...KA, connect: { rejectUnauthorized: false } });
} catch { /* undici not exposed — fall back to default fetch */ }

// Cache-busting for static assets: append the file's mtime so a changed
// css/js gets a new URL and browsers fetch it instead of a stale cached copy
// (the files are still cached long; the ?v= just changes when they change).
const _assetVer = new Map();
function asset(p) {
  if (!_assetVer.has(p)) {
    try { _assetVer.set(p, Math.floor(fs.statSync(path.join(__dirname, 'public', p)).mtimeMs)); }
    catch { _assetVer.set(p, 0); }
  }
  const v = _assetVer.get(p);
  return v ? `${p}?v=${v}` : p;
}

const app = express();
app.disable('x-powered-by');

/* ---------------------------------- auth ---------------------------------- */

const authToken = crypto.createHash('sha256').update(`${AUTH_USER}:${AUTH_PASS}:mp-salt`).digest('hex');

function isAuthed(req) {
  return (req.headers.cookie || '').includes(`mpauth=${authToken}`);
}

// only allow redirecting back to a safe local path (no protocol-relative // jumps)
function safeNext(next) {
  return typeof next === 'string' && /^\/(?!\/)/.test(next) ? next : '/';
}

function loginPage({ error = false, next = '/' } = {}) {
  return `<!DOCTYPE html>
<html lang="lt">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<link rel="icon" href="${asset('/favicon.svg')}" type="image/svg+xml">
<link rel="alternate icon" href="${asset('/favicon.png')}" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="${asset('/apple-touch-icon.png')}">
<meta name="theme-color" content="#14151a">
<title>Prisijungimas</title>
<link rel="stylesheet" href="${asset('/tv.css')}">
</head>
<body class="loginpage">
<form class="login-card" action="/login" method="post">
  <div class="login-logo">🎬 Filmai</div>
  ${error ? `<div class="login-error">Neteisingas vartotojas arba slaptažodis</div>` : ''}
  <input type="hidden" name="next" value="${esc(next)}">
  <label>Vartotojas
    <input type="text" name="username" autocomplete="username" autofocus required>
  </label>
  <label>Slaptažodis
    <input type="password" name="password" autocomplete="current-password" required>
  </label>
  <button type="submit">Prisijungti</button>
</form>
<script src="${asset('/tv.js')}"></script>
</body>
</html>`;
}

// static assets and the login page are reachable without a session
app.use(express.static('public', { maxAge: '7d' }));
app.use(express.urlencoded({ extended: false }));

app.get('/login', (req, res) => {
  if (isAuthed(req)) return res.redirect(safeNext(req.query.next));
  res.send(loginPage({ error: req.query.error === '1', next: safeNext(req.query.next) }));
});

app.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  const next = safeNext(req.body && req.body.next);
  if (username === AUTH_USER && password === AUTH_PASS) {
    res.setHeader('Set-Cookie', `mpauth=${authToken}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`);
    return res.redirect(next);
  }
  res.status(401).send(loginPage({ error: true, next }));
});

app.get('/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'mpauth=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
  res.redirect('/login');
});

// Stremio has no browser session: its routes carry their own secret token (see
// "Stremio add-on" below). The setup page, /stremio-setup, does need a login.
const stremioRouter = express.Router();
app.use('/stremio', stremioRouter);

// everything below requires a session — except the proxy/media endpoints, which
// are fetched by the player itself, not navigated to. iOS plays <video>/HLS in a
// separate media process that does NOT send our cookie, so a cookie gate here
// bounces those range/segment/subtitle requests to the login HTML and playback
// silently never starts (works on desktop, which does send the cookie). These
// don't need a session to be safe: /stream and /tvproxy carry an unguessable
// HMAC signature (s=) so they're not an open proxy, and /sub only takes an imdb
// id and relays public OpenSubtitles data. Each handler validates its own input.
const PLAYER_ENDPOINTS = /^\/(stream|tvproxy|sub)(\/|$)/;
app.use((req, res, next) => {
  if (isAuthed(req) || PLAYER_ENDPOINTS.test(req.path)) return next();
  res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
});

/* ------------------------------ source fetching ---------------------------- */

const cache = new Map();

async function srcFetch(path, opts = {}) {
  const url = path.startsWith('http') ? path : SOURCE + path;
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: {
      'User-Agent': UA,
      'Referer': opts.referer || SOURCE + '/',
      'Accept-Language': 'lt,en;q=0.8',
      ...(opts.headers || {}),
    },
    body: opts.body,
    redirect: 'follow',
  });
  if (!res.ok) throw Object.assign(new Error(`Šaltinis grąžino ${res.status} (${url})`), { status: res.status });
  return res.text();
}

async function getPage(srcPath, ttlMs = 5 * 60 * 1000) {
  const hit = cache.get(srcPath);
  if (hit && hit.exp > Date.now()) return hit.html;
  const html = await srcFetch(srcPath);
  cache.set(srcPath, { html, exp: Date.now() + ttlMs });
  if (cache.size > 200) {
    for (const [k, v] of cache) if (v.exp < Date.now()) cache.delete(k);
  }
  return html;
}

/* ------------------------- watched store (shared, on disk) -------------------
   Server-side so every device sees the same state. Marked automatically when a
   player opens (i.e. when a stream provider link is clicked). Persisted as JSON;
   no native dependencies, fine for a single-process app on Hostinger. */

const WATCHED_FILE = process.env.WATCHED_FILE || path.join(__dirname, 'data', 'watched.json');
let watched = {};
try {
  watched = JSON.parse(fs.readFileSync(WATCHED_FILE, 'utf8')) || {};
} catch { /* first run — no file yet */ }

let saveTimer = null;
function persistWatched() {
  // debounce bursts of writes, then write atomically (temp file + rename)
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(WATCHED_FILE), { recursive: true });
      const tmp = WATCHED_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(watched));
      fs.renameSync(tmp, WATCHED_FILE);
    } catch (e) { console.error('watched persist failed:', e.message); }
  }, 400);
}

// key = the local detail path, e.g. /t/filmas/slug (no trailing slash)
function watchedKey(u) {
  if (!u) return null;
  let p = u;
  try { p = new URL(u, 'http://x').pathname; } catch { /* already a path */ }
  try { p = decodeURIComponent(p); } catch { /* leave as-is */ }
  p = p.replace(/\/+$/, '');
  return p.startsWith('/t/') ? p : null;
}

function markWatched(key, { title, kind, ep } = {}) {
  if (!key) return;
  const rec = watched[key] || { eps: [] };
  rec.t = Date.now();
  if (title) rec.title = title;
  if (kind) rec.kind = kind;
  if (ep) {
    rec.eps = rec.eps || [];
    if (!rec.eps.includes(ep)) rec.eps.push(ep);
  }
  watched[key] = rec;
  persistWatched();
}

/* ------------------------- wishlist store (shared, on disk) ------------------
   Same shape and persistence strategy as the watched store, but toggled by the
   user from a film/serial detail page (not automatic). Keyed by the local detail
   path so the wishlist page can link straight back. Stores enough to render a
   card (title/poster/kind/rating) without re-fetching the source. */

const WISHLIST_FILE = process.env.WISHLIST_FILE || path.join(__dirname, 'data', 'wishlist.json');
let wishlist = {};
try {
  wishlist = JSON.parse(fs.readFileSync(WISHLIST_FILE, 'utf8')) || {};
} catch { /* first run — no file yet */ }

let wlSaveTimer = null;
function persistWishlist() {
  if (wlSaveTimer) return;
  wlSaveTimer = setTimeout(() => {
    wlSaveTimer = null;
    try {
      fs.mkdirSync(path.dirname(WISHLIST_FILE), { recursive: true });
      const tmp = WISHLIST_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(wishlist));
      fs.renameSync(tmp, WISHLIST_FILE);
    } catch (e) { console.error('wishlist persist failed:', e.message); }
  }, 400);
}

// Add when missing, remove when present. Returns the new state (true = in list).
function toggleWishlist(key, { title, poster, kind, rating } = {}) {
  if (!key) return false;
  if (wishlist[key]) {
    delete wishlist[key];
    persistWishlist();
    return false;
  }
  wishlist[key] = { title, poster, kind, rating, t: Date.now() };
  persistWishlist();
  return true;
}

/* ------------------------- progress store (shared, on disk) ------------------
   "Tęsti žiūrėti": the last thing played per title, plus the position our own
   <video> players report (public/player.js). One record per title, keyed like
   the watched store — opening another episode replaces it. Embed players can't
   report a position, so their records carry pos 0 and act as plain shortcuts.
   A finished film is removed; a finished episode stays as "done" (the card then
   leads to the series page, which offers the next episode). Stale records
   expire. */

const PROGRESS_FILE = process.env.PROGRESS_FILE || path.join(__dirname, 'data', 'progress.json');
const PROGRESS_TTL = 45 * 24 * 3600 * 1000;
let progress = {};
try {
  progress = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8')) || {};
} catch { /* first run — no file yet */ }

let pgSaveTimer = null;
function persistProgress() {
  if (pgSaveTimer) return;
  pgSaveTimer = setTimeout(() => {
    pgSaveTimer = null;
    try {
      fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
      const tmp = PROGRESS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(progress));
      fs.renameSync(tmp, PROGRESS_FILE);
    } catch (e) { console.error('progress persist failed:', e.message); }
  }, 2000);
}

// poster by detail key, remembered when a detail page is rendered: /play only
// knows the title, and the "continue" card needs a picture
const posterMemo = new Map();
function rememberPoster(key, poster) {
  if (!key || !poster) return;
  posterMemo.delete(key);
  posterMemo.set(key, poster);
  if (posterMemo.size > 400) posterMemo.delete(posterMemo.keys().next().value);
}

// What a /play link is "about": the title (detail key) and the exact film or
// episode (pid) — the same whichever server or player variant was picked.
function playIdent(q) {
  const key = watchedKey((q.back || '').toString());
  const pid = ['source', 'id', 'kind', 'epi', 'season', 'episode']
    .map(k => (q[k] || '').toString()).join('|');
  return { key, pid };
}

function noteProgress(q, url, { title, kind, ep } = {}) {
  const { key, pid } = playIdent(q);
  if (!key) return;
  const old = progress[key];
  const same = old && old.pid === pid && !old.done;
  progress[key] = {
    pid, title: title || (old && old.title) || '', kind, ep: ep || '', play: url,
    poster: posterMemo.get(key) || (old && old.poster) || (wishlist[key] && wishlist[key].poster) || '',
    pos: same ? old.pos || 0 : 0,
    dur: same ? old.dur || 0 : 0,
    t: Date.now(),
  };
  persistProgress();
}

function continueItems(limit = 12) {
  const now = Date.now();
  let dirty = false;
  for (const k of Object.keys(progress)) {
    if (now - (progress[k].t || 0) > PROGRESS_TTL) { delete progress[k]; dirty = true; }
  }
  if (dirty) persistProgress();
  return Object.entries(progress)
    .sort((a, b) => (b[1].t || 0) - (a[1].t || 0))
    .slice(0, limit)
    .map(([key, r]) => ({ key, ...r }));
}

/* ------------------------------- IPTV (live TV) ------------------------------
   Channels come from a plain m3u file next to the app (iptv.m3u) so it can be
   edited straight in the hosting file manager — changes are picked up on the
   next page load (mtime check), no restart needed. Streams are played through
   /tvproxy, which rewrites HLS playlists to route every segment through us.
   That solves three TV/iPad realities at once: http:// streams on an https
   page (mixed content), hosts without CORS headers (hls.js needs them), and
   Referer-locked CDNs. */

// Runtime playlist lives in data/. It's regenerated from the encoded default
// (iptv.iptv) on every start — see seedIptv() — so a deploy always ships the
// current channel list. Live edits in hosting work until the next restart; to
// make one permanent, put it in iptv.iptv (npm run encode-iptv).
const IPTV_FILE = process.env.IPTV_FILE || path.join(__dirname, 'data', 'iptv.m3u');
const IPTV_DEFAULT = process.env.IPTV_DEFAULT || path.join(__dirname, 'iptv.iptv');

// Decode the bundled default into data/iptv.m3u on every start. If the runtime
// file was edited by hand (differs from the default), the old copy is kept as
// iptv.m3u.bak before it's replaced, so a live edit is never silently lost.
function seedIptv() {
  try {
    if (!fs.existsSync(IPTV_DEFAULT)) return;
    const { decode } = require('./iptv-codec');
    const fresh = decode(fs.readFileSync(IPTV_DEFAULT, 'utf8'));
    let current = null;
    try { current = fs.readFileSync(IPTV_FILE, 'utf8'); } catch { /* not there yet */ }
    if (current === fresh) return;
    fs.mkdirSync(path.dirname(IPTV_FILE), { recursive: true });
    if (current !== null) fs.writeFileSync(IPTV_FILE + '.bak', current);
    fs.writeFileSync(IPTV_FILE, fresh);
    console.log(`iptv: ${current === null ? 'seeded' : 'regenerated'} ${IPTV_FILE} from ${path.basename(IPTV_DEFAULT)}`
      + (current !== null ? ' (previous copy kept as .bak)' : ''));
  } catch (e) { console.error('iptv seed failed:', e.message); }
}
seedIptv();

let iptvCache = { mtime: -1, channels: [], groups: [] };

function parseM3U(text) {
  const channels = [];
  let meta = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attrs = {};
      const re = /([\w-]+)="([^"]*)"/g;
      let m;
      while ((m = re.exec(line))) attrs[m[1].toLowerCase()] = m[2];
      // display name = everything after the comma that follows the attributes
      const ci = line.indexOf(',', Math.max(line.lastIndexOf('"'), 0));
      meta = {
        name: (ci >= 0 ? line.slice(ci + 1).trim() : '') || attrs['tvg-name'] || 'Kanalas',
        group: attrs['group-title'] || '',
        logo: attrs['tvg-logo'] || '',
        // tvg-id doubles as the epgx.net (XMLTV) channel id ([a-z0-9-]); empty = no guide
        epg: /^[a-z0-9-]+$/.test(attrs['tvg-id'] || '') ? attrs['tvg-id'] : '',
        // licensed embed player to fall back to when the clean HLS turns out to
        // be DRM-encrypted (e.g. SAMPLE-AES/FairPlay on sports) — see iptv.js
        embed: attrs['tvg-embed'] || '',
      };
    } else if (line.startsWith('#')) {
      continue; // header, separators, comments
    } else {
      channels.push({ ...(meta || { name: line, group: '', logo: '', epg: '' }), url: line });
      meta = null;
    }
  }
  return channels;
}

function loadIptv() {
  let st;
  try { st = fs.statSync(IPTV_FILE); } catch { return { channels: [], groups: [], missing: true }; }
  if (st.mtimeMs !== iptvCache.mtime) {
    const channels = parseM3U(fs.readFileSync(IPTV_FILE, 'utf8'));
    const groups = [];
    const byName = new Map();
    channels.forEach((c, i) => {
      c.idx = i;
      const g = c.group || 'Kiti';
      if (!byName.has(g)) {
        byName.set(g, []);
        groups.push({ name: g, channels: byName.get(g) });
      }
      byName.get(g).push(c);
    });
    iptvCache = { mtime: st.mtimeMs, channels, groups };
  }
  return iptvCache;
}

// sign proxied URLs so /tvproxy only serves what we minted (no open proxy).
// r = optional Referer the proxy must send upstream (e.g. hd4u.sbs streams are
// Referer-locked); it's part of the signature so it can't be tampered with.
function tvSig(u, r = '') {
  return crypto.createHash('sha256').update(`tv|${u}|${r}|${authToken}`).digest('hex').slice(0, 16);
}
function tvProxyUrl(u, r = '') {
  return `/tvproxy?u=${enc(u)}${r ? `&r=${enc(r)}` : ''}&s=${tvSig(u, r)}`;
}

// route every URI in an HLS playlist (segments, variant playlists, keys,
// alternate audio) back through /tvproxy, resolved against the final URL.
// The Referer is carried onto every child request so locked CDNs keep serving.
function rewriteM3U8(body, baseUrl, referer = '') {
  const absProxy = (u) => {
    try { return tvProxyUrl(new URL(u, baseUrl).href, referer); } catch { return u; }
  };
  return body.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${absProxy(u)}"`);
    return absProxy(t);
  }).join('\n');
}

// Pipe an upstream fetch() body to the client, surviving aborts. Without the
// 'error' handler, a CDN dropping the socket mid-stream (or the viewer closing
// the player) emits an unhandled 'error' on the Readable and crashes the whole
// process. We also destroy the upstream when the client goes away so we stop
// pulling bytes we'll never send.
function streamUpstream(up, res) {
  if (!up.body) return res.end();
  pipeNode(Readable.fromWeb(up.body), res);
}

// Pipe a Node Readable to the client with the same abort-safety as above.
function pipeNode(body, res) {
  if (!body) return res.end();
  body.on('error', () => { try { res.destroy(); } catch { /* already gone */ } });
  res.on('close', () => { try { body.destroy(); } catch { /* already gone */ } });
  body.pipe(res);
}

// Open an upstream connection for BYTE proxying, returning a native Node stream
// (P3). Prefers undici.request — its body is already a Node Readable, so we skip
// the per-chunk Readable.fromWeb() conversion fetch() would need; falls back to
// fetch where undici isn't exposed. `header(name)` reads a response header
// (lowercase). Not for text endpoints (undici.request won't auto-decompress).
async function openUpstream(url, { headers, hops = 5, insecure = false } = {}) {
  if (request) {
    // undici.request doesn't follow redirects on its own (and this version
    // rejects the maxRedirections option), so chase them manually.
    let cur = url;
    for (let i = 0; ; i++) {
      const r = await request(cur, { headers, dispatcher: insecure ? insecureAgent : undefined });
      const loc = r.headers.location;
      if (loc && r.statusCode >= 300 && r.statusCode < 400 && i < hops) {
        r.body.resume();
        cur = new URL(Array.isArray(loc) ? loc[0] : loc, cur).href;
        continue;
      }
      return { status: r.statusCode, header: (h) => r.headers[h], body: r.body };
    }
  }
  const opts = { headers, redirect: 'follow' };
  if (insecure && insecureAgent) opts.dispatcher = insecureAgent;
  const r = await fetch(url, opts);
  return { status: r.status, header: (h) => r.headers.get(h), body: r.body ? Readable.fromWeb(r.body) : null };
}

function youtubeId(u) {
  const m = String(u).match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|live\/|shorts\/)|youtu\.be\/)([\w-]{6,})/);
  return m ? m[1] : null;
}

// embed/player pages (play.tv3.lt ir pan.) go straight into an iframe instead
// of the video proxy; an explicit "iframe:" prefix in the m3u forces this
function iframeSrcOf(u) {
  if (/^iframe:/i.test(u)) return u.slice(7);
  return /\/embed[-/]|\.html?(\?|$)/i.test(u) ? u : null;
}

/* -------------------------------- EPG (epgx.net) -----------------------------
   The channel's tvg-id is an epgx.net (formerly iptvx.one) channel id. The old
   per-channel HTML pages now sit behind a Cloudflare challenge, so we read the
   free XMLTV feed instead: ~24 MB gzipped, ~170 MB of XML for every channel
   they carry. It is streamed and only the playlist's channels are kept, about
   once an hour. Programme times carry an explicit offset ("+0300"), and each
   start is turned into a naive Europe/Vilnius datetime, which is what the
   TV/iPad shows; the client picks "now". */

const EPG_FEED = 'https://epgx.net/epg.xml.gz';
const EPG_TTL = 60 * 60 * 1000;
const EPG_RETRY = 5 * 60 * 1000;
let epgFeed = { map: new Map(), exp: 0 };
let epgLoading = null;

const vilniusFmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Vilnius', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
// XMLTV "20261223051500 +0300" -> naive Vilnius "2026-12-23T04:15"
function xmltvToVilnius(ts, off) {
  const m = ts.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (!m) return null;
  const o = (off || '+0000').match(/^([+-])(\d{2})(\d{2})$/) || ['', '+', '00', '00'];
  const offMin = (o[1] === '-' ? -1 : 1) * (+o[2] * 60 + +o[3]);
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - offMin * 60000;
  return vilniusFmt.format(new Date(utc)).replace(' ', 'T');
}

function xmlText(s) {
  return s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
    return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[k];
  }).trim();
}

// one <programme ...>...</programme> line -> [channel, {start,title,desc}]
function parseProgrammeLine(line, wanted) {
  const ch = line.match(/\schannel="([^"]+)"/);
  if (!ch || !wanted.has(ch[1])) return null;
  const st = line.match(/\sstart="(\d{12,14})\s*([+-]\d{4})?"/);
  const title = line.match(/<title[^>]*>([\s\S]*?)<\/title>/);
  if (!st || !title) return null;
  const start = xmltvToVilnius(st[1], st[2]);
  if (!start) return null;
  const desc = line.match(/<desc[^>]*>([\s\S]*?)<\/desc>/);
  return [ch[1], { start, title: xmlText(title[1]), desc: desc ? xmlText(desc[1]).slice(0, 400) : '' }];
}

async function loadEpgFeed() {
  const wanted = new Set(loadIptv().channels.map(c => c.epg).filter(Boolean));
  const map = new Map();
  if (wanted.size) {
    const res = await fetch(EPG_FEED, { headers: { 'User-Agent': UA } });
    if (!res.ok || !res.body) throw new Error(`EPG ${res.status}`);
    const text = Readable.fromWeb(res.body).pipe(zlib.createGunzip());
    text.setEncoding('utf8');
    let buf = '';
    const take = (line) => {
      if (!line.startsWith('<programme')) return;
      const r = parseProgrammeLine(line, wanted);
      if (!r) return;
      if (!map.has(r[0])) map.set(r[0], []);
      map.get(r[0]).push(r[1]);
    };
    for await (const chunk of text) {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) take(l.trimStart());
    }
    take(buf.trimStart());
    for (const list of map.values()) list.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }
  epgFeed = { map, exp: Date.now() + EPG_TTL };
}

// refresh in the background once stale; callers wait only when nothing is loaded yet
function refreshEpg() {
  if (!epgLoading) {
    epgLoading = loadEpgFeed()
      .catch((e) => {
        console.error('EPG feed:', e.message);
        epgFeed.exp = Date.now() + EPG_RETRY; // keep the old guide, retry later
      })
      .finally(() => { epgLoading = null; });
  }
  return epgLoading;
}

async function getEpg(slug) {
  if (!/^[a-z0-9-]+$/.test(slug)) return null;
  if (epgFeed.exp <= Date.now()) {
    const p = refreshEpg();
    if (!epgFeed.map.size) await p;
  }
  return epgFeed.map.get(slug) || [];
}

// current Europe/Vilnius wall-clock as "YYYY-MM-DDTHH:MM" — directly comparable
// to the program start strings (which are Vilnius-local), regardless of server tz
function vilniusNow() {
  const s = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Vilnius', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date());
  return s.replace(' ', 'T');
}

// {now, next} for a sorted program list, or null if no schedule
function epgNowNext(programs) {
  if (!programs || !programs.length) return null;
  const now = vilniusNow();
  let cur = -1;
  for (let i = 0; i < programs.length; i++) { if (programs[i].start <= now) cur = i; else break; }
  const fmt = (p) => p ? { time: p.start.slice(11, 16), title: p.title } : null;
  return { now: cur >= 0 ? fmt(programs[cur]) : null, next: fmt(programs[cur + 1]) };
}

/* --------------------------------- helpers --------------------------------- */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// /filmas/slug/ or absolute source URL -> local /t/filmas/slug
function toLocal(url) {
  if (!url) return null;
  let path = url;
  try { if (url.startsWith('http')) path = new URL(url).pathname; } catch { return null; }
  const m = path.match(/^\/(filmas|serialai)\/([^/]+)/);
  return m ? `/t/${m[1]}/${m[2]}` : null;
}

function absSrc(url) {
  if (!url) return '';
  if (url.startsWith('http') || url.startsWith('data:')) return url;
  return SOURCE + (url.startsWith('/') ? url : '/' + url);
}

function imgOf($, el) {
  const img = $(el).find('img').first();
  const src = img.attr('data-src') || img.attr('src') || '';
  return src.startsWith('data:') ? (img.attr('data-src') || '') : src;
}

/* --------------------------------- parsers --------------------------------- */

function parseItems($, container) {
  const items = [];
  $(container).find('article.item').each((_, a) => {
    const $a = $(a);
    const href = $a.find('a[href*="/filmas/"], a[href*="/serialai/"]').first().attr('href');
    const local = toLocal(href);
    if (!local) return;
    const title = $a.find('.pname').first().text().trim()
      || $a.find('.data a').first().text().trim()
      || ($a.find('img').first().attr('alt') || '').trim();
    items.push({
      url: local,
      title,
      poster: absSrc(imgOf($, a)),
      rating: $a.find('.rating').first().text().trim(),
      episodes: $a.find('a[data-ep]').first().attr('data-ep') || '',
      kind: $a.hasClass('tvshows') ? 'serialai' : 'filmas',
    });
  });
  // de-dup (source sometimes repeats cards)
  const seen = new Set();
  return items.filter(i => !seen.has(i.url) && seen.add(i.url));
}

function parseHome(html) {
  const $ = cheerio.load(html);
  const sections = [];
  $('.items').each((_, el) => {
    const items = parseItems($, el);
    if (!items.length) return;
    let title;
    if ($(el).hasClass('featured')) title = 'Populiaru dabar';
    else if (items[0].kind === 'serialai') title = 'Naujausi serialai';
    else title = 'Naujausi filmai';
    sections.push({ title, items });
  });
  return sections;
}

function parseArchive(html) {
  const $ = cheerio.load(html);
  const all = [];
  $('.items').each((_, el) => all.push(...parseItems($, el)));
  const seen = new Set();
  return all.filter(i => !seen.has(i.url) && seen.add(i.url));
}

function parseSearch(html) {
  const $ = cheerio.load(html);
  const results = [];
  $('.result-item').each((_, el) => {
    const $el = $(el);
    const a = $el.find('.title a').first();
    const local = toLocal(a.attr('href'));
    if (!local) return;
    const orig = a.find('span').text().replace(/\/|&nbsp;| /g, ' ').trim();
    results.push({
      url: local,
      title: a.clone().children().remove().end().text().trim(),
      original: orig,
      poster: absSrc(imgOf($, el)),
      rating: $el.find('.meta .rating').text().trim(),
      year: $el.find('.meta .year').text().trim(),
      desc: $el.find('.contenido p').first().text().trim(),
      kind: local.includes('/serialai/') ? 'serialai' : 'filmas',
    });
  });
  return results;
}

function parseServerLi($, li) {
  const $li = $(li);
  return {
    post: $li.attr('data-post') || '',
    type: $li.attr('data-type') || '',
    nume: $li.attr('data-nume') || '',
    name: $li.find('.title').first().text().trim(),
    tag: $li.find('.server').first().text().trim(),
  };
}

// Order: YouTube trailer first, then DOOD and STREAMT, then everything else.
function sortServers(servers) {
  const rank = (s) => {
    if (s.nume === 'trailer') return 0;
    const t = (s.tag || '').toUpperCase();
    if (t.includes('DOOD')) return 1;
    if (t.includes('STREAMT')) return 2;
    return 3;
  };
  return servers
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
    .map((x) => x.s);
}

function parseDetail(html) {
  const $ = cheerio.load(html);
  const d = {};
  d.title = $('.sheader .data h1').first().text().trim();
  const firstDiv = $('.sheader .data > div').first();
  d.original = (!firstDiv.hasClass('extra') && /\(/.test(firstDiv.text()))
    ? firstDiv.clone().children('span:has(a)').remove().end().text().trim().replace(/^\(\s*|\s*\)$/g, '') : '';
  d.poster = absSrc(($('.sheader .poster img').attr('data-src') || $('.sheader .poster img').attr('src') || ''));
  d.year = $('.extra .date').first().text().replace(/ /g, '').trim();
  d.imdb = $('.extra .imdb2').first().text().trim();
  d.runtime = $('.extra .runtime').first().text().replace(/ /g, '').trim();
  d.lang = $('.extra .pt10').first().text().trim();
  d.genres = $('.sgeneros a').map((_, a) => $(a).text().trim()).get();
  d.rating = $('.dt_rating_vgs').first().text().trim();
  d.votes = $('.rating-count').first().text().trim();
  const info = $('#info .wp-content').clone();
  info.find('noscript, script, img, iframe').remove();
  d.description = info.text().replace(/\s+/g, ' ').trim();
  d.cast = $('#cast .persons .person').map((_, p) => ({
    name: $(p).find('.name a').text().trim(),
    role: $(p).find('.caracter').text().trim(),
    img: absSrc(imgOf($, p)),
  })).get().filter(c => c.name).slice(0, 14);

  const epLis = $('#playeroptions li.clickable');
  if (epLis.length) {
    d.kind = 'series';
    d.episodes = epLis.map((_, li) => {
      const $li = $(li);
      const servers = sortServers($li.next('.collapse').find('li.dooplay_player_option')
        .map((__, s) => parseServerLi($, s)).get()
        .filter(s => s.post && s.nume));
      return { label: $li.find('.title').first().text().trim(), servers };
    }).get().filter(e => e.servers.length);
  } else {
    d.kind = 'movie';
    d.servers = sortServers($('#playeroptions li.dooplay_player_option')
      .map((_, s) => parseServerLi($, s)).get()
      .filter(s => s.post && s.nume));
  }
  return d;
}

/* ------------------------- 8filmai player resolution ------------------------ */

async function resolveEmbed(post, type, nume) {
  const body = new URLSearchParams({ action: 'doo_player_ajax', post, nume, type }).toString();
  const text = await srcFetch('/wp-admin/admin-ajax.php', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body,
  });
  try {
    const j = JSON.parse(text);
    if (j && (j.embed_url || j.url)) {
      const m = String(j.embed_url || j.url).match(/src=['"]([^'"]+)['"]/);
      return m ? m[1] : (j.embed_url || j.url);
    }
  } catch { /* not JSON — raw iframe HTML */ }
  const m = text.match(/<iframe[^>]+src=['"]([^'"]+)['"]/i) || text.match(/src=['"]([^'"]+)['"]/);
  return m ? m[1] : null;
}

// p2.php is an ad-wrapper page; pull the real player iframe out of it
async function resolveClean(embedUrl) {
  try {
    const html = await srcFetch(embedUrl, { referer: SOURCE + '/' });
    const m = html.match(/<iframe[^>]*src=\\?["']([^"'\\]+)\\?["']/i);
    if (m && m[1] && !m[1].includes('p2.php')) return m[1];
  } catch { /* fall back to the wrapper */ }
  return null;
}

/* ------------------------------ Streamtape bypass ----------------------------
   Streamtape wraps its player in pop-up / redirect ads. Its direct-link scheme
   is simple and (unlike DoodStream) not Cloudflare-gated: the embed page builds
   a /get_video URL from a lightly-obfuscated string whose junk prefix is sliced
   off with .substring(). We rebuild that URL server-side and play the resulting
   MP4 in our own <video> via /stream. The token is bound to the requesting IP,
   so playback must go through our proxy (the same IP that minted the token).
   Fragile by nature — falls back to the normal iframe if the scheme changes.

   (DoodStream used to have an equivalent bypass, but its mirrors now sit behind a
   Cloudflare *managed* JS challenge that can't be solved server-side, so it was
   removed.) */

function isStreamtapeHost(host) {
  return /streamtape|str[ae]?tape|stape|tapecontent|streamadblock/i.test(host || '');
}

// Some embed hosts 403 Node's fetch (flagged TLS fingerprint) but allow the
// system curl binary, so we use curl for the text fetches. -w appends the final
// (post-redirect) URL after a marker so we can recover the real origin after any
// mirror redirect.
const CURL = process.platform === 'win32' ? 'curl.exe' : 'curl';
function curlFetch(url, referer) {
  return new Promise((resolve, reject) => {
    execFile(CURL, ['-k', '-s', '-L', '-m', '25', '-A', UA, '-e', referer || (new URL(url).origin + '/'),
      '-w', '\n@@U@@%{url_effective}', url], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const i = stdout.lastIndexOf('\n@@U@@');
      if (i < 0) return resolve({ body: stdout, finalUrl: url });
      resolve({ body: stdout.slice(0, i), finalUrl: stdout.slice(i + 6).trim() });
    });
  });
}

// embed url (https://streamtape.com/e/<id>) -> { url: direct mp4, referer }
// The page sets: getElementById('robotlink').innerHTML =
//   '//streamtape.com/' + ('<junk>get_video?id=...&token=...').substring(n)[.substring(m)]
// Strip the junk prefix per the .substring() calls, then prepend the scheme.
async function resolveStreamtapeMp4(embedUrl) {
  const start = embedUrl.replace('/v/', '/e/');
  const { body: page, finalUrl } = await curlFetch(start, new URL(start).origin + '/');
  const origin = new URL(finalUrl).origin;

  const build = (prefix, inner, subs) => {
    for (const sm of subs.matchAll(/\.substring\((\d+)\)/g)) inner = inner.substring(parseInt(sm[1], 10));
    const path = prefix + inner;                       // //streamtape.com/get_video?...
    if (!/get_video\?id=/.test(path)) return null;
    let url = path.startsWith('//') ? 'https:' + path : path.startsWith('http') ? path : origin + path;
    if (!/[?&]stream=1\b/.test(url)) url += '&stream=1';
    return url;
  };

  // Prefer #robotlink (the element Streamtape's own player reads); the page also
  // sprinkles decoy elements, so fall back to scanning every innerHTML concat.
  const rl = page.match(/getElementById\(['"]robotlink['"]\)\.innerHTML\s*=\s*['"]([^'"]*)['"]\s*\+\s*\(\s*['"]([^'"]+)['"]\s*\)((?:\s*\.substring\(\d+\))+)/i);
  if (rl) { const u = build(rl[1], rl[2], rl[3]); if (u) return { url: u, referer: origin + '/' }; }

  const re = /innerHTML\s*=\s*['"]([^'"]*)['"]\s*\+\s*\(\s*['"]([^'"]+)['"]\s*\)((?:\s*\.substring\(\d+\))+)/gi;
  let m;
  while ((m = re.exec(page))) { const u = build(m[1], m[2], m[3]); if (u) return { url: u, referer: origin + '/' }; }
  return null;
}

// sign a /stream target so the proxy only serves URLs we minted (no open proxy)
function streamSig(u, r) {
  return crypto.createHash('sha256').update(`${u}|${r}|${authToken}`).digest('hex').slice(0, 16);
}

// P4: Streamtape's get_video gate 302-redirects to a stable tapecontent CDN URL.
// Following that redirect on EVERY range request costs an extra round-trip — and
// iOS fires many small range requests. Resolve the gate to its CDN URL once and
// cache it (bounded by the gate's own expires= timestamp), so /stream then hits
// the CDN directly. Non-gate URLs (e.g. filmaito.top) pass straight through.
const cdnCache = new Map();
async function resolveCdn(u, r) {
  if (!/\/get_video\?id=/.test(u)) return u;
  const hit = cdnCache.get(u);
  if (hit && hit.exp > Date.now()) return hit.url;
  const headers = { 'User-Agent': UA, Referer: r || (new URL(u).origin + '/'), Range: 'bytes=0-0' };
  let loc = null;
  try {
    if (request) {
      const resp = await request(u, { method: 'GET', headers });   // doesn't follow -> we read the 302
      resp.body.resume();
      if (resp.statusCode >= 300 && resp.statusCode < 400) loc = resp.headers.location;
    } else {
      const resp = await fetch(u, { headers, redirect: 'manual' });
      try { await resp.arrayBuffer(); } catch { /* drain */ }
      if (resp.status >= 300 && resp.status < 400) loc = resp.headers.get('location');
    }
  } catch { /* fall back to the gate URL — /stream still follows redirects */ }
  if (!loc) return u;
  const resolved = new URL(Array.isArray(loc) ? loc[0] : loc, u).href;
  const m = u.match(/[?&]expires=(\d+)/);
  const exp = Math.min(m ? parseInt(m[1], 10) * 1000 : Infinity, Date.now() + 6 * 3600 * 1000);
  if (exp > Date.now()) {
    if (cdnCache.size > 300) for (const [k, v] of cdnCache) if (v.exp <= Date.now()) cdnCache.delete(k);
    cdnCache.set(u, { url: resolved, exp });
  }
  return resolved;
}

/* --------------------------- MoviesAPI ad-free (HLS) -------------------------
   WatchLuna's "MoviesAPI" server (moviesapi.to) embeds the hd4u.sbs player,
   which wraps the stream in pop-up ads and an IMA pre-roll and refuses headless
   browsers. But its data API isn't Cloudflare-gated, so we skip the player
   entirely: ask moviesapi for the hd4u id, hit hd4u's /api/v1/video, and decrypt
   the AES-CBC blob to recover a plain HLS master. The key/IV are derived in the
   player JS from window.location and resolve to these constants for hd4u.sbs.
   The master + its segments are Referer-locked to hd4u.sbs, so playback goes
   through /tvproxy (which sets that Referer). Fragile — falls back to the normal
   embed if hd4u rotates the scheme. */
const HD4U_KEY = Buffer.from('kiemtienmua911ca');
const HD4U_IV = Buffer.from('1234567890oiuytr');
const HD4U_REFERER = 'https://hd4u.sbs/';

function hd4uDecrypt(hexBody) {
  const hex = String(hexBody).trim().match(/[\da-f]{2}/gi);
  if (!hex) return null;
  const ct = Buffer.from(hex.join(''), 'hex');
  const d = crypto.createDecipheriv('aes-128-cbc', HD4U_KEY, HD4U_IV);
  try { return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8')); }
  catch { return null; }
}

// (kind, tmdbId[, season, episode]) -> { m3u8, referer } or null
async function resolveMoviesApiHls(kind, id, season, episode) {
  const apiPath = kind === 'tv'
    ? `tv/${enc(id)}/${enc(season)}/${enc(episode)}`
    : `movie/${enc(id)}`;
  // moviesapi -> hd4u player id (the hash up to the first '&': #<id>&poster=…)
  let vid;
  try {
    const { body } = await curlFetch(`https://ww2.moviesapi.to/api/${apiPath}`, 'https://moviesapi.to/');
    vid = new URL(JSON.parse(body).video_url).hash.replace(/^#/, '').split('&')[0];
  } catch { return null; }
  if (!vid) return null;

  // Each call to /api/v1/video mints a fresh, token-bound master on a rotating
  // CDN IP that occasionally 502s — re-mint and retry a few times. A 404 means
  // the title isn't provisioned here, so give up and let /play use the embed.
  for (let attempt = 0; attempt < 3; attempt++) {
    let src;
    try {
      const { body: blob } = await curlFetch(
        `https://hd4u.sbs/api/v1/video?id=${enc(vid)}&w=1920&h=1080&r=moviesapi.to`, HD4U_REFERER);
      const j = hd4uDecrypt(blob);
      src = j && j.source;
    } catch { src = null; }
    if (!src || !/\.m3u8/i.test(src)) return null;
    try {
      // P5: validate the master with a 1-byte range probe instead of downloading
      // the whole playlist just to drain it — cuts a round-trip off first play.
      const probe = await openUpstream(src, {
        headers: { 'User-Agent': UA, Referer: HD4U_REFERER, Accept: '*/*', Range: 'bytes=0-0' },
        insecure: true,
      });
      if (probe.body) probe.body.resume();              // discard the byte
      if (probe.status === 404) return null;            // not provisioned -> embed
      if (probe.status < 400) return { m3u8: src, referer: HD4U_REFERER };
    } catch { /* transient network blip — retry */ }
  }
  return null;
}

/* ---------------------------------- providers -------------------------------
   Each provider returns the same unified data model so the routes and rendering
   stay generic. A "source" is chosen after login and stored in the mpsrc cookie. */

// --- 8filmai (WordPress / DooPlay, server-rendered HTML) ---
const EIGHT = {
  id: '8filmai',
  async home() {
    return parseHome(await getPage('/'));
  },
  async archive(kind, page) {
    const base = kind === 'serialai' ? '/serialai' : '/filmas';
    const path = page > 1 ? `${base}/page/${page}/` : `${base}/`;
    const items = parseArchive(await getPage(path));
    return { items, hasMore: items.length >= 10 };
  },
  async search(q) {
    return parseSearch(await getPage('/?s=' + enc(q), 60 * 1000));
  },
  async detail(type, id) {
    const d = parseDetail(await getPage(`/${type}/${enc(id)}/?old`));
    if (!d.title) throw new Error('Nepavyko perskaityti puslapio (gal pasikeitė šaltinio struktūra?)');
    d.backUrl = `/t/${type}/${enc(id)}`;
    const pl = (s, ep) =>
      `/play?source=8filmai&post=${enc(s.post)}&type=${enc(s.type)}&nume=${enc(s.nume)}` +
      `&t=${enc(d.title + (ep ? ' – ' + ep : ''))}${ep ? `&ep=${enc(ep)}` : ''}&back=${enc(d.backUrl)}`;
    if (d.kind === 'movie') {
      d.servers = (d.servers || []).map(s => ({
        name: s.name || 'Serveris', tag: s.tag, isTrailer: s.nume === 'trailer', play: pl(s),
      }));
    } else {
      d.episodes = (d.episodes || []).map(ep => ({
        label: ep.label,
        servers: ep.servers.map(s => ({ name: s.name, tag: s.tag, play: pl(s, ep.label) })),
      }));
    }
    return d;
  },
  async play({ post, type, nume }) {
    if (!post || !type || !nume) throw new Error('Trūksta grotuvo parametrų');
    const embed = await resolveEmbed(post, type, nume);
    if (!embed) throw new Error('Serveris negrąžino grotuvo nuorodos');
    let src = embed.startsWith('http') ? embed : SOURCE + embed;
    // The source's p2.php wrapper would force the browser to hit the source IP
    // (untrusted cert on many TV browsers). Extract the real player instead.
    if (new URL(src).host === new URL(SOURCE).host) {
      const clean = await resolveClean(src);
      if (clean) src = clean;
    }
    return src;
  },
};

// --- WatchLuna (catalog metadata from TMDB; playback via tmdb-id embed hosts) ---
// WatchLuna's own site sits behind a Cloudflare JS challenge that 403s any
// server-side fetch. Its API was only ever a thin proxy over TMDB (same field
// names, same ids), and the embed hosts below take TMDB ids directly — so we
// query TMDB ourselves. Works on any server with a free TMDB_API_KEY, no browser.
const WL_SERVERS = [
  { id: 1, name: 'Serveris 1', tag: 'VidSrc',
    // ds_lang preselects the subtitle language in the VidSrc player; without
    // it the player starts with subtitles off
    movie: (id, sub) => `https://vidsrc-embed.ru/embed/movie?tmdb=${id}${sub ? `&ds_lang=${sub}` : ''}`,
    tv: (id, s, e, sub) => `https://vidsrc-embed.ru/embed/tv?tmdb=${id}&season=${s}&episode=${e}${sub ? `&ds_lang=${sub}` : ''}` },
  { id: 2, name: 'Serveris 2', tag: 'MoviesAPI',
    movie: id => `https://moviesapi.to/movie/${id}`,
    tv: (id, s, e) => `https://moviesapi.to/tv/${id}-${s}-${e}` },
  { id: 3, name: 'Serveris 3', tag: 'MultiEmbed',
    movie: id => `https://multiembed.mov/?video_id=${id}&tmdb=1`,
    tv: (id, s, e) => `https://multiembed.mov/?video_id=${id}&tmdb=1&s=${s}&e=${e}` },
];

function wlImg(p) {
  if (!p) return '';
  return /^https?:/.test(p) ? p : 'https://image.tmdb.org/t/p/w500' + (p.startsWith('/') ? p : '/' + p);
}

async function tmdb(p) {
  if (!TMDB_KEY) throw new Error('Nenustatytas TMDB_API_KEY — gauk nemokamą raktą iš themoviedb.org ir įrašyk į .env');
  const key = 'tmdb:' + p;
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.html;
  const url = `${TMDB_BASE}${p}${p.includes('?') ? '&' : '?'}api_key=${TMDB_KEY}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`TMDB grąžino ${res.status}`);
  const j = await res.json();
  cache.set(key, { html: j, exp: Date.now() + (p.includes('/search') ? 60 * 1000 : 5 * 60 * 1000) });
  return j;
}

function wlItem(o) {
  const mt = o.media_type || (o.title ? 'movie' : (o.name ? 'tv' : 'movie'));
  const isTv = mt === 'tv';
  return {
    url: `/t/${isTv ? 'tv' : 'movie'}/${o.id}`,
    title: o.title || o.name || '',
    poster: wlImg(o.poster_path),
    rating: o.vote_average ? Number(o.vote_average).toFixed(1) : '',
    year: String(o.release_date || o.first_air_date || '').slice(0, 4),
    episodes: '',
    kind: isTv ? 'serialai' : 'filmas',
  };
}

const WL = {
  id: 'watchluna',
  async home() {
    const [mv, tv] = await Promise.all([tmdb('/trending/movie/week'), tmdb('/trending/tv/week')]);
    return [
      { title: 'Populiarūs filmai', items: (mv.results || []).map(o => wlItem({ ...o, media_type: 'movie' })) },
      { title: 'Populiarūs serialai', items: (tv.results || []).map(o => wlItem({ ...o, media_type: 'tv' })) },
    ].filter(s => s.items.length);
  },
  async archive(kind, page) {
    const isTv = kind === 'serialai';
    const j = await tmdb(`/${isTv ? 'tv' : 'movie'}/popular?page=${page}`);
    const items = (j.results || []).map(o => wlItem({ ...o, media_type: isTv ? 'tv' : 'movie' }));
    return { items, hasMore: !!items.length && page < (j.total_pages || 1) };
  },
  async search(q) {
    const j = await tmdb('/search/multi?query=' + enc(q));
    return (j.results || [])
      .filter(o => o.media_type === 'movie' || o.media_type === 'tv')
      .map(o => {
        const it = wlItem(o);
        const orig = (o.original_title && o.original_title !== it.title) ? o.original_title
          : (o.original_name && o.original_name !== it.title) ? o.original_name : '';
        return { url: it.url, title: it.title, original: orig, poster: it.poster, rating: it.rating, year: it.year, desc: o.overview || '', kind: it.kind };
      });
  },
  async detail(type, id) {
    const backUrl = `/t/${type}/${enc(id)}`;
    if (type === 'movie') {
      const m = await tmdb('/movie/' + enc(id));
      if (!m || !m.id) throw new Error('Filmas nerastas');
      const title = m.title || m.original_title || '';
      const imdbId = (m.imdb_id || '').replace(/^tt/, '');
      const pl = srv => `/play?source=watchluna&kind=movie&id=${enc(id)}&server=${srv}` +
        `${imdbId ? `&imdb=${enc(imdbId)}` : ''}&t=${enc(title)}&back=${enc(backUrl)}`;
      return {
        kind: 'movie', backUrl, title,
        original: (m.original_title && m.original_title !== title) ? m.original_title : '',
        // numeric imdb id (no "tt") — the LT-subtitle check queries OpenSubtitles with it
        imdbId,
        poster: wlImg(m.poster_path), year: String(m.release_date || '').slice(0, 4), imdb: '',
        runtime: m.runtime ? `${m.runtime} min` : '', lang: (m.original_language || '').toUpperCase(),
        genres: (m.genres || []).map(g => g.name),
        rating: m.vote_average ? Number(m.vote_average).toFixed(1) : '', votes: m.vote_count || '',
        description: m.overview || '', cast: [],
        servers: WL_SERVERS.map(s => ({ name: s.name, tag: s.tag, play: pl(s.id) })),
      };
    }
    const t = await tmdb('/tv/' + enc(id) + '?append_to_response=external_ids');
    if (!t || !t.id) throw new Error('Serialas nerastas');
    const title = t.name || t.original_name || '';
    const imdbId = ((t.external_ids && t.external_ids.imdb_id) || '').replace(/^tt/, '');
    const episodes = [];
    for (const se of (t.seasons || [])) {
      if (se.season_number == null || se.season_number === 0 || !se.episode_count) continue;
      for (let e = 1; e <= se.episode_count; e++) {
        const label = `S${se.season_number} E${e}`;
        episodes.push({
          label, season: se.season_number, num: e,   // season tabs + number tiles
          servers: WL_SERVERS.map(s => ({
            name: s.name, tag: s.tag,
            play: `/play?source=watchluna&kind=tv&id=${enc(id)}&server=${s.id}&season=${se.season_number}&episode=${e}` +
              `${imdbId ? `&imdb=${enc(imdbId)}` : ''}&t=${enc(title + ' – ' + label)}&ep=${enc(label)}&back=${enc(backUrl)}`,
          })),
        });
      }
    }
    return {
      kind: 'series', backUrl, title,
      original: (t.original_name && t.original_name !== title) ? t.original_name : '',
      imdbId,
      poster: wlImg(t.poster_path), year: String(t.first_air_date || '').slice(0, 4), imdb: '',
      runtime: t.number_of_seasons ? `${t.number_of_seasons} sez.` : '', lang: (t.original_language || '').toUpperCase(),
      genres: (t.genres || []).map(g => g.name),
      rating: t.vote_average ? Number(t.vote_average).toFixed(1) : '', votes: t.vote_count || '',
      description: t.overview || '', cast: [], episodes,
    };
  },
  play({ kind, id, server, season, episode, sub }) {
    const s = WL_SERVERS.find(x => String(x.id) === String(server)) || WL_SERVERS[0];
    const lang = (sub === 'lt' || sub === 'en') ? sub : ''; // default: subtitles off
    return kind === 'tv' ? s.tv(id, season, episode, lang) : s.movie(id, lang);
  },
};

// --- TOPfilmai (DataLife Engine; LT-dubbed catalog, direct-MP4 playback) ---
// A custom DLE site (not DooPlay), so it gets its own cheerio parsers. The win
// is playback: every title embeds Playerjs with a *direct* MP4 from the
// filmaito.top CDN — movies as a single signed file, series as a JSON playlist
// of episodes. No ad-wrapper, no embed host, no DRM. The CDN is Referer-locked,
// so the browser can't fetch it itself; /play hands the MP4 to /stream (which
// sets the Referer) and we play it in our own <video>. Movie URLs carry an
// expiring token, so they're re-resolved from the (cached) detail page at click
// time rather than baked into the catalog.

// Referer the relay sends to the CDN: the origin of the site that issued the
// link, which is what a browser playing the film on that site sends. It has to
// match the issuing site (a 45.12.2.7 Referer with a link from here gets 500).
const TF_STREAM_REFERER = TOPFILMAI + '/';

// The filmaito.top CDN serves the full file only to a request shaped like a
// browser's <video> fetch from the source site; anything else gets a ~30 s
// "watch in the browser" clip under the same 206 (so check the size/duration,
// not the status). These are the headers Chrome sends for that media request.
// Used with the site owner's permission (per the project owner, 2026-11).
function isTfCdn(u) {
  try { return /(^|\.)filmaito\.top$/i.test(new URL(u).hostname); } catch { return false; }
}
const TF_MEDIA_HEADERS = {
  'Accept-Encoding': 'identity',
  'Accept-Language': 'lt-LT,lt;q=0.9,en;q=0.8',
  'Sec-Fetch-Dest': 'video',
  'Sec-Fetch-Mode': 'no-cors',
  'Sec-Fetch-Site': 'cross-site',
};

async function tfGet(slug, ttlMs = 5 * 60 * 1000, fresh = false) {
  const url = slug.startsWith('http') ? slug : TOPFILMAI + (slug.startsWith('/') ? slug : '/' + slug);
  const key = 'tf:' + url;
  const hit = !fresh && cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.html;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Referer': TOPFILMAI + '/', 'Accept-Language': 'lt,en;q=0.8' },
    redirect: 'follow',
  });
  if (!res.ok) throw Object.assign(new Error(`Šaltinis grąžino ${res.status} (${url})`), { status: res.status });
  const html = await res.text();
  cache.set(key, { html, exp: Date.now() + ttlMs });
  return html;
}

function tfImg(src) {
  if (!src) return '';
  src = src.trim();
  if (/^https?:/.test(src) || src.startsWith('data:')) return src;
  return TOPFILMAI + (src.startsWith('/') ? src : '/' + src);
}

// kind from the card's first category chip ("Filmai"/"Serialai"/"Animacija");
// "Animacija" alone is ambiguous, so fall back to a "… N sezonas" title check
function tfCardKind($c) {
  const first = ($c.find('.krasik__meta .flex-1').first().text().split(',')[0] || '').trim().toLowerCase();
  if (first.startsWith('serial')) return 'serialai';
  if (first.startsWith('film')) return 'filmas';
  return /sezon/i.test($c.find('a.krasik__title').text()) ? 'serialai' : 'filmas';
}

// article card href -> local detail path. The kind is encoded in the type
// (tff = film, tfs = series) so watched/wishlist know it without re-fetching.
// Article slugs are one hyphenated segment (filmas-…-online); category pages
// (filmai, metai/2023) are single words or have a slash — those are skipped.
function tfLocal(href, kind) {
  let slug = href || '';
  try { slug = new URL(href, TOPFILMAI + '/').pathname; } catch { /* maybe already a path */ }
  slug = slug.replace(/^\/+|\/+$/g, '');
  if (!slug || slug.includes('/') || !slug.includes('-')) return null;
  return `/t/${kind === 'serialai' ? 'tfs' : 'tff'}/${slug}`;
}

function tfParseCards($, scope) {
  const items = [];
  $(scope).find('.krasik').each((_, el) => {
    const $c = $(el);
    const a = $c.find('a.krasik__title').first();
    const kind = tfCardKind($c);
    const url = tfLocal(a.attr('href'), kind);
    if (!url) return;
    items.push({
      url,
      title: a.text().trim(),
      poster: tfImg($c.find('.krasik__img img').first().attr('src')),
      rating: ($c.find('.krasik__label').first().text().match(/[\d.]+/) || [''])[0],
      year: $c.find('.krasik__year').first().text().trim(),
      episodes: '',
      kind,
    });
  });
  const seen = new Set();
  return items.filter(i => !seen.has(i.url) && seen.add(i.url));
}

// the file: argument of new Playerjs({...}) — a single MP4 (movie) or a JSON
// playlist of {title,file} episodes (series, listed newest-first by the site).
// The series array is tried first because its objects also contain a quoted
// "file": key that the movie regex would otherwise match.
function tfPlaylistInline(html) {
  const arr = html.match(/file\s*:\s*(\[[\s\S]*?\])/);
  if (arr) {
    try {
      const list = JSON.parse(arr[1]).filter(x => x && x.file);
      if (list.length) return { kind: 'series', list };
    } catch { /* not the playlist array */ }
  }
  const m = html.match(/file\s*:\s*["']([^"']+\.mp4[^"']*)["']/i);
  return m ? { kind: 'movie', file: m[1] } : null;
}

// Since Nov 2026 the page no longer inlines the Playerjs file: it calls
//   rdPlayer("player", "<type>", "<id>", "<issued.hmac key>", "<poster>")
// and rd-player.js fetches /engine/modules/rd-link.php?id=&t=&k= after load,
// which returns {file: "<mp4>"} (movie), {file: [{title,file}…]} (series) or
// {raw: "<js object list>"}. The key is signed with its issue time and goes
// stale (403 {"error":"key"}), so on failure the caller re-fetches the page.
function tfRdArgs(html) {
  const m = html.match(/rdPlayer\(\s*["'][^"']*["']\s*,\s*["']([^"']*)["']\s*,\s*["']([^"']*)["']\s*,\s*["']([^"']*)["']/);
  return m ? { type: m[1], id: m[2], key: m[3] } : null;
}

// rd-link.php answers 403 {"error":"site"} to a full browser User-Agent
// without the page's session, but serves a bare "Mozilla/5.0" — so try that
// first and the full UA only as a fallback.
const TF_RD_UAS = ['Mozilla/5.0', UA];

async function tfRdLink({ type, id, key }) {
  const url = `${TOPFILMAI}/engine/modules/rd-link.php?id=${enc(id)}&t=${enc(type)}&k=${enc(key)}&_=${Date.now()}`;
  let d = null;
  for (const ua of TF_RD_UAS) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': ua, 'Referer': TOPFILMAI + '/', 'Accept': 'application/json' },
      });
      const j = await res.json().catch(() => null);
      if (res.ok && j && (j.file || j.raw !== undefined)) { d = j; break; }
      if (j && j.error === 'key') return null;   // stale key: caller refreshes the page
    } catch { /* network error: try the next UA */ }
  }
  if (!d) return null;
  let file = d && d.file;
  if (d && typeof d.raw === 'string') {
    try { file = JSON.parse('[' + d.raw.replace(/,\s*$/, '') + ']'); } catch { file = null; }
  }
  if (Array.isArray(file)) {
    const list = file.filter(x => x && x.file);
    return list.length ? { kind: 'series', list } : null;
  }
  return typeof file === 'string' && file ? { kind: 'movie', file } : null;
}

// Resolves the playlist for a detail page: inline Playerjs (old layout) or the
// rd-link.php lookup (current layout), retrying once with a fresh page when
// the cached page's key has expired. Returns { pl, html } — html may be newer.
async function tfPlaylist(id) {
  let html = await tfGet('/' + id);
  const inline = tfPlaylistInline(html);
  if (inline) return { pl: inline, html };
  let args = tfRdArgs(html);
  if (!args) return { pl: null, html };
  let pl = await tfRdLink(args);
  if (!pl) {
    html = await tfGet('/' + id, undefined, true);   // bypass cache: fresh key
    args = tfRdArgs(html);
    if (args) pl = await tfRdLink(args);
  }
  return { pl, html };
}

function tfTrailer(html) {
  const m = html.match(/youtube\.com\/embed\/([\w-]{6,})/i);
  return m ? m[1] : null;
}

function tfParseDetail(html) {
  const $ = cheerio.load(html);
  const d = { original: '', votes: '', cast: [], genres: [] };
  d.title = $('.zfx__main-header h1').first().text().trim();
  d.poster = tfImg($('.zfx__img img').first().attr('src'));
  d.rating = $('.zfx__list-rates-item.imdb').first().text().trim();
  d.imdb = d.rating;
  $('.zfx__list > li').each((_, li) => {
    const $li = $(li);
    const label = $li.find('span').first().text().trim().toLowerCase();
    const vals = $li.find('a').map((__, a) => $(a).text().trim()).get().filter(Boolean);
    if (label.startsWith('metai')) d.year = vals[0] || '';
    else if (label.startsWith('kalba')) d.lang = vals[0] || '';
    else if (label.startsWith('žanr') || label.startsWith('zanr'))
      d.genres = vals.filter(g => !/^(Filmai|Serialai|Animacija)$/i.test(g));
    else if (label.startsWith('trukm')) d.runtime = (vals[0] || '').replace(/\s+/g, ' ').trim();
    else if (label.startsWith('režis')) d.directors = vals.join(',').split(',').map(n => n.trim()).filter(Boolean);
  });
  d.description = $('.zfx__text .full-text').first().text().replace(/\s+/g, ' ').trim();
  return d;
}

const TF = {
  id: 'topfilmai',
  async home() {
    const $ = cheerio.load(await tfGet('/'));
    const labels = { 'Filmai': 'Naujausi filmai', 'Serialai': 'Naujausi serialai' };
    const sections = [];
    $('.marlo').each((_, el) => {
      const $m = $(el);
      const items = tfParseCards($, $m.find('.marlo__content'));
      if (!items.length) return;
      const raw = $m.find('.marlo__title').first().text().trim();
      sections.push({ title: labels[raw] || raw || 'Naujausi', items });
    });
    return sections;
  },
  async archive(kind, page) {
    const base = kind === 'serialai' ? '/serialai' : '/filmai';
    const slug = page > 1 ? `${base}/page/${page}/` : `${base}/`;
    const $ = cheerio.load(await tfGet(slug));
    const items = tfParseCards($, '#dle-content');
    return { items, hasMore: items.length >= 12 };
  },
  async search(q) {
    const $ = cheerio.load(await tfGet(
      `/index.php?do=search&subaction=search&story=${enc(q)}`, 60 * 1000));
    return tfParseCards($, '#dle-content').map(i => ({
      url: i.url, title: i.title, original: '', poster: i.poster,
      rating: i.rating, year: i.year, desc: '', kind: i.kind,
    }));
  },
  async detail(type, id) {
    const { pl, html } = await tfPlaylist(id);
    const d = tfParseDetail(html);
    if (!d.title) throw new Error('Nepavyko perskaityti puslapio (gal pasikeitė šaltinio struktūra?)');
    const backUrl = `/t/${type}/${enc(id)}`;
    d.backUrl = backUrl;
    const trailerId = tfTrailer(html);

    if (pl && pl.kind === 'series') {
      d.kind = 'series';
      // Playerjs lists episodes newest-first; show them oldest-first but keep
      // the raw array index in the play link — play() re-parses the same array
      // and picks the file by that index.
      d.episodes = pl.list
        .map((it, i) => ({ i, label: (it.title || `${i + 1} serija`).trim() }))
        .reverse()
        .map(e => ({
          label: e.label,
          servers: [{
            name: 'Žiūrėti', tag: 'LT',
            play: `/play?source=topfilmai&id=${enc(id)}&kind=tv&epi=${e.i}` +
              `&t=${enc(d.title + ' – ' + e.label)}&ep=${enc(e.label)}&back=${enc(backUrl)}`,
          }],
        }));
    } else {
      d.kind = 'movie';
      d.servers = pl ? [{
        name: 'Žiūrėti', tag: 'LT',
        play: `/play?source=topfilmai&id=${enc(id)}&kind=movie&t=${enc(d.title)}&back=${enc(backUrl)}`,
      }] : [];
      if (trailerId) d.servers.push({
        name: 'Anonsas', tag: 'YouTube', isTrailer: true,
        play: `/play?source=topfilmai&id=${enc(id)}&kind=trailer&yt=${enc(trailerId)}` +
          `&nume=trailer&t=${enc(d.title + ' – anonsas')}&back=${enc(backUrl)}`,
      });
    }
    // Optional: play in the site's own Playerjs (richer controls + a built-in
    // episode list for series) instead of our bare <video>. Only when there's
    // something to play.
    if (pl) d.sitePlayer = `/play?source=topfilmai&id=${enc(id)}&kind=site` +
      `&t=${enc(d.title)}&back=${enc(backUrl)}`;
    return d;
  },
  async play({ id, kind, epi, yt }) {
    if (kind === 'trailer') {
      if (!yt) throw new Error('Nėra anonso');
      return { embed: `https://www.youtube.com/embed/${enc(yt)}?autoplay=1` };
    }
    const { pl, html } = await tfPlaylist(id);
    if (!pl) throw new Error('Nepavyko rasti vaizdo nuorodos');

    // The site's own player: hand Playerjs the whole playlist (a single file for
    // a movie, every episode for a series) so it renders exactly like the source
    // — each file still routed through /stream so the Referer lock is satisfied.
    if (kind === 'site') {
      const files = pl.kind === 'series'
        // the source lists episodes newest-first; reverse so the player's
        // playlist reads oldest-first (1, 2, 3…), matching our episode buttons
        ? [...pl.list].reverse().map(it => ({ title: (it.title || '').trim(), url: it.file }))
        : [{ title: '', url: pl.file }];
      return { site: true, poster: tfParseDetail(html).poster, referer: TF_STREAM_REFERER, files };
    }

    let file;
    if (pl.kind === 'series') {
      const i = parseInt(epi, 10);
      file = (Number.isInteger(i) && pl.list[i] && pl.list[i].file) || (pl.list[0] && pl.list[0].file);
    } else {
      file = pl.file;
    }
    if (!file) throw new Error('Nepavyko rasti vaizdo nuorodos');
    return { mp4: file, referer: TF_STREAM_REFERER };
  },
};

const SOURCES = {
  '8filmai': { id: '8filmai', name: '8filmai', emoji: '🇱🇹', desc: 'Lietuviškai įgarsinti filmai ir serialai', provider: EIGHT },
  'topfilmai': { id: 'topfilmai', name: 'TOPfilmai', emoji: '🎬', desc: 'Lietuviški filmai ir serialai — be reklamų', provider: TF },
  'watchluna': { id: 'watchluna', name: 'WatchLuna', emoji: '🌙', desc: 'Platus angliškas filmų ir serialų katalogas', provider: WL },
};
const PROVIDER_BY_TYPE = { filmas: EIGHT, serialai: EIGHT, movie: WL, tv: WL, tff: TF, tfs: TF };
const SOURCE_BY_PROVIDER = id => Object.values(SOURCES).find(s => s.provider.id === id);

/* ------------------------------- Stremio add-on ------------------------------
   stremio.js holds the add-on itself; here it gets the two Lithuanian sources.
   Slugs are passed around decoded and encoded again for each request. */

function decodeSlug(slug) {
  try { return decodeURIComponent(slug); } catch { return slug; }
}

// TOPfilmai names its poster files after the film: "…-tt39316936-poster.webp"
// (IMDb) or "693134_poster_….jpg" (TMDB), and after the show and season:
// "poster-203857-s3.webp" (TMDB). The oldest ones are a bare hash.
function posterIds(poster) {
  return {
    imdbId: poster.match(/\btt\d{7,10}\b/)?.[0],
    tmdbId: poster.match(/\/(\d{1,8})_poster_/)?.[1] || poster.match(/\/poster-(\d{1,8})-s?\d{1,2}\./)?.[1],
  };
}

// The original name stands only in the page's description for search engines:
// "Serialas Diplomatė 3 sezonas (The Diplomat 3 Season, 2025) – žiūrėkite…"
function tfOriginal(html) {
  const text = cheerio.load(html)('meta[name="description"]').attr('content') || '';
  return text.match(/\(([^()]*(?:\([^()]*\)[^()]*)*), \d{4}(?:-\d{4})?\)/)?.[1].trim() || '';
}

// `type` is "movie" or "series", `types` holds the source's path for each
async function stremioCards(provider, types, query, page, type) {
  const prefix = `/t/${types[type]}/`;
  const items = query ? await provider.search(query)
    : (await provider.archive(type === 'series' ? 'serialai' : 'filmas', page)).items;
  return items.filter(c => c.url.startsWith(prefix))
    .map(c => ({ ...c, slug: decodeSlug(c.url.slice(prefix.length)) }));
}

// One-byte request that proves the film can be fetched and tells its size.
// TOPfilmai's CDN may answer with a ~30 s clip under a valid 206, so a small
// file counts as unavailable (null), a deleted one as gone (false). Any other
// failure throws, so the add-on tries again rather than remember it. The size
// can't prove that the film is whole.
const MIN_FILM_BYTES = 32 * 1024 * 1024;
const MIN_EPISODE_BYTES = 4 * 1024 * 1024;   // cartoons run for a few minutes
async function stremioFile(url, referer, headers = {}, min = MIN_FILM_BYTES) {
  const up = await openUpstream(await resolveCdn(url, referer), {
    headers: { 'User-Agent': UA, Referer: referer, Accept: '*/*', ...headers, Range: 'bytes=0-0' },
  });
  up.body?.on('error', () => {});
  up.body?.destroy();
  const bytes = Number(String(up.header('content-range') || '').match(/\/(\d+)$/)?.[1]);
  if (up.status === 404 || up.status === 410) return false;
  if (up.status !== 206 || !bytes) throw new Error(`vaizdo serveris grąžino ${up.status}`);
  if (bytes < min) {
    console.log(`stremio: vietoj filmo ${bytes} B failas — ${new URL(url).pathname}`);
    return null;
  }
  const expires = Number(url.match(/[?&](?:e|expires)=(\d{10})\b/)?.[1]) * 1000 || 0;
  return { path: streamFiles([{ url }], referer), bytes, expires };
}

const stremioAccess = stremioSetup.loadToken(__dirname);
const stremioOrigin = stremioSetup.publicOrigin(__dirname);
const stremioSettings = stremioSetup.settingsFile(stremioAccess.dir && path.join(stremioAccess.dir, 'stremio-settings.json'));

const EIGHT_TYPES = { movie: 'filmas', series: 'serialai' };
const TF_TYPES = { movie: 'tff', series: 'tfs' };

// The Streamtape server among a film's or an episode's 8filmai servers: the one
// that can be played without a browser.
function eightPlayer(servers) {
  const tape = (servers || []).find(s => !s.isTrailer && /STREAMT/i.test(s.tag));
  const q = tape && new URL(tape.play, 'http://localhost').searchParams;
  return q && { post: q.get('post'), type: q.get('type'), nume: q.get('nume') };
}

async function tfEpisodes(slug) {
  const { pl } = await tfPlaylist(enc(slug));
  if (pl?.kind !== 'series') throw new Error('serijų sąrašas negautas');
  // older lists name the episode in `comment`
  return pl.list.map(e => ({ label: e.title || e.comment, player: { file: e.file } }));
}

const STREMIO_SOURCES = { eight: '8filmai', top: 'TOPfilmai' };
const stremioAddon = require('./stremio')({
  token: stremioAccess.token,
  originOf: stremioOrigin,
  settings: stremioSettings.get,
  cacheFile: stremioAccess.dir && path.join(stremioAccess.dir, 'stremio-cache.json'),
  tmdb: TMDB_KEY ? {
    imdbId: async (type, id) =>
      (await tmdb(`/${type === 'series' ? 'tv' : 'movie'}/${enc(id)}/external_ids`)).imdb_id,
    async titles(id) {
      const show = await tmdb(`/tv/${enc(id)}?language=lt-LT`);
      return [show.original_name, show.name];
    },
    async search(name) {
      const { results } = await tmdb('/search/tv?language=lt-LT&query=' + enc(name));
      const same = (results || []).filter(r => [r.original_name, r.name].some(n =>
        String(n).toLowerCase() === name.toLowerCase())).slice(0, 3);
      return Promise.all(same.map(async r => (await tmdb(`/tv/${r.id}/external_ids`)).imdb_id));
    },
  } : null,
  sources: {
    eight: {
      name: STREMIO_SOURCES.eight,
      originals: true,   // cards and pages carry the original title
      list: (query, page, type) => stremioCards(EIGHT, EIGHT_TYPES, query, page, type),
      async detail(slug, type) {
        const d = await EIGHT.detail(EIGHT_TYPES[type], slug);
        return {
          ...d, poster: d.poster.replace('/t/p/w185/', '/t/p/w342/'), player: eightPlayer(d.servers),
          // the whole site is dubbed, so a series without a language is offered
          // too, but marked as unconfirmed
          ...(type === 'series' && !d.lang ? { lang: 'LT', assumed: true } : {}),
        };
      },
      episodes: async slug => ((await EIGHT.detail('serialai', slug)).episodes || [])
        .map(e => ({ label: e.label, player: eightPlayer(e.servers) })),
      async media(item) {
        if (!item.player) return null;
        const embed = await EIGHT.play(item.player);
        if (!isStreamtapeHost(new URL(embed).host)) return null;
        const file = await resolveStreamtapeMp4(embed);
        if (!file) throw new Error('Streamtape nuoroda nerasta');
        return stremioFile(file.url, file.referer, {}, item.from ? MIN_EPISODE_BYTES : MIN_FILM_BYTES);
      },
      web: (item, origin) => `${origin}/t/${EIGHT_TYPES[item.type]}/${enc(item.slug)}`,
    },
    top: {
      name: STREMIO_SOURCES.top,
      credits: true,     // pages name the director
      // its search ignores words this short, and "9-1-1" is three of them
      list: async (query, page, type) => (await stremioCards(TF, TF_TYPES, query.replace(/(?<=\d)-(?=\d)/g, ''), page, type))
        .map(c => ({ ...c, ...posterIds(c.poster) })),
      // Metadata only: the playback link is asked for when it is needed.
      async detail(slug, type) {
        const html = await tfGet('/' + enc(slug));
        const d = tfParseDetail(html);
        // some series have the language only on their episodes: "8 Serija LT"
        if (type === 'series' && !d.lang && (await tfEpisodes(slug)).every(e => /\bLT\b/.test(e.label))) d.lang = 'LT';
        return { ...d, original: tfOriginal(html), ...posterIds(d.poster), kind: type };
      },
      episodes: tfEpisodes,
      async media(item) {
        let file = item.player?.file;
        if (!item.from) {
          const { pl } = await tfPlaylist(enc(item.slug));
          if (!pl) throw new Error('vaizdo nuoroda negauta');
          file = pl.kind === 'movie' && pl.file;
        }
        if (!file || !isTfCdn(file)) return null;
        return stremioFile(file, TF_STREAM_REFERER, TF_MEDIA_HEADERS, item.from ? MIN_EPISODE_BYTES : MIN_FILM_BYTES);
      },
      web: item => TOPFILMAI + '/' + enc(item.slug),
    },
  },
});
stremioRouter.use(stremioAddon);

function activeSourceId(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)mpsrc=([a-z0-9]+)/i);
  return m && SOURCES[m[1]] ? m[1] : null;
}
function activeProvider(req) {
  const id = activeSourceId(req);
  return id ? SOURCES[id].provider : null;
}
function cookieVal(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
  try { return m ? decodeURIComponent(m[1]) : ''; } catch { return ''; }
}

/* -------------------------------- rendering -------------------------------- */

function layout(title, body, { query = '', active = '', source = '', hideNav = false } = {}) {
  // IPTV (Live TV) mode hides the movie/series-only items (Filmai, Serialai and
  // the search bar), since they don't apply to live channels.
  const iptv = active === 'tv';
  const nav = hideNav ? '' : [
    ['/', 'Pradžia', 'home'],
    ['/filmai', 'Filmai', 'filmai'],
    ['/serialai', 'Serialai', 'serialai'],
    ['/sarasas', 'Sąrašas', 'wishlist'],
  ].filter(([, , key]) => !(iptv && (key === 'filmai' || key === 'serialai')))
    .map(([href, label, key]) =>
    `<a class="navlink${active === key ? ' active' : ''}" href="${href}">${label}</a>`).join('');
  return `<!DOCTYPE html>
<html lang="lt">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<link rel="icon" href="${asset('/favicon.svg')}" type="image/svg+xml">
<link rel="alternate icon" href="${asset('/favicon.png')}" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="${asset('/apple-touch-icon.png')}">
<meta name="theme-color" content="#14151a">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${asset('/tv.css')}">
</head>
<body>
<header class="topbar${hideNav ? ' bare' : ''}">
  <a class="logo" href="/">🎬 Filmai</a>
  ${hideNav ? '' : `<nav>${nav}</nav>
  ${iptv ? '' : `<a class="navlink search-link${active === 'search' ? ' active' : ''}" href="/search">Ieškoti</a>
  <form class="search" action="/search" method="get">
    <input type="search" name="q" placeholder="Ieškoti filmo ar serialo..." value="${esc(query)}" enterkeyhint="search">
    <button type="submit">Ieškoti</button>
  </form>`}`}
  ${source ? `<a class="navlink source-switch" href="/sources" title="Keisti šaltinį">${esc(source)} ⇄</a>` : ''}
  <a class="navlink logout" href="/logout">Atsijungti</a>
</header>
<main>
${body}
</main>
<script src="${asset('/tv.js')}"></script>
</body>
</html>`;
}

function cardHtml(i) {
  const seen = !!watched[watchedKey(i.url)];
  return `
  <a class="card${seen ? ' is-watched' : ''}" href="${esc(i.url)}">
    <div class="poster">
      <img loading="lazy" src="${esc(i.poster)}" alt="${esc(i.title)}">
      ${i.rating ? `<span class="badge">★ ${esc(String(i.rating).replace(/[^\d.,]/g, ''))}</span>` : ''}
      ${i.episodes ? `<span class="badge eps">${esc(i.episodes)} ser.</span>` : ''}
      ${i.kind === 'serialai' ? `<span class="badge kind">Serialas</span>` : ''}
      ${seen ? `<span class="badge watched">✓ Žiūrėta</span>` : ''}
    </div>
    <div class="card-title">${esc(i.title)}</div>
  </a>`;
}

function cardGrid(items) {
  return `<div class="grid">` + items.map(cardHtml).join('') + `</div>`;
}

// one horizontally scrolling shelf — on a TV, left/right walks the shelf and
// up/down jumps between shelves, so the home page needs far fewer key presses
function cardRow(items) {
  return `<div class="row">` + items.map(cardHtml).join('') + `</div>`;
}

// "Tęsti žiūrėti" shelf: straight back into the player where it was left off
function continueRow() {
  const items = continueItems();
  if (!items.length) return '';
  const left = (s) => {
    const m = Math.max(1, Math.round(s / 60));
    return m >= 60 ? `${Math.floor(m / 60)} val. ${m % 60} min` : `${m} min`;
  };
  return `
    <h2 class="section-title">Tęsti žiūrėti
      <form class="inline-form" method="post" action="/progress/clear"><button type="submit" class="more">Išvalyti</button></form>
    </h2>
    <div class="row">` + items.map(r => {
    const pct = r.dur > 0 ? Math.min(100, Math.round((r.pos / r.dur) * 100)) : 0;
    const sub = r.done
      ? `Baigta: ${r.ep}`
      : [r.ep, r.dur > 0 && r.pos > 0 ? `liko ${left(r.dur - r.pos)}` : ''].filter(Boolean).join(' · ');
    // the ✕ is a sibling form (a button can't sit inside the card's <a>),
    // laid over the poster corner; on a remote it is one press Up from the card
    return `
  <div class="cont-item">
  <a class="card cont" href="${esc(r.done ? encodeURI(r.key) : r.play)}">
    <div class="poster">
      ${r.poster ? `<img loading="lazy" src="${esc(r.poster)}" alt="">` : `<div class="poster-ph">▶</div>`}
      ${r.kind === 'serialai' ? `<span class="badge kind">Serialas</span>` : ''}
      ${pct ? `<span class="progress"><i style="width:${pct}%"></i></span>` : ''}
    </div>
    <div class="card-title">${esc(r.title || '')}</div>
    ${sub ? `<div class="card-sub">${esc(sub)}</div>` : ''}
  </a>
  <form class="cont-rm" method="post" action="/progress/remove">
    <input type="hidden" name="key" value="${esc(r.key)}">
    <button type="submit" class="cont-x" aria-label="Pašalinti iš sąrašo" title="Pašalinti iš sąrašo">✕</button>
  </form>
  </div>`;
  }).join('') + `</div>`;
}

// "Mano sąrašas" shelf on the home page (newest first)
function wishlistRow(limit = 12) {
  const items = Object.entries(wishlist)
    .sort((a, b) => (b[1].t || 0) - (a[1].t || 0))
    .slice(0, limit)
    .map(([key, w]) => ({ url: encodeURI(key), title: w.title || '', poster: w.poster || '', rating: w.rating, kind: w.kind }));
  if (!items.length) return '';
  return `
    <h2 class="section-title">Mano sąrašas <a class="more" href="/sarasas">Visi ›</a></h2>
    ${cardRow(items)}`;
}

// the ad-free play URL for a server list, or null if no ad-free-capable server.
// 8filmai's Streamtape -> &bypass=1 (direct MP4); WatchLuna's MoviesAPI ->
// &adfree=1 (decrypted HLS). Both render in our own player instead of an ad iframe.
function adFreeHref(servers) {
  const st = (servers || []).find(s => /STREAMT/i.test(s.tag || ''));
  if (st) return st.play + '&bypass=1';
  const ma = (servers || []).find(s => /MoviesAPI/i.test(s.tag || ''));
  if (ma) return ma.play + '&adfree=1';
  return null;
}

// Every way to play one film/episode, each under a stable key so the pick can
// be remembered across titles (cookie mpsrv_<source>, written by tv.js). The
// ad-free variants come first: 8filmai's Streamtape -> direct MP4, WatchLuna's
// MoviesAPI -> decrypted HLS; "v2" is the same stream in the Playerjs UI.
function playOptions(servers) {
  const out = [];
  const af = adFreeHref(servers);
  if (af) {
    out.push({ key: 'adfree', label: 'Be reklamų', tag: '', cls: 'adfree', href: af });
    out.push({ key: 'adfree2', label: 'Be reklamų v2', tag: '', cls: 'adfree2', href: af + '&player=pjs' });
  }
  const used = new Set(['adfree', 'adfree2', 'site']);
  for (const s of servers || []) {
    const base = String(s.tag || s.name || 'srv');
    let key = base;
    for (let n = 2; used.has(key); n++) key = `${base}#${n}`;
    used.add(key);
    out.push({
      key, label: s.name || 'Serveris', tag: s.tag || '',
      cls: s.isTrailer ? 'trailer' : '', href: s.play, isTrailer: !!s.isTrailer,
    });
  }
  return out;
}

// `pref` is the play option the viewer picked last on this source (see
// playOptions). Everything needed to start watching sits beside the poster, so
// on a TV nothing has to be scrolled to: a film gets one main "Žiūrėti" button
// (the remembered option, else the ad-free one), a series gets "Tęsti" plus a
// grid of episode tiles that all use the server picked once above them.
// Picking another server reloads the page (tv.js sets the cookie first), so a
// tile carries one link, not one per server: a long series used to be over a
// megabyte of HTML.
function detailPage(d, sourceName, { sourceId = '', pref = '' } = {}) {
  const wkey = watchedKey(d.backUrl);
  const wrec = watched[wkey];
  const seenEps = (wrec && wrec.eps) || [];
  const wlKind = /^\/t\/(serialai|tv|tfs)\//.test(wkey || '') ? 'serialai' : 'filmas';
  const inWishlist = !!wishlist[wkey];
  const wishlistBtn = wkey ? `
  <form class="wishlist-form" method="post" action="/wishlist/toggle">
    <input type="hidden" name="key" value="${esc(wkey)}">
    <input type="hidden" name="title" value="${esc(d.title)}">
    <input type="hidden" name="poster" value="${esc(d.poster)}">
    <input type="hidden" name="kind" value="${wlKind}">
    <input type="hidden" name="rating" value="${esc(d.rating || '')}">
    <button type="submit" class="btn wishlist-btn${inWishlist ? ' active' : ''}" aria-pressed="${inWishlist}">
      <span class="wl-on">✓ Sąraše</span><span class="wl-off">+ Į sąrašą</span>
    </button>
  </form>` : '';

  // optional "site's own player" (TopFilmai) — Playerjs with the source
  // playlist; for a series it carries every episode
  const siteOpt = d.sitePlayer
    ? { key: 'site', label: 'Originalus grotuvas', tag: 'svetainės', cls: 'siteplayer', href: d.sitePlayer }
    : null;
  const named = (o) => o.key === 'adfree' || o.key === 'adfree2' || o.key === 'site';
  const optBtn = (o) => `
      <a class="btn srv${o.cls ? ' ' + o.cls : ''}"${o.isTrailer ? '' : ` data-srv="${esc(o.key)}"`} href="${esc(o.href)}">▶ ${esc(o.label)}${o.tag ? ` <small>${esc(o.tag)}</small>` : ''}</a>`;

  let watch = '';     // play buttons, beside the poster
  let sources = '';   // the episode grid under it (series only)
  let emptyNote = '';
  if (d.kind === 'movie') {
    const opts = playOptions(d.servers);
    if (siteOpt) opts.push(siteOpt);
    const playable = opts.filter(o => !o.isTrailer);
    const main = playable.find(o => o.key === pref) || playable.find(o => o.key === 'adfree') || playable[0];
    if (main) {
      watch += `
      <a class="btn srv play-main${main.cls ? ' ' + main.cls : ''}" data-srv="${esc(main.key)}" href="${esc(main.href)}">▶ Žiūrėti <small>${esc(named(main) ? main.label : (main.tag || main.label))}</small></a>`;
    } else {
      emptyNote = `<p class="empty">Šaltinių nerasta.</p>`;
    }
    watch += opts.filter(o => o !== main).map(optBtn).join('');
  } else {
    const eps = d.episodes || [];
    // "Next up" follows viewing order; some sources list the newest episode
    // first, so the direction is read off the episode numbers in the labels.
    const epNum = (l) => { const m = String(l).match(/\d+/g); return m ? parseInt(m[m.length - 1], 10) : NaN; };
    const newestFirst = eps.length > 1 && epNum(eps[0].label) > epNum(eps[eps.length - 1].label);
    const viewOrder = (i) => (newestFirst ? eps.length - 1 - i : i);
    let lastSeen = -1;
    eps.forEach((ep, i) => { if (seenEps.includes(ep.label)) lastSeen = Math.max(lastSeen, viewOrder(i)); });
    const nextOrder = lastSeen >= 0 && lastSeen + 1 < eps.length ? lastSeen + 1 : -1;
    const nextIdx = nextOrder < 0 ? -1 : (newestFirst ? eps.length - 1 - nextOrder : nextOrder);

    // one server for the whole list: the remembered one, else the ad-free one
    const epOpts = eps.map(ep => playOptions(ep.servers));
    const chips = new Map();   // option key -> chip text, in first-seen order
    epOpts.forEach(list => list.forEach(o => { if (!chips.has(o.key)) chips.set(o.key, o.tag || o.label); }));
    const sel = chips.has(pref) ? pref : chips.has('adfree') ? 'adfree' : (chips.keys().next().value || '');
    const multi = chips.size > 1;
    // an episode that lacks the picked server falls back to its own first option
    const hrefOf = (i) => {
      const o = epOpts[i].find(x => x.key === sel) || epOpts[i][0];
      return o ? o.href : '';
    };

    // the main button: the episode after the last watched one, or the first
    // episode of a series nothing has been watched of yet
    const startIdx = nextIdx >= 0 ? nextIdx
      : (lastSeen < 0 && eps.length ? (newestFirst ? eps.length - 1 : 0) : -1);
    if (startIdx >= 0 && hrefOf(startIdx)) {
      watch += `
      <a class="btn srv resume" data-epi="${startIdx}" href="${esc(hrefOf(startIdx))}">▶ ${nextIdx >= 0 ? 'Tęsti' : 'Žiūrėti'}: ${esc(eps[startIdx].label)}</a>`;
    }
    if (siteOpt) watch += optBtn(siteOpt);

    // Groups keep the grid short on a remote: one per season where the source
    // gives seasons, else ranges of EP_GROUP for a list over 60 episodes. The
    // group holding "next up" opens first.
    const EP_GROUP = 50;
    const seasonNos = eps.length && eps.every(e => e.season != null) ? [...new Set(eps.map(e => e.season))] : [];
    const groups = [];
    if (seasonNos.length > 1) {
      let a = 0;
      for (let i = 1; i <= eps.length; i++) {
        if (i === eps.length || eps[i].season !== eps[a].season) {
          groups.push({ a, b: i, label: String(eps[a].season) });
          a = i;
        }
      }
    } else if (eps.length > 60) {
      for (let a = 0; a < eps.length; a += EP_GROUP) {
        const b = Math.min(a + EP_GROUP, eps.length);
        const x = epNum(eps[a].label), y = epNum(eps[b - 1].label);
        groups.push({ a, b, label: Number.isNaN(x) || Number.isNaN(y) ? `${a + 1}–${b}` : `${x}–${y}` });
      }
    } else if (eps.length) {
      groups.push({ a: 0, b: eps.length, label: '' });
    }
    // open on "next up"; if everything is watched, on the last watched one
    const openIdx = nextIdx >= 0 ? nextIdx
      : lastSeen >= 0 ? (newestFirst ? eps.length - 1 - lastSeen : lastSeen) : 0;
    const activeGroup = Math.max(0, groups.findIndex(g => openIdx >= g.a && openIdx < g.b));
    const tabs = groups.length > 1
      ? `<div class="ep-ranges">${seasonNos.length > 1 ? `<span class="subs-label">Sezonas:</span>` : ''}` + groups.map((g, gi) =>
        `<button type="button" class="chip ep-range${gi === activeGroup ? ' active' : ''}" data-g="${gi}">${esc(g.label)}</button>`).join('') + `</div>`
      : '';

    // tile text: the bare episode number where the label holds just one
    // ("12 serija", "3 Serija LT"); a label with more to say is kept whole
    const shorts = eps.map(ep => {
      if (ep.num != null) return String(ep.num);
      const label = String(ep.label).trim();
      const m = label.match(/\d+/g);
      return m && m.length === 1 && label.length <= 20 ? m[0] : label;
    });
    const nums = shorts.every(s => s.length <= 4);
    const tile = (ep, i) => {
      const href = hrefOf(i);
      if (!href) return '';
      const seen = seenEps.includes(ep.label);
      return `<a class="ep-tile${seen ? ' is-watched' : ''}${i === nextIdx ? ' is-next' : ''}" data-i="${i}" data-ep="${esc(ep.label)}" href="${esc(href)}">${esc(shorts[i])}${seen ? `<span class="eptick">✓</span>` : ''}</a>`;
    };
    const srvPick = multi
      ? `<div class="meta-row srv-pick"><span class="subs-label">Serveris:</span>` + [...chips].map(([k, t]) =>
        `<button type="button" class="chip srv-opt${k === sel ? ' active' : ''}" data-srv="${esc(k)}">${esc(t)}</button>`).join('') + `</div>`
      : '';

    sources = `<h2 class="section-title">Epizodai <small class="count">${eps.length}</small></h2>`
      + srvPick + tabs
      + groups.map((g, gi) =>
        `<div class="ep-group ep-grid${nums ? ' nums' : ''}" data-g="${gi}"${groups.length > 1 && gi !== activeGroup ? ' hidden' : ''}>`
        + eps.slice(g.a, g.b).map((ep, k) => tile(ep, g.a + k)).join('') + `</div>`).join('');
    if (!eps.length) sources += `<p class="empty">Epizodų nerasta.</p>`;
  }

  const body = `
  <div class="detail" data-source="${esc(sourceId)}">
    <img class="detail-poster" src="${esc(d.poster)}" alt="${esc(d.title)}">
    <div class="detail-info">
      <h1>${esc(d.title)}</h1>
      ${d.original ? `<div class="orig-title">${esc(d.original)}</div>` : ''}
      <div class="meta-row">
        ${wrec ? `<span class="chip watched">✓ Žiūrėta</span>` : ''}
        <span class="chip">${d.kind === 'movie' ? 'Filmas' : 'Serialas'}</span>
        ${d.year ? `<span class="chip">${esc(d.year)}</span>` : ''}
        ${d.imdb ? `<span class="chip">IMDb ${esc(d.imdb)}</span>` : ''}
        ${d.runtime ? `<span class="chip">${esc(d.runtime)}</span>` : ''}
        ${d.lang ? `<span class="chip">${esc(d.lang)}</span>` : ''}
        ${d.rating ? `<span class="chip">★ ${esc(d.rating)}${d.votes ? ` (${esc(d.votes)})` : ''}</span>` : ''}
        ${d.imdbId ? `<span class="chip subs-chip" id="lt-subs" hidden></span>` : ''}
      </div>
      ${d.genres.length ? `<div class="meta-row">${d.genres.map(g => `<span class="chip genre">${esc(g)}</span>`).join('')}</div>` : ''}
      <div class="watch">${watch}${wishlistBtn}
      </div>
      ${emptyNote}
      ${d.imdbId ? `<div class="meta-row subs-row" id="sub-pick">
        <span class="subs-label">Subtitrai:</span>
        <button type="button" class="chip subs-pick active" data-sub="off">Išjungta</button>
        <button type="button" class="chip subs-pick" data-sub="en">EN</button>
        <button type="button" class="chip subs-pick" data-sub="lt" hidden>LT</button>
      </div>` : ''}
      ${d.description ? `<p class="desc">${esc(d.description)}</p>` : ''}
    </div>
  </div>
  ${sources}
  ${d.cast && d.cast.length ? `<h2 class="section-title">Vaidina</h2>
  <div class="cast">` + d.cast.map(c => `
    <div class="person">
      <img loading="lazy" src="${esc(c.img)}" alt="">
      <div class="person-name">${esc(c.name)}</div>
      <div class="person-role">${esc(c.role)}</div>
    </div>`).join('') + `</div>` : ''}
  ${d.imdbId ? `<script>
  /* The VidSrc player pulls its subtitle list from the free OpenSubtitles REST
     API by imdb id — query the same endpoint to show whether LT subs exist
     (the LT button appears only then). The picker itself is handled in tv.js:
     the choice is written into every play link as &sub=, which /play turns into
     the embed's ds_lang; the default is off (the player starts without
     subtitles). */
  (function () {
    var el = document.getElementById('lt-subs');
    var pick = document.getElementById('sub-pick');
    fetch('https://rest.opensubtitles.org/search/imdbid-${esc(d.imdbId)}/sublanguageid-lit')
      .then(function (r) { return r.json(); })
      .then(function (a) {
        var yes = a && a.length;
        el.textContent = yes ? '✓ LT subtitrai' : 'LT subtitrų nėra';
        el.className = 'chip subs-chip ' + (yes ? 'subs-yes' : 'subs-no');
        el.hidden = false;
        if (yes) pick.querySelector('button[data-sub="lt"]').hidden = false;
      })
      .catch(function () {});
  })();
  </script>` : ''}`;
  return layout(d.title, body, { source: sourceName });
}

function errorPage(res, err, backUrl = '/') {
  res.status(502).send(layout('Klaida', `
  <div class="errorbox">
    <h1>Nepavyko pasiekti šaltinio</h1>
    <p>${esc(err.message || String(err))}</p>
    <a class="btn" href="${esc(backUrl)}">Grįžti</a>
    <a class="btn" href="">Bandyti dar kartą</a>
    <a class="btn alt" href="/sources">Keisti šaltinį</a>
  </div>`));
}

/* ---------------------------------- routes --------------------------------- */

app.get('/sources', (req, res) => {
  // IPTV is "current" when it was the last thing picked (mpiptv flag, set by
  // /set-source?src=iptv); otherwise the current movie source (mpsrc) is.
  const iptvCurrent = /(?:^|;\s*)mpiptv=1\b/.test(req.headers.cookie || '');
  const cur = iptvCurrent ? null : activeSourceId(req);
  const cards = Object.values(SOURCES).map(s => `
    <a class="source-card${cur === s.id ? ' active' : ''}" href="/set-source?src=${s.id}">
      <div class="source-emoji">${s.emoji}</div>
      <div class="source-name">${esc(s.name)}</div>
      <div class="source-desc">${esc(s.desc)}</div>
      ${cur === s.id ? `<div class="source-current">✓ Dabartinis</div>` : `<div class="source-pick">Pasirinkti</div>`}
    </a>`).join('');
  // Live TV isn't a movie/series source, so it's not in SOURCES — it's a
  // separate destination offered here instead of in the top nav.
  const iptvCard = `
    <a class="source-card iptv${iptvCurrent ? ' active' : ''}" href="/set-source?src=iptv">
      <div class="source-emoji">📺</div>
      <div class="source-name">IPTV</div>
      <div class="source-desc">Tiesioginė televizija</div>
      ${iptvCurrent ? `<div class="source-current">✓ Dabartinis</div>` : `<div class="source-pick">Pasirinkti</div>`}
    </a>`;
  res.send(layout('Pasirink šaltinį', `
    <div class="sources-intro">
      <h1>Iš kur ieškoti?</h1>
      <p class="wide-only">Pasirink filmų ir serialų šaltinį arba žiūrėk tiesioginę televiziją. Visada gali jį pakeisti viršuje.</p>
    </div>
    <div class="source-grid">${cards}${iptvCard}</div>
    <p class="sources-more"><a class="btn alt" href="/stremio-setup">🧩 Stremio</a></p>`, { hideNav: true }));
});

// Which sources the add-on uses and which shelves Stremio's home screen shows
function stremioSettingsForm(state) {
  const { off, hidden } = stremioSettings.get();
  const box = (name, value, label, on) =>
    `<label class="setup-box"><input type="checkbox" name="${name}" value="${esc(value)}"${on ? ' checked' : ''}> <span>${label}</span></label>`;
  const shelfName = s => (s.source ? `${esc(s.name)}: ${s.type === 'movie' ? 'filmai' : 'serialai'}` : `${esc(s.name)} <small>(visi šaltiniai kartu)</small>`);
  const note = {
    ok: '<p class="setup-ok">✓ Išsaugota. „Stremio“ skiltyje <b>Addons</b> (<b>Priedai</b>) atverk „Filmai lietuviškai“ ir paspausk <b>Upgrade</b> (<b>Atnaujinti</b>), tada „Stremio“ paleisk iš naujo.</p>',
    klaida: '<p class="setup-note">⚠ Nepavyko išsaugoti. Bandyk dar kartą.</p>',
  }[state] || '';
  return `
      <h2 id="rodyti">Ką rodyti</h2>
      ${note}
      <form method="post" action="/stremio-setup">
        <p><b>Šaltiniai.</b> Jei šaltinis nebeveikia, išjunk jį: priedas jo nebelauks nei lentynose, nei paieškoje, nei prie filmų.</p>
        ${Object.entries(STREMIO_SOURCES).map(([id, name]) => box('source', id, name, !off.includes(id))).join('')}
        <p><b>Lentynos pradžios lange.</b> Nepažymėtos lentynos lieka skiltyje <b>Discover</b> (<b>Atrasti</b>).</p>
        ${stremioAddon.shelves.map(s => box('shelf', s.key, shelfName(s), !hidden.includes(s.key))).join('')}
        <p><button type="submit" class="btn">Išsaugoti</button></p>
      </form>`;
}

app.post('/stremio-setup', (req, res) => {
  const checked = name => [].concat(req.body?.[name] || []);
  let state = 'ok';
  try {
    stremioSettings.save({
      off: Object.keys(STREMIO_SOURCES).filter(id => !checked('source').includes(id)),
      hidden: stremioAddon.shelves.map(s => s.key).filter(key => !checked('shelf').includes(key)),
    });
  } catch (e) {
    console.error('stremio: nustatymai neišsaugoti:', e.message);
    state = 'klaida';
  }
  res.redirect(303, `/stremio-setup?rodyti=${state}#rodyti`);
});

// How to add our films to the Stremio app. The link holds the add-on's private
// token, so the page is behind the login and must not be cached.
app.get('/stremio-setup', (req, res) => {
  const { token, problem } = stremioAccess;
  const origin = stremioOrigin(req);
  const manifest = `${origin}/stremio/${token}/manifest.json`;
  const visited = (req.headers.host || '').toLowerCase();
  const notes = [
    problem,
    token && new URL(origin).host !== visited
      ? `Nuoroda sukurta adresui ${origin}, o šį puslapį atidarei per ${visited}. Jei nuoroda neveikia, nustatyk STREMIO_BASE_URL=https://${visited}.` : '',
  ].filter(Boolean).map(n => `<p class="setup-note">⚠ ${esc(n)}</p>`).join('');
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.send(layout('Stremio priedas', `
    <div class="setup">
      <h1>🧩 Stremio priedas „Filmai lietuviškai“</h1>
      <p>Lietuviškai įgarsinti filmai ir serialai iš „8filmai“ ir „TOPfilmai“ tavo „Stremio“ programėlėje. „Torrentio“ ir kiti priedai veikia kaip veikę.</p>
      ${notes}
      ${token ? `
      <div class="watch">
        <a class="btn" id="st-install" href="${esc(manifest.replace(/^https?:/, 'stremio:'))}" autofocus>Įdiegti į Stremio</a>
        <button type="button" class="btn alt" id="st-copy">Kopijuoti nuorodą</button>
      </div>
      <input id="st-url" class="setup-url" type="text" readonly value="${esc(manifest)}" aria-label="Priedo nuoroda">
      <p class="setup-note">Nuoroda privati: ją turintis žmogus gali žiūrėti be slaptažodžio. Niekam jos nesiųsk.</p>
      ${stremioSettingsForm(req.query.rodyti)}` : ''}
      <h2>Kompiuteryje</h2>
      <ol>
        <li>Įdiek „Stremio“ ir prisijunk prie savo „Stremio“ paskyros.</li>
        <li>Šiame puslapyje paspausk <b>Įdiegti į Stremio</b> ir leisk naršyklei atidaryti programą.</li>
        <li>„Stremio“ lange paspausk <b>Install</b> (<b>Įdiegti</b>).</li>
        <li>Jei programa neatsidaro, paspausk <b>Kopijuoti nuorodą</b>, „Stremio“ atverk <b>Add-ons</b> (<b>Priedai</b>), pasirink <b>Add add-on</b> ir įklijuok nuorodą.</li>
      </ol>
      <h2>Jei priedą jau turi</h2>
      <p>Naujos lentynos ir serialai atsiranda tik atnaujinus priedą. „Stremio“ skiltyje <b>Addons</b> (<b>Priedai</b>) atverk „Filmai lietuviškai“ ir paspausk <b>Upgrade</b> (<b>Atnaujinti</b>). Nepašalink jo: atnaujintas priedas lieka toje pačioje vietoje, tad „Torrentio“ iš naujo diegti nereikia.</p>
      <h2>Kad lietuviški šaltiniai būtų pirmi</h2>
      <p>„Stremio“ šaltinius rodo priedų diegimo tvarka, todėl „Torrentio“ turi būti įdiegtas vėliau už šį priedą:</p>
      <ol>
        <li>Įdiek „Filmai lietuviškai“.</li>
        <li>„Stremio“ priedų skiltyje prie „Torrentio“ paspausk <b>Configure</b>. Atsidariusio puslapio su tavo nustatymais neuždaryk.</li>
        <li>„Stremio“ pašalink „Torrentio“ (<b>Uninstall</b>).</li>
        <li>Grįžk į „Torrentio“ puslapį ir paspausk <b>Install</b>.</li>
      </ol>
      <h2>Android TV</h2>
      <ol>
        <li>Pirmiausia įdiek priedą kompiuteryje arba telefone, kaip aprašyta aukščiau.</li>
        <li>Televizoriaus „Stremio“ prisijunk prie <b>tos pačios paskyros</b>. Priedai persikelia kartu su ja.</li>
        <li>Jei priedo dar nematai, visiškai uždaryk „Stremio“ ir atidaryk iš naujo.</li>
      </ol>
      <h2>Kaip naudotis</h2>
      <ul>
        <li>Pradžios lange ir skiltyje <b>Discover</b> atsiras bendros lentynos „Filmai lietuviškai“ ir „Serialai lietuviškai“ bei atskiros „8filmai“ ir „TOPfilmai“ filmų ir serialų lentynos. Jose naujausi įkėlimai yra viršuje.</li>
        <li>Visą šaltinio katalogą gali vartyti prie lentynos paspaudęs <b>See All</b> (<b>Žiūrėti visus</b>) arba skiltyje <b>Discover</b> (<b>Atrasti</b>) pasirinkęs filmus ar serialus ir katalogą „8filmai“ arba „TOPfilmai“.</li>
        <li>Atvėrus bet kurį filmą ar serialo seriją, šaltinių sąraše „🇱🇹 8filmai“ ir „🇱🇹 TOPfilmai“ rodomi šalia „Torrentio“, jei šaltinis ją turi lietuviškai.</li>
        <li>Paieška ieško abiejuose šaltiniuose, tinka ir lietuviški pavadinimai.</li>
      </ul>
      <p><a class="btn alt" href="/sources">‹ Grįžti</a></p>
    </div>
    <script>
      // the OK key of a TV remote is Enter, which would send the form instead
      document.querySelectorAll('.setup-box input').forEach(function (box) {
        box.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); box.checked = !box.checked; }
        });
      });
      document.getElementById('st-copy')?.addEventListener('click', async function () {
        var url = document.getElementById('st-url'), ok = false;
        try { await navigator.clipboard.writeText(url.value); ok = true; }
        catch (e) { url.select(); try { ok = document.execCommand('copy'); } catch (e2) {} }
        this.textContent = ok ? '✓ Nukopijuota' : 'Pažymėk ir nukopijuok nuorodą';
      });
    </script>`, { hideNav: true }));
});

app.get('/set-source', (req, res) => {
  const src = (req.query.src || '').toString();
  // IPTV: remember it as the current selection (mpiptv) and open Live TV
  if (src === 'iptv') {
    res.setHeader('Set-Cookie', 'mpiptv=1; Path=/; Max-Age=31536000; SameSite=Lax');
    return res.redirect('/tv');
  }
  if (!SOURCES[src]) return res.redirect('/sources');
  // a movie source becomes current, clearing the IPTV selection
  res.setHeader('Set-Cookie', [
    `mpsrc=${src}; Path=/; Max-Age=31536000; SameSite=Lax`,
    'mpiptv=; Path=/; Max-Age=0; SameSite=Lax',
  ]);
  res.redirect('/');
});

app.get('/', async (req, res) => {
  const id = activeSourceId(req);
  if (!id) return res.redirect('/sources');
  try {
    const sections = await SOURCES[id].provider.home();
    // shelves: continue watching, my list, then the source's own sections —
    // each with a link to the full catalogue page where one exists
    const moreLink = (t) => /serial/i.test(t) ? '/serialai' : /film/i.test(t) ? '/filmai' : '';
    const body = continueRow() + wishlistRow() + sections.map(s => {
      const more = moreLink(s.title);
      return `
      <h2 class="section-title">${esc(s.title)}${more ? ` <a class="more" href="${more}">Visi ›</a>` : ''}</h2>
      ${cardRow(s.items)}`;
    }).join('');
    res.send(layout('Filmai ir serialai', body, { active: 'home', source: SOURCES[id].name }));
  } catch (e) { errorPage(res, e); }
});

function archiveRoute(kind, label, activeKey) {
  return async (req, res) => {
    const id = activeSourceId(req);
    if (!id) return res.redirect('/sources');
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    try {
      const { items, hasMore } = await SOURCES[id].provider.archive(kind, page);
      const base = `/${activeKey}`;
      const pager = `
      <div class="pager">
        ${page > 1 ? `<a class="btn" href="${base}?page=${page - 1}">‹ Ankstesnis</a>` : ''}
        <span class="pageno">${page} psl.</span>
        ${hasMore ? `<a class="btn" href="${base}?page=${page + 1}">Kitas ›</a>` : ''}
      </div>`;
      res.send(layout(label, `<h2 class="section-title">${label}</h2>${cardGrid(items)}${pager}`,
        { active: activeKey, source: SOURCES[id].name }));
    } catch (e) { errorPage(res, e); }
  };
}
app.get('/filmai', archiveRoute('filmai', 'Filmai', 'filmai'));
app.get('/serialai', archiveRoute('serialai', 'Serialai', 'serialai'));

/* -------------------------------- wishlist -------------------------------- */

app.post('/wishlist/toggle', (req, res) => {
  const key = watchedKey((req.body.key || '').toString());
  const inList = toggleWishlist(key, {
    title: (req.body.title || '').toString(),
    poster: (req.body.poster || '').toString(),
    kind: (req.body.kind || 'filmas').toString(),
    rating: (req.body.rating || '').toString(),
  });
  // fetch() callers (progressive enhancement) get JSON; everyone else is
  // redirected back to where they came from so the button re-renders.
  if ((req.headers.accept || '').includes('application/json')) {
    return res.json({ inList });
  }
  res.redirect(key || '/');
});

// Which source/kind a wishlist key belongs to, derived from its /t/<type>/ path:
//   filmas|serialai -> 8filmai,  tff|tfs -> topfilmai,  movie|tv -> watchluna.
function wishlistMeta(key) {
  const m = /^\/t\/(filmas|serialai|movie|tv|tff|tfs)\//.exec(key || '');
  const type = m ? m[1] : 'filmas';
  const sourceId = (type === 'movie' || type === 'tv') ? 'watchluna'
    : (type === 'tff' || type === 'tfs') ? 'topfilmai' : '8filmai';
  return {
    sourceId,
    isSeries: (type === 'serialai' || type === 'tv' || type === 'tfs'),
  };
}

app.get('/sarasas', (req, res) => {
  const entries = Object.entries(wishlist)
    .sort((a, b) => (b[1].t || 0) - (a[1].t || 0))
    .map(([url, r]) => ({ url, rec: r, meta: wishlistMeta(url) }));

  // Source order follows the SOURCES definition; movies before series.
  let sections = '';
  for (const sid of Object.keys(SOURCES)) {
    const inSource = entries.filter(e => e.meta.sourceId === sid);
    if (!inSource.length) continue;
    const src = SOURCES[sid];
    let groups = '';
    for (const [label, isSeries] of [['Filmai', false], ['Serialai', true]]) {
      const items = inSource
        .filter(e => e.meta.isSeries === isSeries)
        .map(e => ({ url: e.url, poster: e.rec.poster, title: e.rec.title, kind: e.rec.kind, rating: e.rec.rating }));
      if (!items.length) continue;
      groups += `<h3 class="wl-subtitle">${label} <span class="wl-count">${items.length}</span></h3>${cardGrid(items)}`;
    }
    sections += `<section class="wl-source">
      <h2 class="section-title">${esc(src.emoji)} ${esc(src.name)} <span class="wl-count">${inSource.length}</span></h2>
      ${groups}
    </section>`;
  }

  const body = entries.length
    ? `<h1 class="wl-heading">Mano sąrašas <span class="wl-count">${entries.length}</span></h1>${sections}`
    : `<h2 class="section-title">Mano sąrašas</h2>
       <p class="empty">Sąrašas tuščias. Atidaryk filmą ar serialą ir paspausk „+ Į sąrašą".</p>`;
  const id = activeSourceId(req);
  res.send(layout('Mano sąrašas', body, { active: 'wishlist', source: id ? SOURCES[id].name : '' }));
});

app.get('/search', async (req, res) => {
  const id = activeSourceId(req);
  if (!id) return res.redirect('/sources');
  const q = (req.query.q || '').toString().trim();
  // The in-page form: on a TV the header shows an "Ieškoti" link instead of the
  // inline field (see tv.css), and this is where it leads. With a query it is
  // only shown in that compact layout, where the header field is hidden.
  const form = (extra) => `
    <form class="search search-page${extra}" action="/search" method="get">
      <input type="search" name="q" placeholder="Ieškoti filmo ar serialo..." value="${esc(q)}" enterkeyhint="search"${q ? '' : ' autofocus'}>
      <button type="submit">Ieškoti</button>
    </form>`;
  if (!q) {
    return res.send(layout('Paieška', `<h2 class="section-title">Paieška</h2>${form('')}`,
      { active: 'search', source: SOURCES[id].name }));
  }
  try {
    const results = await SOURCES[id].provider.search(q);
    const body = `${form(' compact-only')}
    <h2 class="section-title">Rezultatai: ${esc(q)} (${results.length})</h2>
    ${results.length ? `<div class="results">` + results.map(r => {
      const seen = !!watched[watchedKey(r.url)];
      return `
      <a class="result${seen ? ' is-watched' : ''}" href="${esc(r.url)}">
        <img loading="lazy" src="${esc(r.poster)}" alt="">
        <div class="result-info">
          <div class="result-title">${esc(r.title)}${r.original ? ` <span class="orig">/ ${esc(r.original)}</span>` : ''}</div>
          <div class="result-meta">
            ${seen ? `<span class="chip watched">✓ Žiūrėta</span>` : ''}
            <span class="chip">${r.kind === 'serialai' ? 'Serialas' : 'Filmas'}</span>
            ${r.rating ? `<span class="chip">★ ${esc(r.rating)}</span>` : ''}
            ${r.year ? `<span class="chip">${esc(r.year)}</span>` : ''}
          </div>
          ${r.desc ? `<p class="result-desc">${esc(r.desc)}</p>` : ''}
        </div>
      </a>`;
    }).join('') + `</div>` : `<p class="empty">Nieko nerasta.</p>`}`;
    res.send(layout(`Paieška: ${q}`, body, { query: q, active: 'search', source: SOURCES[id].name }));
  } catch (e) { errorPage(res, e); }
});

/* -------------------------------- TV routes -------------------------------- */

function channelAbbr(name) {
  const clean = String(name).replace(/\(.*?\)/g, '').trim();
  if (clean.length <= 5) return clean.toUpperCase();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 1) return clean.slice(0, 3).toUpperCase();
  return words.slice(0, 3).map(w => w[0]).join('').toUpperCase();
}

function channelTile(c) {
  // stable per-name hue so tiles without a logo still look distinct
  let h = 0;
  for (const ch of c.name) h = (h * 31 + ch.codePointAt(0)) % 360;
  const icon = c.logo
    ? `<img class="ch-logo" loading="lazy" src="${esc(c.logo)}" alt="" onerror="this.outerHTML='<span class=&quot;ch-abbr&quot;>${esc(channelAbbr(c.name))}</span>'">`
    : `<span class="ch-abbr" style="background:hsl(${h},45%,30%)">${esc(channelAbbr(c.name))}</span>`;
  // now/next programme placeholders, filled client-side from /tv/epg-now
  const epg = c.epg
    ? `<div class="ch-epg" data-epg="${esc(c.epg)}"><div class="ch-now"></div><div class="ch-next"></div></div>`
    : '';
  return `
    <a class="ch" href="/tv/play?c=${c.idx}">
      <span class="ch-no">${c.idx + 1}</span>
      ${icon}
      <span class="ch-name">${esc(c.name)}</span>
      ${epg}
    </a>`;
}

app.get('/tv', (req, res) => {
  const { groups, missing } = loadIptv();
  // In IPTV the header's source-switch reflects IPTV, not the stored movie source
  const opts = { active: 'tv', source: 'IPTV' };
  if (missing) {
    return res.send(layout('TV', `
      <div class="errorbox">
        <h1>Nerastas kanalų failas</h1>
        <p>Nepavyko sukurti <code>${esc(IPTV_FILE)}</code>. Patikrink, ar yra <code>${esc(IPTV_DEFAULT)}</code>, arba įkelk kanalų sąrašą rankiniu būdu.</p>
      </div>`, opts));
  }
  const download = `<p class="tv-tools"><a class="btn alt" href="/tv/playlist.m3u" download="iptv.m3u">⬇ Atsisiųsti grojaraštį (.m3u)</a></p>`;
  const body = download + (groups.map(g => `
    <h2 class="section-title">${esc(g.name)} <small class="count">${g.channels.length}</small></h2>
    <div class="chgrid">${g.channels.map(channelTile).join('')}</div>`).join('')
    || `<p class="empty">Kanalų sąrašas tuščias — papildyk iptv.m3u failą.</p>`)
    + `\n<script src="${asset('/epg-grid.js')}"></script>`;
  res.send(layout('TV kanalai', body, opts));
});

// hls.js player markup (shared by live TV and the MoviesAPI ad-free path).
// directUrl '' skips the browser-direct attempt (for Referer-locked streams that
// only work through the proxy); proxyUrl is the /tvproxy entry point. subTrack is
// an optional <track> (subtitles); initCaptions renders it natively (desktop +
// iOS, where it works windowed and in fullscreen) and falls back to a DOM
// overlay only on smart TVs, which don't paint <track> cues over hls.js/MSE
// video — see initCaptions in iptv.js.
function hlsPlayerInner(directUrl, proxyUrl, embedUrl = '', subTrack = '') {
  // A CSS-only "maximize" button, shown only when there are captions: native
  // fullscreen hands the <video> to a smart-TV hardware plane that's drawn above
  // the web page, hiding our DOM caption overlay. Instead this just blows the
  // player box up to fill the viewport while it stays in the page layer, so the
  // captions ride along and stay visible. See initFakeFs in iptv.js.
  const fsBtn = subTrack
    ? `<button id="tvfs" class="tv-fs" aria-label="Visas ekranas" title="Visas ekranas">⛶</button>`
    : '';
  return `<video id="tvvideo" class="playerframe" controls autoplay playsinline>${subTrack}</video>
    <button id="tvtap" class="tv-tap" hidden aria-label="Paleisti">▶</button>
    <div id="tverr" class="tv-err" hidden>Nepavyko paleisti. <a href="">Bandyti dar kartą</a></div>${fsBtn}
    <script src="${asset('/hls.min.js')}"></script>
    <script src="${asset('/iptv.js')}"></script>
    <script>initIptv(${JSON.stringify(directUrl)}, ${JSON.stringify(proxyUrl)}, ${JSON.stringify(embedUrl)});${subTrack ? `initCaptions(document.getElementById('tvvideo'));initFakeFs(document.getElementById('tvvideo'));` : ''}</script>`;
}

// Bare-<video> player for the ad-free MP4 streams. `src` is the URL the <video>
// loads — ideally a direct CDN URL (8filmai's Streamtape, resolved server-side
// so the client streams straight from the CDN at full speed), otherwise the
// /stream proxy (TopFilmai, whose CDN is Referer-locked and can't be handed to a
// browser). `fallback`, when set, is a /stream proxy URL initMp4 swaps to if the
// direct URL fails on this client. Carries the same tap-to-play / error-retry
// overlays as the hls.js player: smart-TV browsers block autoplay-with-sound
// until a gesture and expose no obvious controls, so a bare autoplaying <video>
// just sits there "not buffering". preload=auto starts the buffer immediately;
// initMp4 shows ▶ when play() is rejected (see iptv.js). referrerpolicy=
// no-referrer because the CDN URL is verified to need no Referer.
// `minDuration` (seconds): a clip shorter than this is treated as a failed load
// — TopFilmai's CDN answers non-browser clients with a ~10 s "watch in the
// browser" decoy instead of an error.
function mp4PlayerInner(src, fallback = '', minDuration = 0) {
  return `<video id="tvvideo" class="playerframe" controls autoplay playsinline preload="auto" referrerpolicy="no-referrer" src="${esc(src)}"></video>
    <button id="tvtap" class="tv-tap" hidden aria-label="Paleisti">▶</button>
    <div id="tverr" class="tv-err" hidden>Nepavyko paleisti. <a href="">Bandyti dar kartą</a></div>
    <script src="${asset('/iptv.js')}"></script>
    <script>initMp4(document.getElementById('tvvideo'), ${JSON.stringify(fallback || '')}, ${Number(minDuration) || 0});</script>`;
}

// Build a Playerjs `file` value from raw URLs, each routed through /stream so
// Referer-locked CDNs keep serving: a single string for one file, or a
// {title,file} playlist array for several. The "/v.mp4" segment is ignored by
// /stream — it just lets Playerjs pick its MP4 engine by extension.
function streamFiles(files, referer) {
  const stream = u => `/stream/v.mp4?` +
    new URLSearchParams({ u, r: referer, s: streamSig(u, referer) }).toString();
  return files.length > 1
    ? files.map(f => ({ title: f.title || '', file: stream(f.url) }))
    : stream(files[0].url);
}

// House subtitle styling for Playerjs, to mirror the .tv-caption overlay our
// hls.js player draws: bigger, semi-bold white text on a translucent black box
// (Playerjs's defaults are small 14px/weight-400 with a near-opaque bg). Colors
// are hex without '#'; sub_bga is a 0–1 alpha; sizes are px.
const PJS_SUB_STYLE = {
  sub_size: 18, sub_size_fullscreen: 28, sub_weight: 600, sub_lineheight: 1.35,
  sub_color: 'ffffff', sub_bg: 1, sub_bgcolor: '000000', sub_bga: 0.6,
  sub_bgpadding: 4, sub_shadow: 1,
};

// Render the vendored Playerjs (public/playerjs.js, served from our origin, no
// domain lock). `file` is the final Playerjs file value — a URL string (MP4 with
// a .mp4-looking path, or HLS with .m3u8 visible in the URL) or a {title,file}
// playlist array. `subtitle`, when set, is Playerjs's "[Label]url" form (the url
// needs a .vtt/.srt in it) and is auto-enabled, styled per PJS_SUB_STYLE. Used
// by the TopFilmai site player and the 8filmai / WatchLuna "Be reklamų v2".
function playerjsInner(file, { subtitle = '', poster = '', playlistToFirst = false } = {}) {
  const safe = v => JSON.stringify(v).replace(/</g, '\\u003c');
  const opts = ['id:"player"'];
  if (poster) opts.push(`poster:${safe(poster)}`);
  opts.push(`file:${safe(file)}`);
  if (subtitle) {
    opts.push(`subtitle:${safe(subtitle)}`);
    for (const [k, v] of Object.entries(PJS_SUB_STYLE)) opts.push(`${k}:${safe(v)}`);
  }
  // Two captions fixes for "v2":
  // 1) Playerjs registers the subtitle track but leaves it OFF behind a settings
  //    submenu — useless on a TV remote, defeating the point of "v2". api(
  //    'subtitle',0) turns the first (only) track on, but only takes once the
  //    <video> is really playing (called before the proxied HLS manifest loads it
  //    just sets the menu label, then no-ops), so we wait for playback to start
  //    and enable exactly once.
  // 2) In fullscreen, captions vanish on smart TVs: the native fullscreen button
  //    fullscreens the bare <video>, dropping Playerjs's caption overlay (a DOM
  //    sibling) off the top layer. When the <video> itself becomes the fullscreen
  //    element we re-target fullscreen to the .player-box container (which holds
  //    both the video and the captions and already has the :fullscreen CSS).
  //    Refusal (desktop Firefox) is caught and harmless. Same trick as
  //    initCaptions in iptv.js.
  const enableSub = subtitle
    ? `(function(){var done=false;function go(){if(done)return;done=true;try{pjsp.api('subtitle',0)}catch(e){}}` +
      `var n=0,iv=setInterval(function(){var v=document.querySelector('#player video');` +
      `if(v){clearInterval(iv);v.addEventListener('playing',go);` +
      `v.addEventListener('timeupdate',function(){if(v.currentTime>0)go()})}else if(++n>60)clearInterval(iv)},200);` +
      `function fsEl(){return document.fullscreenElement||document.webkitFullscreenElement||null}` +
      `function onFs(){var v=document.querySelector('#player video');var b=v&&(v.closest('.player-box')||document.getElementById('player'));` +
      `if(!v||!b||fsEl()!==v)return;var rq=b.requestFullscreen||b.webkitRequestFullscreen;if(!rq)return;` +
      `try{var pr=rq.call(b);if(pr&&pr.catch)pr.catch(function(){})}catch(e){}}` +
      `document.addEventListener('fullscreenchange',onFs);document.addEventListener('webkitfullscreenchange',onFs)})();`
    : '';
  // Playerjs defaults a fresh playlist to the LAST (newest) episode. For the
  // TopFilmai site player, start at the first episode instead — but skip it when
  // a saved position for this URL exists, since then Playerjs resumes the
  // last-watched episode (which is what we want). api('prev') is the only working
  // jump, so step back until the source stops changing (= reached the first).
  const playlistInit = playlistToFirst
    ? `(function(){try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);` +
      `if(k&&k.indexOf('pljsplayfrom_')===0&&k.indexOf(location.search)!==-1)return}}catch(e){}` +
      `var n=0,iv=setInterval(function(){if(!document.querySelector('#player video')){if(++n>60)clearInterval(iv);return}clearInterval(iv);` +
      `var last='',same=0,st=setInterval(function(){var v=document.querySelector('#player video');var c=v?(v.currentSrc||v.src||''):'';` +
      `if(c===last){if(++same>=2)clearInterval(st);return}last=c;same=0;try{pjsp.api('prev')}catch(e){}},350)},200)})();`
    : '';
  return `<div id="player" class="playerframe"></div>
    <script src="${asset('/playerjs.js')}"></script>
    <script>var pjsp=new Playerjs({${opts.join(',')}});${enableSub}${playlistInit}</script>`;
}

// the whole runtime playlist as a file, for VLC / an IPTV app / a backup
app.get('/tv/playlist.m3u', (req, res) => {
  if (!fs.existsSync(IPTV_FILE)) return res.status(404).send('Kanalų failas nerastas');
  res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="iptv.m3u"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(fs.readFileSync(IPTV_FILE, 'utf8'));
});

// Is this HLS channel FairPlay-encrypted right now? (Go3 keeps TV3/TV6 under
// SAMPLE-AES.) Checked server-side so devices without hls.js — iPad/Safari, TVs
// playing HLS natively — also get the licensed embed straight away instead of
// a black screen. Looks at the first variant's media playlist; cached briefly
// because the DRM can be switched on and off.
const drmCache = new Map();
async function hlsIsFairPlay(url) {
  const hit = drmCache.get(url);
  if (hit && hit.exp > Date.now()) return hit.v;
  let v = false;
  try {
    const get = async (u) => {
      const r = await fetch(u, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(5000) });
      return { url: r.url || u, body: r.ok ? await r.text() : '' };
    };
    let pl = await get(url);
    if (/#EXT-X-STREAM-INF/.test(pl.body)) {
      const variant = pl.body.split(/\r?\n/).find(l => l && !l.startsWith('#'));
      if (variant) pl = await get(new URL(variant.trim(), pl.url).href);
    }
    v = /KEYFORMAT="com\.apple\.streamingkeydelivery"|METHOD=SAMPLE-AES/i.test(pl.body);
  } catch { /* unknown: let the client-side detection decide */ }
  drmCache.set(url, { v, exp: Date.now() + 2 * 60 * 1000 });
  return v;
}

app.get('/tv/play', async (req, res) => {
  const { channels } = loadIptv();
  const i = parseInt(req.query.c, 10);
  const c = channels[i];
  if (!c) return res.redirect('/tv');

  // prev/next channel zapper — show the channel name next to the arrow
  const zap = (j, dir) => {
    const ch = channels[j];
    if (!ch) return '';
    const arrow = dir < 0 ? '‹' : '›';
    const name = `<span class="zap-name">${esc(ch.name)}</span>`;
    const label = dir < 0 ? `${arrow} ${name}` : `${name} ${arrow}`;
    return `<a class="btn alt zap" href="/tv/play?c=${j}" title="${esc(ch.name)}">${label}</a>`;
  };
  // Go3 also locks its embed off-platform ("Programa nepasiekiama dėl licencijų
  // apribojimų"), so for play.tv3.lt channels offer the channel on TV3's own
  // site, where it plays legally with their DRM player.
  const embedSrc = c.embed || iframeSrcOf(c.url) || '';
  const tv3 = embedSrc.match(/^https:\/\/play\.tv3\.lt\/embed-video\/([\w-]+,live-\d+)/);
  const onSite = tv3
    ? `<a class="btn alt" href="https://play.tv3.lt/lives/${esc(tv3[1])}" target="_blank" rel="noopener">Žiūrėti play.tv3.lt ↗</a>`
    : '';
  const buttons = zap(i - 1, -1) + onSite + zap(i + 1, 1);

  const yt = youtubeId(c.url);
  const ifr = yt ? null
    : iframeSrcOf(c.url) || (c.embed && await hlsIsFairPlay(c.url) ? c.embed : null);
  const inner = yt
    ? `<iframe class="playerframe" src="https://www.youtube-nocookie.com/embed/${esc(yt)}?autoplay=1&playsinline=1" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen></iframe>`
    : ifr
    ? `<iframe class="playerframe" src="${esc(ifr)}" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer"></iframe>`
    : hlsPlayerInner(c.url, tvProxyUrl(c.url), c.embed || '');

  res.send(playerShell(c.name, '/tv', inner, buttons, '', c.epg || ''));
});

// current + next programme for every channel that has a guide, as one compact
// JSON map keyed by slug — the /tv grid fetches this once and fills in tiles
app.get('/tv/epg-now', async (req, res) => {
  const { channels } = loadIptv();
  const slugs = [...new Set(channels.map(c => c.epg).filter(Boolean))];
  const out = {};
  await Promise.all(slugs.map(async (slug) => {
    try { out[slug] = epgNowNext(await getEpg(slug)); } catch { out[slug] = null; }
  }));
  res.setHeader('Cache-Control', 'public, max-age=120');
  res.json(out);
});

// EPG schedule for one channel (epgx.net id), as JSON for the player sidebar
app.get('/tv/epg', async (req, res) => {
  const id = (req.query.id || '').toString();
  if (!/^[a-z0-9-]+$/.test(id)) return res.status(400).json({ error: 'bad id' });
  try {
    const programs = await getEpg(id);
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.json({ id, programs: programs || [] });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* Subtitle proxy for the ad-free HLS player: <track> needs same-origin WebVTT,
   but OpenSubtitles serves gzipped SRT (often CP1257 for LT) with no CORS. We
   fetch by imdb id (+ season/episode for TV) using the same API as the LT-subs
   check, decode per its SubEncoding, and convert SRT->VTT. 404 when none exist
   so the track silently doesn't show. Cached a day. */
const SUB_OSL = { lt: 'lit', en: 'eng' };
function srtToVtt(srt) {
  const s = srt.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
    .replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2') // SRT comma -> VTT dot
    // lift cues off the very bottom (where the controls bar sits): line:85% on
    // each timing line that doesn't already carry cue settings
    .replace(/^(\d\d:\d\d:\d\d\.\d\d\d --> \d\d:\d\d:\d\d\.\d\d\d)([^\n]*)$/gm,
      (m, times, rest) => rest.trim() ? m : `${times} line:85%`);
  return 'WEBVTT\n\n' + s;
}
// The optional /:fname segment (e.g. /sub/s.vtt) is ignored — it only lets
// Playerjs recognise the response as a subtitle by its .vtt extension.
app.get(['/sub', '/sub/:fname'], async (req, res) => {
  const imdb = (req.query.imdb || '').toString().replace(/\D/g, '');
  const osl = SUB_OSL[(req.query.lang || '').toString()];
  const se = (req.query.s || '').toString().replace(/\D/g, '');
  const ep = (req.query.e || '').toString().replace(/\D/g, '');
  if (!imdb || !osl) return res.status(400).end();
  const ckey = `sub:${imdb}:${osl}:${se}:${ep}`;
  const hit = cache.get(ckey);
  const serve = (vtt) => {
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(vtt);
  };
  if (hit && hit.exp > Date.now()) return serve(hit.html);
  try {
    // OpenSubtitles requires the search tokens in alphabetical order, else it
    // 302-redirects to the sorted URL (which then breaks the JSON fetch).
    const parts = [`imdbid-${imdb}`, `sublanguageid-${osl}`];
    if (se && ep) parts.push(`season-${se}`, `episode-${ep}`);
    parts.sort();
    const r = await fetch(`https://rest.opensubtitles.org/search/${parts.join('/')}`, { headers: { 'User-Agent': UA } });
    const list = await r.json();
    if (!Array.isArray(list) || !list.length) return res.status(404).end();
    const pick = list.find(x => /srt/i.test(x.SubFormat)) || list[0];
    if (!pick.SubDownloadLink) return res.status(404).end();
    const raw = Buffer.from(await (await fetch(pick.SubDownloadLink, { headers: { 'User-Agent': UA } })).arrayBuffer());
    const buf = (raw[0] === 0x1f && raw[1] === 0x8b) ? zlib.gunzipSync(raw) : raw;
    const enc = (pick.SubEncoding || 'utf-8').toLowerCase().replace(/^cp(\d+)$/, 'windows-$1');
    let srt;
    try { srt = new TextDecoder(enc).decode(buf); } catch { srt = buf.toString('utf8'); }
    const vtt = srtToVtt(srt);
    cache.set(ckey, { html: vtt, exp: Date.now() + 24 * 3600 * 1000 });
    serve(vtt);
  } catch { res.status(502).end(); }
});

/* HLS-aware proxy: playlists get their URIs rewritten back through here,
   everything else (segments, keys, direct mp4/radio) is piped through.
   The optional /:fname segment (e.g. /tvproxy/master.m3u8) is ignored — it only
   lets Playerjs recognise an HLS master by its .m3u8 extension. */
app.get(['/tvproxy', '/tvproxy/:fname'], async (req, res) => {
  const u = (req.query.u || '').toString();
  const r = (req.query.r || '').toString();
  const s = (req.query.s || '').toString();
  if (!u || s !== tvSig(u, r)) return res.status(403).end();
  try {
    // By default no Referer: most CDNs serve fine without one, and a self-origin
    // Referer actively breaks some (e.g. dcdn.lt answers 204 to it). Some streams
    // are Referer-locked though (hd4u.sbs) — r carries the one to send.
    const headers = { 'User-Agent': UA, 'Accept': '*/*' };
    if (r) headers.Referer = r;
    if (req.headers.range) headers.Range = req.headers.range;
    const opts = { headers, redirect: 'follow' };
    if (insecureAgent) opts.dispatcher = insecureAgent;
    const up = await fetch(u, opts);
    if (!up.ok && up.status !== 206) return res.status(up.status === 404 ? 404 : 502).end();
    const finalUrl = up.url || u;
    const ct = (up.headers.get('content-type') || '').toLowerCase();
    const looksTexty = /mpegurl|json|text|octet-stream/.test(ct) || /\.(m3u8?|php)(\?|$)/i.test(new URL(finalUrl).pathname);

    if (looksTexty) {
      const body = await up.text();
      if (body.trimStart().startsWith('#EXTM3U')) {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        return res.send(rewriteM3U8(body, finalUrl, r));
      }
      // JSON wrapper (LRT get_live_url.php, tv3 playlist API, …) — pull the real
      // HLS url out. Handles \/ escaping and protocol-relative //host urls, and
      // prefers a plain HLS source over DRM/Verimatrix (VMX) variants.
      const urls = body.replace(/\\\//g, '/').match(/(?:https?:)?\/\/[^"'\s\\]+?\.m3u8[^"'\s\\]*/gi) || [];
      const pick = urls.find(u => /GO3_LIVE_HLS/.test(u)) || urls.find(u => !/VMX|nHLS/i.test(u)) || urls[0];
      if (pick) return res.redirect(tvProxyUrl(pick.startsWith('//') ? 'https:' + pick : pick, r));
      // not a playlist after all (e.g. small text/binary file) — pass through
      res.status(up.status);
      if (ct) res.setHeader('Content-Type', ct);
      return res.send(body);
    }

    res.status(up.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = up.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    // P2: segments / keys / media are immutable for this signed URL (the token is
    // in the URL, and live segment names are one-shot), so let the browser cache
    // them — seeking back / replay won't re-hit us. Only the playlists above stay
    // no-store, since those can change (live edge).
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    streamUpstream(up, res);
  } catch (e) {
    res.status(502).end();
  }
});

app.get('/t/:type(filmas|serialai|movie|tv|tff|tfs)/:id', async (req, res) => {
  const { type, id } = req.params;
  const provider = PROVIDER_BY_TYPE[type];
  try {
    const d = await provider.detail(type, id);
    rememberPoster(watchedKey(d.backUrl), d.poster);
    const src = SOURCE_BY_PROVIDER(provider.id);
    res.send(detailPage(d, src.name, { sourceId: src.id, pref: cookieVal(req, 'mpsrv_' + src.id) }));
  } catch (e) { errorPage(res, e, '/'); }
});

// Tagged logger for the ad-free playback path so each play is easy to find in
// the log (which source, proxied vs. embed, and any client-side fallback).
function logAdfree(msg) { console.log(`[adfree ${new Date().toISOString()}] ${msg}`); }

// Playback position for "Tęsti žiūrėti". player.js calls these with the play
// page's own query string, so the server works out which title/episode it is.
app.get('/progress/get', (req, res) => {
  const { key, pid } = playIdent(req.query);
  const r = key && progress[key];
  res.setHeader('Cache-Control', 'no-store');
  res.json(r && r.pid === pid && !r.done ? { pos: r.pos || 0, dur: r.dur || 0 } : { pos: 0, dur: 0 });
});

app.post('/progress', (req, res) => {
  const { key, pid } = playIdent(req.query);
  const r = key && progress[key];
  const pos = Math.floor(Number((req.body || {}).pos));
  const dur = Math.floor(Number((req.body || {}).dur));
  if (r && r.pid === pid && pos >= 0 && dur > 0 && pos <= dur + 5) {
    // within the last minute (or 5 %) counts as finished
    if (pos >= dur - Math.max(60, dur * 0.05)) {
      if (r.kind === 'serialai') { r.done = true; r.pos = 0; r.t = Date.now(); }
      else delete progress[key];
    } else {
      r.pos = pos; r.dur = dur; r.done = false; r.t = Date.now();
    }
    persistProgress();
  }
  res.status(204).end();
});

// Drop one title from "Tęsti žiūrėti" (the ✕ on its card). Only the resume
// record goes: the title stays marked as watched. tv.js calls this with fetch
// and removes the card in place; without JS it is a plain POST + redirect.
app.post('/progress/remove', (req, res) => {
  const key = ((req.body || {}).key || '').toString();
  if (Object.prototype.hasOwnProperty.call(progress, key)) {
    delete progress[key];
    persistProgress();
  }
  if ((req.headers.accept || '').includes('application/json')) return res.json({ ok: true });
  res.redirect('/');
});

app.post('/progress/clear', (req, res) => {
  progress = {};
  persistProgress();
  res.redirect('/');
});

app.get('/play', async (req, res) => {
  const source = (req.query.source || '').toString();
  const provider = SOURCES[source] && SOURCES[source].provider;
  const title = (req.query.t || 'Grotuvas').toString();
  const back = (req.query.back || '/').toString();
  if (!provider) return res.redirect('/');

  // Opening a real provider == watched. The 8filmai trailer doesn't count.
  const key = watchedKey(back);
  if (key && req.query.nume !== 'trailer') {
    const ep = (req.query.ep || '').toString();
    const rec = {
      title: title.split(' – ')[0],
      kind: /^\/t\/(serialai|tv|tfs)\//.test(key) ? 'serialai' : 'filmas',
      ep: ep || undefined,
    };
    markWatched(key, rec);
    noteProgress(req.query, req.originalUrl, rec);   // "Tęsti žiūrėti"
  }

  try {
    // --- WatchLuna ad-free: pull a clean HLS master from MoviesAPI/hd4u and
    // play it in our own hls.js player through /tvproxy (Referer-locked). ---
    if (source === 'watchluna' && req.query.adfree === '1') {
      const hls = await resolveMoviesApiHls(req.query.kind, req.query.id, req.query.season, req.query.episode);
      if (hls) {
        const proxied = tvProxyUrl(hls.m3u8, hls.referer);
        // the picked LT/EN subtitle (served as VTT by /sub) if one exists
        const sub = (req.query.sub === 'lt' || req.query.sub === 'en') ? req.query.sub : '';
        const imdb = (req.query.imdb || '').toString().replace(/\D/g, '');
        let subSp = null;
        const label = sub === 'lt' ? 'Lietuvių' : 'English';
        if (sub && imdb) {
          subSp = new URLSearchParams({ imdb, lang: sub });
          if (req.query.kind === 'tv') { subSp.set('s', req.query.season); subSp.set('e', req.query.episode); }
        }
        // "v2": the same HLS + subtitle, but in the vendored Playerjs UI. Playerjs
        // picks its HLS engine from the ".m3u8" in the proxied URL, and renders
        // the subtitle itself ([Label]/sub/s.vtt) — so it works even on smart TVs
        // that won't paint <track> cues over hls.js/MSE.
        if (req.query.player === 'pjs') {
          const file = proxied.replace('/tvproxy?', '/tvproxy/master.m3u8?');
          const subtitle = subSp ? `[${label}]/sub/s.vtt?${subSp.toString()}` : '';
          return res.send(playerShell(title, back, playerjsInner(file, { subtitle })));
        }
        // default: our own hls.js player, subtitle as a native <track> rendered
        // by initCaptions (with the smart-TV overlay fallback)
        const subTrack = subSp
          ? `<track kind="subtitles" srclang="${sub}" label="${esc(label)}" src="/sub?${esc(subSp.toString())}" default>`
          : '';
        return res.send(playerShell(title, back, hlsPlayerInner('', proxied, '', subTrack)));
      }
      // extraction failed — fall through to the normal embed player
    }

    // --- TOPfilmai: a direct (Referer-locked) MP4 played in our own <video>
    // via /stream, the site's own Playerjs fed the same proxied file(s), or a
    // YouTube trailer in a plain iframe. ---
    if (source === 'topfilmai') {
      const r = await provider.play(req.query);
      if (r && r.mp4) {
        const sq = new URLSearchParams({ u: r.mp4, r: r.referer, s: streamSig(r.mp4, r.referer) });
        // Direct-first: the viewer's own browser fetches the MP4 from the CDN,
        // /stream is only the fallback. The CDN hands non-browser clients (our
        // relay) a ~30 s "watch in the browser" decoy instead of the film, so a
        // too-short clip counts as a failure (minDuration) and shows the error
        // overlay rather than the decoy. Verified 2026-11: series episodes play
        // direct; tokenised movie files are refused off-site (and decoyed via
        // the relay), so movies currently end in the error overlay.
        // The CDN rejects a foreign Referer but accepts none. <video> ignores
        // the referrerpolicy attribute (media requests follow the document
        // policy), so the policy is set for the whole page.
        res.setHeader('Referrer-Policy', 'no-referrer');
        logAdfree(`topfilmai DIRECT (fallback: /stream proxy) — ${title}`);
        return res.send(playerShell(title, back, mp4PlayerInner(r.mp4, `/stream?${sq.toString()}`, 120), ''));
      }
      if (r && r.site && r.files && r.files.length) {
        // the source's own Playerjs UI — playlist + next/prev for a series,
        // single file for a movie (see playerjsInner). For a series, start at the
        // first episode (Playerjs would otherwise open the newest one).
        return res.send(playerShell(title, back, playerjsInner(
          streamFiles(r.files, r.referer),
          { poster: r.poster, playlistToFirst: r.files.length > 1 }), ''));
      }
      if (r && r.embed) {
        return res.send(playerShell(title, back, `
    <iframe class="playerframe" src="${esc(r.embed)}" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="origin"></iframe>`));
      }
      throw new Error('Nepavyko gauti grotuvo nuorodos');
    }

    const src = await provider.play(req.query);
    if (!src) throw new Error('Nepavyko gauti grotuvo nuorodos');

    const stape = isStreamtapeHost(new URL(src).host);
    const wantBypass = req.query.bypass === '1';

    // --- Streamtape bypass: extract the direct MP4 and play it ourselves ---
    if (stape && wantBypass) {
      const direct = await resolveStreamtapeMp4(src);
      if (direct) {
        // Both the get_video gate and the tapecontent CDN URL it 302-redirects to
        // are IP-locked to the resolver (us). Handing the CDN URL to the client (a
        // different IP) now 403s — Streamtape used to leave the redirect target
        // open to any IP, but no longer. So playback must go through /stream, which
        // fetches from our allowed IP and relays the bytes.
        const sq = new URLSearchParams({ u: direct.url, r: direct.referer, s: streamSig(direct.url, direct.referer) });
        const proxied = `/stream?${sq.toString()}`;
        logAdfree(`8filmai PROXY — ${title}`);
        // "v2" plays the same stream in the vendored Playerjs UI instead of a
        // bare <video> (handy for comparing players across sources)
        if (req.query.player === 'pjs') {
          return res.send(playerShell(title, back, playerjsInner(streamFiles([{ url: direct.url }], direct.referer)), ''));
        }
        return res.send(playerShell(title, back, mp4PlayerInner(proxied)));
      }
      // extraction failed — fall through to the normal iframe with a note
    }

    const bypassBtn = stape && !wantBypass
      ? `<a class="btn alt" href="/play?${esc(new URLSearchParams({ ...req.query, bypass: '1' }).toString())}">Be reklamų (bandyti)</a>`
      : '';
    const note = stape && wantBypass
      ? `<div class="player-note">Nepavyko apeiti reklamų — rodomas originalus grotuvas.</div>` : '';

    res.send(playerShell(title, back, `
    <iframe class="playerframe" src="${esc(src)}" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="origin"></iframe>`, bypassBtn, note));
  } catch (e) { errorPage(res, e, back); }
});

// Client beacons here when the ad-free player swaps from the direct CDN URL to
// the /stream proxy, or errors out — so fallbacks surface in the server log
// instead of only on the device. Best-effort; returns 204 and never blocks
// playback. (sendBeacon POSTs, the Image() fallback GETs — accept both.)
app.all('/clientlog', (req, res) => {
  const ev = (req.query.ev || '').toString().slice(0, 40);
  const t = (req.query.t || '').toString().slice(0, 120);
  const ua = (req.headers['user-agent'] || '').toString().slice(0, 140);
  logAdfree(`client: ${ev} — ${t} [${ua}]`);
  res.status(204).end();
});

function playerShell(title, back, inner, extraBtn = '', note = '', epg = '') {
  const box = `<div class="player-box">${inner}
  </div>`;
  const stage = epg
    ? `<div class="player-stage with-epg">
  <div class="player-main">${box}</div>
  <aside class="epg-panel">
    <div class="epg-title">Programa</div>
    <div id="epg-list" class="epg-list" data-epg="${esc(epg)}"><div class="epg-msg">Kraunama…</div></div>
  </aside>
</div>
<script src="${asset('/epg.js')}"></script>`
    : `<div class="player-stage">
  ${box}
</div>`;
  return `<!DOCTYPE html>
<html lang="lt">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<link rel="icon" href="${asset('/favicon.svg')}" type="image/svg+xml">
<link rel="alternate icon" href="${asset('/favicon.png')}" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="${asset('/apple-touch-icon.png')}">
<meta name="theme-color" content="#14151a">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${asset('/tv.css')}">
</head>
<body class="playerpage">
<div class="playerbar">
  <a class="btn" href="${esc(back)}" autofocus>‹ Grįžti</a>
  <span class="playertitle">${esc(title)}</span>
  ${extraBtn}
</div>
${note}
${stage}
<script src="${asset('/tv.js')}"></script>
<script src="${asset('/player.js')}"></script>
</body>
</html>`;
}

// Proxy the direct video bytes (DoodStream MP4 is Referer-locked, so the browser
// can't fetch it itself). Only serves URLs we signed; forwards Range for seeking.
// The optional /:fname segment (e.g. /stream/v.mp4) is ignored — it only lets a
// player that picks its engine by file extension see an ".mp4" URL.
app.options(['/stream', '/stream/:fname'], (req, res) => {
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' }).sendStatus(204);
});
app.get(['/stream', '/stream/:fname'], async (req, res) => {
  const u = (req.query.u || '').toString();
  const r = (req.query.r || '').toString();
  const s = (req.query.s || '').toString();
  if (!u || s !== streamSig(u, r)) return res.status(403).end();
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges' });
  try {
    const headers = { 'User-Agent': UA, 'Referer': r, 'Accept': '*/*' };
    const tfCdn = isTfCdn(u);
    if (tfCdn) Object.assign(headers, TF_MEDIA_HEADERS);
    // a browser's media request always carries a Range; mirror that for the CDN
    if (req.headers.range) headers.Range = req.headers.range;
    else if (tfCdn) headers.Range = 'bytes=0-';
    // P4: hit the resolved CDN URL directly (skips the per-request get_video 302).
    const target = await resolveCdn(u, r);
    // HEAD asks only for the headers. One byte is enough to learn them; without
    // this the whole film would be pulled from the CDN and thrown away.
    const head = req.method === 'HEAD';
    if (head) headers.Range = 'bytes=0-0';
    let up = await openUpstream(target, { headers });
    // a cached CDN URL can expire mid-session -> re-resolve through the gate once.
    if (up.status === 403 && target !== u) {
      cdnCache.delete(u);
      if (up.body) up.body.resume();
      up = await openUpstream(u, { headers });
    }
    const total = head && up.status === 206 && String(up.header('content-range') || '').match(/\/(\d+)$/)?.[1];
    if (head) {
      up.body?.on('error', () => {});
      up.body?.destroy();
      res.set({ 'Content-Type': up.header('content-type') || 'video/mp4', 'Cache-Control': 'no-store' });
      if (total) res.set({ 'Accept-Ranges': 'bytes', 'Content-Length': total });
      return res.status(total ? 200 : up.status).end();
    }
    res.status(up.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = up.header(h);
      if (v) res.setHeader(h, v);
    }
    // P2: the /stream URL embeds the expiring token, so its bytes are immutable
    // for this URL — let the browser cache ranges so seeking back doesn't re-hit
    // us (the CDN itself sends no Cache-Control).
    res.setHeader('Cache-Control', 'private, max-age=21600');
    pipeNode(up.body, res);
  } catch (e) {
    res.status(502).end();
  }
});

app.use((req, res) => res.status(404).send(layout('Nerasta', `
<div class="errorbox"><h1>Puslapis nerastas</h1><a class="btn" href="/">Į pradžią</a></div>`)));

import('cheerio').then((m) => {
  cheerio = m;
  app.listen(PORT, () => {
    console.log(`movie-proxy veikia: http://localhost:${PORT}`);
    refreshEpg(); // warm the program guide so the first /tv visit is quick
  });
}).catch((e) => {
  console.error('Nepavyko įkelti cheerio:', e);
  process.exit(1);
});
