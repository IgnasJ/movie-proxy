// Private Stremio add-on "Filmai lietuviškai": a catalog of Lithuanian-dubbed
// films plus their streams, keyed by standard IMDb ids so other add-ons
// (Torrentio) answer for the same titles. The router knows nothing about the
// source sites themselves; server.js passes them in as `sources`.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

const IMDB = /^tt\d{7,10}$/;
const SLUG = /^[\p{L}\p{N}\p{M}\p{Pd}_]+$/u;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const CATALOG = 'filmai-lt';
const LATE = Symbol('late');

const manifest = origin => ({
  id: 'lt.movieproxy.filmai',
  version: '1.0.0',
  name: 'Filmai lietuviškai',
  description: 'Lietuviškai įgarsinti filmai iš „8filmai“ ir „TOPfilmai“.',
  logo: origin + '/apple-touch-icon.png',
  types: ['movie'],
  resources: ['catalog', { name: 'stream', types: ['movie'], idPrefixes: ['tt'] }],
  catalogs: [{
    type: 'movie', id: CATALOG, name: 'Filmai lietuviškai',
    extra: [{ name: 'search' }, { name: 'skip' }],
  }],
});

/* --------------------------------- matching -------------------------------- */

// Case, punctuation and diacritics don't matter: "zvaigzdziu" typed on a TV
// remote has to find "Žvaigždžių".
function fold(text) {
  return String(text || '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function sameTitle(a, b) {
  const title = fold(a);
  return !!title && title === fold(b);
}

const yearOf = value => Number(String(value || '').match(/\d{4}/)?.[0]) || 0;

// The sources and IMDb often disagree by a year (festival premiere vs. wide
// release), so a neighbouring year counts when nothing has the exact one.
function closestYear(items, year, get = item => item.year) {
  const wanted = yearOf(year);
  if (!wanted) return [];
  const off = n => items.filter(item => yearOf(get(item)) && Math.abs(yearOf(get(item)) - wanted) === n);
  const exact = off(0);
  return exact.length ? exact : off(1);
}

// Lithuanian audio only. "Lietuvių subtitrai" means a foreign soundtrack.
function isLithuanian({ lang, title }) {
  return /^(lt|lietuviu|lietuviskai|lietuviska)( |$)/.test(fold(lang))
    && !/subtitr|titrai|titrais|\bsubs?\b/.test(fold(lang) + ' ' + fold(title));
}

/* --------------------------------- plumbing -------------------------------- */

// A slow or broken source must not hold back the other one. The abandoned
// promise keeps running (and fills the cache), its late rejection is swallowed.
async function within(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => {
      timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
    })]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

// The source sites block an IP address that opens too many connections, and
// that would take the whole website down with the add-on. So each source gets
// a narrow queue (playback lookups go ahead of catalog filling), and after
// `patience` failures in a row it is left alone for a minute, then for longer
// if it still fails. A request that hangs gives its slot back after 10 s.
function createQueue(limit, patience = Infinity) {
  const waiting = [];
  let active = 0, failures = 0, pausedUntil = 0;
  function next() {
    if (active >= limit || !waiting.length) return;
    const { run, resolve, reject } = waiting.shift();
    if (Date.now() < pausedUntil) {
      reject(new Error('Šaltinis laikinai nepasiekiamas'));
      return next();
    }
    active++;
    let timer;
    Promise.race([Promise.resolve().then(run), new Promise((_, fail) => {
      timer = setTimeout(() => fail(new Error('Šaltinis neatsako')), 10_000);
    })]).then(value => {
      failures = 0;
      resolve(value);
    }, error => {
      if (++failures >= patience) {
        pausedUntil = Date.now() + Math.min(10, 2 ** (failures - patience)) * MINUTE;
      }
      reject(error);
    }).finally(() => { clearTimeout(timer); active--; next(); });
  }
  return (run, urgent) => new Promise((resolve, reject) => {
    waiting[urgent ? 'unshift' : 'push']({ run, resolve, reject });
    next();
  });
}

// Film metadata on disk, so a restart doesn't re-read every page from the
// sources. Playback links expire and are never stored here.
function createStore(file, limit = 3000) {
  let entries = new Map();
  let timer = null;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version === 1) entries = new Map(saved.entries);
  } catch { /* no file yet, or no disk cache */ }
  function save() {
    timer = null;
    try {
      const now = Date.now();
      for (const [key, entry] of entries) if (entry.expires <= now) entries.delete(key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: [...entries] }));
      fs.renameSync(tmp, file);
    } catch (e) { console.error('stremio cache persist failed:', e.message); }
  }
  return {
    get(key) {
      const entry = entries.get(key);
      return entry && entry.expires > Date.now() ? entry.value : undefined;
    },
    set(key, value, ttl) {
      entries.delete(key);
      if (entries.size >= limit) entries.delete(entries.keys().next().value);
      entries.set(key, { value, expires: Date.now() + ttl });
      if (file && !timer) { timer = setTimeout(save, 2000); timer.unref(); }
    },
  };
}

async function cinemeta(resource) {
  const response = await fetch('https://v3-cinemeta.strem.io/' + resource + '.json', {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Cinemeta ' + response.status);
  return response.json();
}

/* ----------------------------------- index --------------------------------- */

function createIndex({ sources, metadata, store }) {
  const names = Object.keys(sources);
  const queues = Object.fromEntries(names.map(name => [name, createQueue(2, 4)]));
  const metaQueue = createQueue(6);
  const askMeta = (resource, urgent) => metaQueue(() => metadata(resource), urgent);
  const media = new Map();
  const pending = new Map();

  // share one request between simultaneous callers
  function once(key, run) {
    if (!pending.has(key)) pending.set(key, run().finally(() => pending.delete(key)));
    return pending.get(key);
  }

  async function list(source, query, page, urgent) {
    const cards = await queues[source](() => sources[source].list(query, page), urgent);
    return cards.filter(c => c.kind === 'filmas' && SLUG.test(c.slug)).map(c => ({ ...c, source }));
  }

  // The film behind a card or a play link; null unless it is a film with
  // Lithuanian audio.
  async function details(source, slug, card = {}, urgent = false) {
    const key = `movie:${source}:${slug}`;
    const hit = store.get(key);
    if (hit !== undefined) return hit;
    return once(key, async () => {
      const d = await queues[source](() => sources[source].detail(slug), urgent);
      if (!d?.title) throw new Error('Nepavyko perskaityti filmo puslapio');
      const movie = d.kind === 'movie' && isLithuanian(d) ? {
        source, slug, title: d.title, original: d.original || card.original || '',
        year: d.year || card.year || '', poster: d.poster || card.poster || '',
        description: String(d.description || '').slice(0, 600),
        imdbId: d.imdbId || card.imdbId, tmdbId: d.tmdbId || card.tmdbId,
        directors: d.directors, player: d.player,
      } : null;
      store.set(key, movie, (movie ? 72 : 24) * HOUR);
      return movie;
    });
  }

  function remember(movie, id) {
    store.set(`imdb:${movie.source}:${id}`, movie.slug, 72 * HOUR);
    return movie;
  }

  /* ---- catalog: source card -> IMDb id ---- */

  async function imdbIdOf(movie, cards) {
    if (IMDB.test(movie.imdbId)) return movie.imdbId;
    const key = `id:${movie.source}:${movie.slug}`;
    const hit = store.get(key);
    if (hit !== undefined) return hit;
    // the other source may name the id of the same film
    const twins = closestYear(cards.filter(c => c.source !== movie.source
      && IMDB.test(c.imdbId) && sameTitle(c.title, movie.title)), movie.year);
    let id = twins.length === 1 ? twins[0].imdbId : null;
    if (!id && movie.tmdbId && sources[movie.source].fromTmdb) {
      id = await sources[movie.source].fromTmdb(movie.tmdbId);
    }
    const name = movie.original || (sources[movie.source].originals ? movie.title : '');
    if (!id && name) {
      const { metas } = await askMeta('catalog/movie/top/search=' + encodeURIComponent(name));
      const same = closestYear((metas || []).filter(m => IMDB.test(m.id) && sameTitle(m.name, name)),
        movie.year, m => m.releaseInfo || m.year);
      if (same.length === 1) id = same[0].id;
    }
    id = IMDB.test(id) ? id : null;
    store.set(key, id, (id ? 72 : 12) * HOUR);
    return id;
  }

  async function collect(lists, deadline) {
    // alternate the sources, so a slow one can't push the other off the shelf
    const cards = [];
    for (let i = 0; i < Math.max(...lists.map(l => l.length)); i++) {
      for (const l of lists) if (l[i]) cards.push(l[i]);
    }
    const found = await Promise.all(cards.map(card => within((async () => {
      const movie = await details(card.source, card.slug, card);
      const id = movie && await imdbIdOf(movie, cards);
      if (!id) return null;
      remember(movie, id);
      return {
        id, type: 'movie', name: movie.title, releaseInfo: movie.year,
        poster: movie.poster, posterShape: 'poster', description: movie.description,
      };
    })(), deadline - Date.now(), LATE)));
    const byId = new Map();
    for (const meta of found) if (meta && meta !== LATE && !byId.has(meta.id)) byId.set(meta.id, meta);
    return { metas: [...byId.values()], complete: !found.includes(LATE) };
  }

  const pages = new Map();
  async function browse(page, deadline) {
    const hit = pages.get(page);
    if (hit && hit.expires > Date.now()) return hit.value;
    const lists = await Promise.all(names.map(name => within(list(name, '', page), 5000, LATE)));
    const { metas, complete } = await collect(lists.map(l => (l === LATE ? [] : l)), deadline);
    const value = { metas, more: lists.some(l => l === LATE || l.length) };
    if (complete && !lists.includes(LATE)) pages.set(page, { value, expires: Date.now() + 10 * MINUTE });
    return value;
  }

  // `skip` is the number of films the client already shows
  async function catalog(skip) {
    const deadline = Date.now() + 8000;
    const byId = new Map();
    for (let page = 1; page <= 50 && byId.size <= skip && Date.now() < deadline; page++) {
      const { metas, more } = await browse(page, deadline);
      for (const meta of metas) if (!byId.has(meta.id)) byId.set(meta.id, meta);
      if (!more) break;
    }
    return [...byId.values()].slice(skip);
  }

  async function search(query) {
    const deadline = Date.now() + 8000;
    const term = fold(query);
    const lists = await Promise.all(names.map(name => within(list(name, query, 1, true), 5000, [])));
    const relevant = lists.map(l => l.filter(c =>
      [c.title, c.original].some(title => fold(title).includes(term))).slice(0, 15));
    return (await collect(relevant, deadline)).metas;
  }

  /* ---- streams: IMDb id -> film on each source ---- */

  async function metaOf(id) {
    const key = 'meta:' + id;
    const hit = store.get(key);
    if (hit) return hit;
    return once(key, async () => {
      const { meta } = await askMeta('meta/movie/' + id, true);
      if (!meta || meta.id !== id || !meta.name) return null;
      const value = {
        id, name: meta.name, year: yearOf(meta.year || meta.releaseInfo),
        tmdbId: meta.moviedb_id ? String(meta.moviedb_id) : '',
        directors: [].concat(meta.director || []),
      };
      store.set(key, value, 24 * HOUR);
      return value;
    });
  }

  // true / false when the card carries an id to compare, else undefined
  function sameId(card, meta) {
    if (card.imdbId) return card.imdbId === meta.id;
    if (card.tmdbId && meta.tmdbId) return card.tmdbId === meta.tmdbId;
  }

  async function firstLithuanian(cards, accept = () => true) {
    for (const card of cards) {
      const movie = await details(card.source, card.slug, card, true);
      if (movie && accept(movie)) return movie;
    }
    return null;
  }

  async function byName(source, id) {
    const slug = store.get(`imdb:${source}:${id}`);
    const known = slug && await details(source, slug, {}, true);
    if (known) return known;
    const meta = await metaOf(id);
    if (!meta) return null;
    const cards = await list(source, meta.name, 1, true);
    const unknown = cards.filter(c => sameId(c, meta) === undefined);
    const movie = await firstLithuanian([
      ...cards.filter(c => sameId(c, meta)),
      ...closestYear(unknown.filter(c => sameTitle(c.original || c.title, meta.name)), meta.year),
    ]);
    if (movie || !sources[source].credits) return movie;
    // no id and only a Lithuanian title: the director has to confirm the film
    const directors = meta.directors.map(fold);
    return firstLithuanian(closestYear(unknown, meta.year).slice(0, 3),
      m => (m.directors || []).some(name => directors.includes(fold(name))));
  }

  // Search with the Lithuanian title the other source uses for this film.
  async function byTwin(source, id, twin) {
    const meta = await metaOf(id);
    const cards = await list(source, twin.title, 1, true);
    return firstLithuanian(closestYear(cards.filter(c => sameTitle(c.title, twin.title)
      && (!meta || sameId(c, meta) !== false)), meta?.year || twin.year));
  }

  // one promise per source, so they can be awaited independently
  function find(id) {
    // LATE: the source is slow or down, so don't spend time on a second search
    const direct = names.map(name => within(byName(name, id), 4500, LATE));
    return names.map(async (name, i) => {
      let movie = await direct[i];
      if (movie === LATE) return null;
      if (!movie) {
        const twin = (await Promise.all(direct)).find(m => m && m !== LATE);
        movie = twin ? await within(byTwin(name, id, twin), 4000, null) : null;
      }
      return movie && remember(movie, id);
    });
  }

  /* ---- playback links ---- */

  // Resolves to { path, bytes }, null when the film can't be played natively, or
  // false when the source has deleted the file.
  // A link is reused for up to an hour, and never past half of its lifetime.
  function mediaOf(movie) {
    const key = `${movie.source}:${movie.slug}`;
    const hit = media.get(key);
    if (hit && hit.expires > Date.now()) return Promise.resolve(hit.value);
    return once('media:' + key, async () => {
      const value = await queues[movie.source](() => sources[movie.source].media(movie), true);
      const ttl = !value ? MINUTE
        : value.expires ? Math.min(HOUR, (value.expires - Date.now()) / 2) : 10 * MINUTE;
      if (media.size >= 200) media.delete(media.keys().next().value);
      media.set(key, { value, expires: Date.now() + ttl });
      return value;
    });
  }

  return { catalog, search, find, details, mediaOf };
}

/* ---------------------------------- router --------------------------------- */

const sha = value => crypto.createHash('sha256').update(String(value)).digest();

function sizeLabel(bytes) {
  if (!bytes) return '';
  return bytes >= 1e9 ? ` · ${(bytes / 1e9).toFixed(1).replace('.', ',')} GB` : ` · ${Math.round(bytes / 1e6)} MB`;
}

// token:    secret path segment; without one every route answers 404
// originOf: (req) => public origin used in absolute links
module.exports = function stremio({ token, originOf, sources, metadata = cinemeta, cacheFile = '' }) {
  const router = express.Router();
  const index = createIndex({ sources, metadata, store: createStore(cacheFile) });
  const handle = run => (req, res) => run(req, res).catch(e => {
    console.error('stremio:', e.message);
    if (!res.headersSent) res.sendStatus(502);
  });

  router.use('/:token', (req, res, next) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Cache-Control': 'private, no-store',
    });
    if (!token || !crypto.timingSafeEqual(sha(req.params.token), sha(token))) return res.sendStatus(404);
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  router.get('/:token/manifest.json', (req, res) => res.json(manifest(originOf(req))));

  router.get(`/:token/catalog/movie/${CATALOG}/:extra?.json`, handle(async (req, res) => {
    // Express has already decoded :extra. Parse the raw segment exactly once,
    // so encoded ampersands and plus signs stay part of the title.
    const extra = new URLSearchParams(req.params.extra ? req.path.split('/').pop().slice(0, -5) : '');
    const query = (extra.get('search') || '').trim();
    const skip = Math.max(0, parseInt(extra.get('skip'), 10) || 0);
    if (!extra.has('search')) return res.json({ metas: await index.catalog(skip) });
    if (skip || !fold(query) || query.length > 100) return res.json({ metas: [] });
    res.json({ metas: await index.search(query) });
  }));

  router.get('/:token/stream/movie/:id.json', handle(async (req, res) => {
    const { id } = req.params;
    if (!IMDB.test(id)) return res.json({ streams: [] });
    const origin = originOf(req);
    const streams = await Promise.all(index.find(id).map(found => within((async () => {
      const movie = await found;
      if (!movie) return null;
      const { name, web } = sources[movie.source];
      const label = { name: '🇱🇹 ' + name };
      const title = movie.title + (movie.year ? ` (${movie.year})` : '');
      // Too slow to check now: still offer the film, its link is made on play.
      const file = await within(index.mediaOf(movie).catch(e => {
        console.error(`stremio: ${name}, „${movie.title}“: ${e.message}`);
        return null;
      }), 4500, LATE);
      if (file === false) return null;
      if (!file) return { ...label, description: title + '\nAtidaryti naršyklėje', externalUrl: web(movie, origin) };
      return {
        ...label,
        description: `${title}\nLietuviškai įgarsinta${sizeLabel(file.bytes)}`,
        // Stremio keeps this address for "Continue watching", while the video
        // links behind it expire within hours, hence the redirect below.
        url: `${origin}/stremio/${token}/play/${movie.source}/${encodeURIComponent(movie.slug)}.mp4`,
        ...(file.bytes ? { behaviorHints: { videoSize: file.bytes } } : {}),
      };
    })(), 12000, null)));
    res.json({ streams: streams.filter(Boolean) });
  }));

  // Redirects to a fresh signed /stream link.
  router.get('/:token/play/:source/:slug.mp4', handle(async (req, res) => {
    const { source, slug } = req.params;
    if (!Object.hasOwn(sources, source) || !SLUG.test(slug)) return res.sendStatus(404);
    const movie = await index.details(source, slug, {}, true);
    const file = movie && await index.mediaOf(movie).catch(() => index.mediaOf(movie));   // one retry
    if (!file) return res.sendStatus(404);
    res.redirect(302, originOf(req) + file.path);
  }));

  router.use((req, res) => res.sendStatus(404));
  return router;
};
