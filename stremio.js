// Private Stremio add-on "Filmai lietuviškai": catalogs of Lithuanian-dubbed
// films and series plus their streams, keyed by standard IMDb ids so other
// add-ons (Torrentio) answer for the same titles. The router knows nothing about
// the source sites themselves; server.js passes them in as `sources`.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

const IMDB = /^tt\d{7,10}$/;
const SLUG = /^[\p{L}\p{N}\p{M}\p{Pd}_]+$/u;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const LATE = Symbol('late');
const KIND = { movie: 'filmas', series: 'serialai' };

// Titles that can't be tied to an IMDb id are listed under an id of our own:
// "filmailt:<source>:<slug>", with ":<episode>" added for an episode.
const OWN = 'filmailt:';
const ownId = page => OWN + page.source + ':' + page.slug;
function parseOwn(id) {
  const [source, slug, episode] = id.startsWith(OWN) ? id.slice(OWN.length).split(':') : [];
  return { source, slug, episode: Number(episode) || 0 };
}

// One shelf per source and type, in the order the source publishes, and the
// shared ones that cover every source.
const shelvesOf = sources => [
  { type: 'movie', id: 'filmai-lt', name: 'Filmai lietuviškai' },
  { type: 'series', id: 'serialai-lt', name: 'Serialai lietuviškai' },
  ...Object.keys(KIND).flatMap(type => Object.entries(sources).map(([source, { name }]) =>
    ({ type, id: 'nauji-' + source, name, source }))),
].map(shelf => ({ ...shelf, key: shelf.type + ':' + shelf.id }));

// Stremio's home screen leaves out a catalog with a required choice, while
// Discover makes the first choice by itself. So a hidden shelf stays there.
const CHOICE = { name: 'genre', isRequired: true, options: ['Visi'] };
const APART = '-visi';

// `off` lists the sources that aren't used at all, `hidden` the keys of shelves
// that are kept off the home screen. Searching goes only through the shared
// shelves, or every result would come up twice; a hidden one needs a catalog
// apart for it, because the required choice would rule searching out.
const catalogsOf = (sources, { off, hidden }) => shelvesOf(sources)
  .filter(shelf => !off.includes(shelf.source))
  .flatMap(({ type, id, name, source, key }) => {
    const [search, skip] = [{ name: 'search' }, { name: 'skip' }];
    if (!hidden.includes(key)) return [{ type, id, name, extra: source ? [skip] : [search, skip] }];
    if (source) return [{ type, id, name, extra: [CHOICE, skip] }];
    return [{ type, id, name, extra: [{ ...search, isRequired: true }] }, { type, id: id + APART, name, extra: [CHOICE, skip] }];
  });

const manifest = (origin, sources, settings) => ({
  id: 'lt.movieproxy.filmai',
  version: '1.3.0',
  name: 'Filmai lietuviškai',
  description: 'Lietuviškai įgarsinti filmai ir serialai iš „8filmai“ ir „TOPfilmai“.',
  logo: origin + '/apple-touch-icon.png',
  types: Object.keys(KIND),
  resources: [
    'catalog',
    { name: 'meta', types: Object.keys(KIND), idPrefixes: [OWN] },
    { name: 'stream', types: Object.keys(KIND), idPrefixes: ['tt', OWN] },
  ],
  catalogs: catalogsOf(sources, settings),
  behaviorHints: { configurable: true },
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

// The sources keep every season on a page of its own: "Diplomatė 3 sezonas".
function splitSeason(name) {
  const m = String(name || '').match(/^(.*?)[\s,:(–-]*(?<!\d)(\d{1,2})(?:\s*[-–]\s*\d{1,2})?\s*sezon/iu);
  return m?.[1] ? { title: m[1].trim(), season: Number(m[2]) } : { title: String(name || '').trim(), season: 1 };
}

// "The Diplomat 3 Season", "Prison Break Season 1" -> the name of the show
function showName(name) {
  const text = String(name || '');
  const season = [/[\s,:(-]*\bseason\s*\d+\)?/i, /[\s,:(-]*\b\d+\s*(st|nd|rd|th)?\s*season\b\)?/i, /[\s,:(-]+S\d{1,2}\)?$/i]
    .find(pattern => pattern.test(text));
  return (season ? text.replace(season, '') : text).trim();
}

// Source labels: "8 Serija LT", "Serija 1", "15-16 serija".
function episodeNumbers(label) {
  const m = String(label || '').match(/(\d+)(?:\s*[-–]\s*(\d+))?\s*serij/i)
    || String(label || '').match(/(?:serij\w*|ep?\.?)\s*(\d+)(?:\s*[-–]\s*(\d+))?/i);
  return m && { from: Number(m[1]), to: Math.max(Number(m[1]), Number(m[2]) || 0) };
}

// Episode `k` of the `n` that IMDb counts, as found in the source's `list`. Long
// soaps are cut into shorter episodes for Lithuanian television, so when there
// are at least twice as many, each one covers its share of them. A smaller
// surplus hangs on the last episode, where it can still be reached.
function pickEpisodes(list, k, n) {
  const m = Math.max(0, ...list.map(e => e.to));
  const cut = n && m >= 2 * n;
  const from = cut ? Math.floor((k - 1) * m / n) + 1 : k;
  const to = cut ? Math.floor(k * m / n) : k === n ? Math.max(k, m) : k;
  return list.filter(e => e.to >= from && e.from <= to);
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The source sites block an IP address that opens too many connections, and
// that would take the whole website down with the add-on. So each source gets
// a narrow queue (playback lookups go ahead of catalog filling), and after
// `patience` failures in a row it is left alone for a minute, then for longer
// if it still fails. A request that hangs gives its slot back after 10 s.
//
// TOPfilmai also answers 429 to more than about 30 requests at once and 5 a
// second after that. Catalogs therefore start `burst` requests freely and then
// `pace` a second, which leaves room for playback and the website. A 429 is not
// a failure: the request waits a little and is sent again.
function createQueue(limit, { patience = Infinity, burst = Infinity, pace = 1 } = {}) {
  const waiting = [];
  let active = 0, failures = 0, pausedUntil = 0;
  let free = burst, counted = Date.now(), wake = null;
  async function send(run, retries) {
    try {
      return await run();
    } catch (e) {
      if (e.status !== 429 || !retries) throw e;
      free = 0;
      await sleep(1000);
      return send(run, retries - 1);
    }
  }
  function next() {
    if (active >= limit || !waiting.length) return;
    const now = Date.now();
    free = Math.min(burst, free + (now - counted) / 1000 * pace);
    counted = now;
    if (now >= pausedUntil && !waiting[0].urgent && free < 1) {
      wake ||= setTimeout(() => { wake = null; next(); }, Math.ceil((1 - free) / pace * 1000));
      return;
    }
    const { run, resolve, reject } = waiting.shift();
    if (now < pausedUntil) {
      reject(new Error('Šaltinis laikinai nepasiekiamas'));
      return next();
    }
    active++;
    free = Math.max(0, free - 1);
    let timer;
    Promise.race([send(run, 4), new Promise((_, fail) => {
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
    next();
  }
  return (run, urgent) => new Promise((resolve, reject) => {
    waiting[urgent ? 'unshift' : 'push']({ run, urgent, resolve, reject });
    next();
  });
}

// Film metadata on disk, so a restart doesn't re-read every page from the
// sources. Playback links expire and are never stored here.
function createStore(file, limit = 9000) {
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
  if (response.status === 404) return {};
  if (!response.ok) throw new Error('Cinemeta ' + response.status);
  return response.json();
}

/* ----------------------------------- index --------------------------------- */

function createIndex({ sources, metadata, tmdb, store, active }) {
  const queues = Object.fromEntries(Object.keys(sources).map(name => [name, createQueue(2, { patience: 4, burst: 20, pace: 4 })]));
  const metaQueue = createQueue(6);
  const askMeta = (resource, urgent) => metaQueue(() => metadata(resource), urgent);
  const media = new Map();
  const episodeLists = new Map();
  const pending = new Map();

  // share one request between simultaneous callers
  function once(key, run) {
    if (!pending.has(key)) pending.set(key, run().finally(() => pending.delete(key)));
    return pending.get(key);
  }

  async function list(source, query, page, urgent, type = 'movie') {
    const cards = await queues[source](() => sources[source].list(query, page, type), urgent);
    return cards.filter(c => c.kind === KIND[type] && SLUG.test(c.slug))
      .map(c => ({ ...c, source, type, ...(type === 'series' ? splitSeason(c.title) : {}) }));
  }

  // The film or season behind a card or a play link; null unless it has
  // Lithuanian audio.
  async function details(source, slug, card = {}, urgent = false, type = 'movie') {
    const key = `${type}:${source}:${slug}`;
    const hit = store.get(key);
    // version 1.0 stored films without their type, and Stremio silently leaves
    // out anything that has none
    if (hit !== undefined) return hit && { ...hit, type };
    return once(key, async () => {
      const d = await queues[source](() => sources[source].detail(slug, type), urgent);
      if (!d?.title) throw new Error('Nepavyko perskaityti filmo puslapio');
      const page = d.kind === type && isLithuanian(d) ? {
        source, slug, type, title: d.title, original: d.original || card.original || '',
        year: d.year || card.year || '', poster: d.poster || card.poster || '',
        description: String(d.description || '').slice(0, 600),
        imdbId: d.imdbId || card.imdbId, tmdbId: d.tmdbId || card.tmdbId,
        directors: d.directors, player: d.player, assumed: d.assumed,
      } : null;
      if (page && type === 'series') Object.assign(page, splitSeason(d.title), { original: showName(page.original) });
      // 3 to 6 days, so that a shelf read in one go doesn't expire in one go
      store.set(key, page, (page ? 72 * (1 + Math.random()) : 24) * HOUR);
      return page;
    });
  }

  function remember(page, id) {
    if (page.type === 'series') rememberSeason(page, id);
    else store.set(`imdb:${page.source}:${id}`, page.slug, 72 * HOUR);
    return page;
  }

  // The season pages of a show: { title, pages: { 1: slug, 2: slug } }
  const seasonsOf = (source, id) => store.get(`show:${source}:${id}`);
  function rememberSeason({ source, slug, title, season }, id) {
    const known = seasonsOf(source, id);
    if (known?.pages[season] === slug) return;
    store.set(`show:${source}:${id}`, { title, pages: { ...known?.pages, [season]: slug } }, 72 * HOUR);
  }

  // The episodes of a season page, with their players. Those may be links that
  // expire within hours, so the list stays in memory and only for a short time.
  async function episodesOf({ source, slug }) {
    const key = `${source}:${slug}`;
    const hit = episodeLists.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    return once('episodes:' + key, async () => {
      const value = (await queues[source](() => sources[source].episodes(slug), true))
        .map(e => ({ ...e, ...episodeNumbers(e.label) })).filter(e => e.from)
        .sort((a, b) => a.from - b.from);
      if (episodeLists.size >= 100) episodeLists.delete(episodeLists.keys().next().value);
      episodeLists.set(key, { value, expires: Date.now() + 20 * MINUTE });
      return value;
    });
  }

  /* ---- catalog: source card -> IMDb id ---- */

  async function imdbIdOf(movie, cards) {
    if (IMDB.test(movie.imdbId)) return movie.imdbId;
    const key = `id:${movie.source}:${movie.slug}`;
    const hit = store.get(key);
    if (hit !== undefined) return hit;
    let id = await (movie.type === 'series' ? showId(movie) : filmId(movie, cards));
    id = IMDB.test(id) ? id : null;
    store.set(key, id, (id ? 72 : 12) * HOUR);
    return id;
  }

  async function filmId(movie, cards) {
    // the other source may name the id of the same film
    const twins = closestYear(cards.filter(c => c.source !== movie.source
      && IMDB.test(c.imdbId) && sameTitle(c.title, movie.title)), movie.year);
    if (twins.length === 1) return twins[0].imdbId;
    const id = movie.tmdbId && tmdb && await tmdb.imdbId('movie', movie.tmdbId);
    const name = movie.original || (sources[movie.source].originals ? movie.title : '');
    if (id || !name) return id;
    const { metas } = await askMeta('catalog/movie/top/search=' + encodeURIComponent(name));
    const same = closestYear((metas || []).filter(m => IMDB.test(m.id) && sameTitle(m.name, name)),
      movie.year, m => m.releaseInfo || m.year);
    return same.length === 1 ? same[0].id : null;
  }

  // Stremio takes the list of episodes from Cinemeta, so an id is of use only if
  // Cinemeta knows this season of the show.
  async function showId(page) {
    const known = async (id, sure) => {
      const show = IMDB.test(id) ? await metaOf('series', id) : null;
      return !!show?.seasons[page.season] && (sure || sameId(page, show)
        || (sameId(page, show) === undefined && (!yearOf(page.year) || fits(page.year, show, page.season))));
    };
    const exact = page.tmdbId && tmdb && await tmdb.imdbId('series', page.tmdbId).catch(() => null);
    if (exact) return await known(exact, true) ? exact : null;
    for (const name of new Set([page.original, page.title].filter(Boolean))) {
      const { metas } = name === page.original
        ? await askMeta('catalog/series/top/search=' + encodeURIComponent(name)) : {};
      // Cinemeta finds a show by its foreign name too, but answers with the English
      // one, so the first results are also worth comparing by TMDB id
      let ids = (metas || []).filter((m, i) => sameTitle(m.name, name) || (page.tmdbId && i < 3)).map(m => m.id);
      if (!ids.length && tmdb) ids = await tmdb.search(name).catch(() => []);
      const checked = await Promise.all(ids.slice(0, 5).map(id => known(id, false)));
      const same = ids.filter((id, i) => checked[i]);
      if (same.length === 1) return same[0];
    }
    return null;
  }

  async function collect(lists, deadline, seasons = false) {
    // alternate the sources, so a slow one can't push the other off the shelf
    const cards = [];
    for (let i = 0; i < Math.max(...lists.map(l => l.length)); i++) {
      for (const l of lists) if (l[i]) cards.push(l[i]);
    }
    let failed = false;
    const found = await Promise.all(cards.map(card => within((async () => {
      const page = await details(card.source, card.slug, card, false, card.type);
      if (!page) return null;
      const id = await imdbIdOf(page, cards);
      if (id) remember(page, id);
      return { id, page };
    })().catch(() => { failed = true; return null; }), deadline - Date.now(), LATE)));
    // Stremio asks for more by the number of titles it has. What comes after a
    // title that is still being read waits with it, or the count would skip it.
    const late = new Set();
    const ready = found.filter((f, i) => {
      if (f === LATE) late.add(cards[i].source);
      return f && !late.has(cards[i].source);
    });
    // a season page without an original name belongs with its named neighbours
    for (const entry of ready) {
      const { page } = entry;
      const kin = !entry.id && page.type === 'series' && ready.find(o => o.id && sameTitle(o.page.title, page.title));
      const show = kin ? await metaOf('series', kin.id).catch(() => null) : null;
      if (show?.seasons[page.season] && sameId(page, show) !== false && fits(page.year, show, page.season)) {
        entry.id = kin.id;
        remember(page, kin.id);
      }
    }
    const byId = new Map();
    for (const { id, page } of ready) {
      const { type, title, season, year } = page;
      const twin = other => other.page !== page && sameTitle(other.page.title, title)
        && other.page.season === season && Math.abs(yearOf(other.page.year) - yearOf(year)) <= 1;
      // without an IMDb id the title decides whether it is listed already
      if (byId.has(id) || (!id && (ready.some(o => o.id && twin(o)) || [...byId.values()].some(twin)))) continue;
      const own = ownId(page);
      byId.set(id || own, { page, meta: {
        id: id || own, type, name: season && (seasons || !id) ? `${title} (${season} sezonas)` : title,
        releaseInfo: season > 1 ? undefined : year,
        poster: page.poster, posterShape: 'poster', description: page.description,
      } });
    }
    return { metas: [...byId.values()].map(entry => entry.meta), late: late.size > 0, failed };
  }

  // Sources that didn't answer lately, so that a shared shelf doesn't wait for
  // them again on every page: name -> until when
  const silent = new Map();
  async function firstCards(source, page, type, shared) {
    if (shared && silent.get(source) > Date.now()) return LATE;
    const cards = await within(list(source, '', page, false, type), 5000, LATE);
    if (cards === LATE) silent.set(source, Date.now() + MINUTE);
    return cards;
  }

  const pages = new Map();
  async function browse(type, from, page, deadline) {
    const key = `${type}:${from}:${page}`;
    const hit = pages.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const lists = await Promise.all(from.map(name => firstCards(name, page, type, from.length > 1)));
    const { metas, late, failed } = await collect(lists.map(l => (l === LATE ? [] : l)), deadline, true);
    const value = { metas, late, more: lists.some(l => l !== LATE && l.length) };
    if (!late && !failed && !lists.includes(LATE)) {
      const now = Date.now();
      for (const [k, { expires }] of pages) if (expires <= now) pages.delete(k);
      // new uploads show up on the first page
      pages.set(key, { value, expires: now + (page === 1 ? 10 : 60) * MINUTE });
    }
    return value;
  }

  // `skip` is the number of titles the client already shows
  async function catalog(type, from, skip) {
    const deadline = Date.now() + 8000;
    const byId = new Map();
    for (let page = 1; byId.size <= skip && Date.now() < deadline; page++) {
      const { metas, late, more } = await browse(type, from, page, deadline);
      for (const meta of metas) if (!byId.has(meta.id)) byId.set(meta.id, meta);
      if (late || !more) break;
      // someone paging through the shelf will want the next page in a moment
      if (skip && byId.size > skip) browse(type, from, page + 1, Date.now() + 20_000).catch(() => {});
    }
    return [...byId.values()].slice(skip);
  }

  async function search(type, query) {
    const deadline = Date.now() + 8000;
    const term = fold(type === 'series' ? splitSeason(query).title : query);
    const lists = await Promise.all(active().map(name => within(list(name, query, 1, true, type), 5000, [])));
    const relevant = lists.map(l => l.filter(c =>
      [c.title, c.original].some(title => fold(title).includes(term))).slice(0, 15));
    return (await collect(relevant, deadline)).metas;
  }

  /* ---- streams: IMDb id -> film on each source ---- */

  async function metaOf(type, id) {
    const key = (type === 'movie' ? 'meta:' : 'meta:series:') + id;
    const hit = store.get(key);
    if (hit) return hit;
    return once(key, async () => {
      const { meta } = await askMeta(`meta/${type}/${id}`, true);
      if (!meta || meta.id !== id || !meta.name) return null;
      const value = {
        id, name: meta.name, year: yearOf(meta.year || meta.releaseInfo),
        tmdbId: meta.moviedb_id ? String(meta.moviedb_id) : '',
        directors: [].concat(meta.director || []),
      };
      if (type === 'series') {
        value.seasons = {};
        for (const { season, released } of meta.videos || []) {
          if (!(season > 0)) continue;   // 0 holds the specials
          const s = value.seasons[season] ||= { count: 0, year: 0 };
          s.count++;
          s.year ||= yearOf(released);
        }
        // the sources go by the original and the Lithuanian name
        const more = value.tmdbId && tmdb ? await within(tmdb.titles(value.tmdbId), 3000, []) : [];
        value.names = [...new Map([meta.name, ...more].map(n => [fold(n), n])).values()].filter(fold);
      }
      store.set(key, value, 24 * HOUR);
      return value;
    });
  }

  // A season page carries the year of that season or of the show's premiere.
  const fits = (year, show, season) => [show.year, show.seasons[season]?.year]
    .some(y => y && yearOf(year) && Math.abs(yearOf(year) - y) <= 1);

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
    const meta = await metaOf('movie', id);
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
    const meta = await metaOf('movie', id);
    const cards = await list(source, twin.title, 1, true);
    return firstLithuanian(closestYear(cards.filter(c => sameTitle(c.title, twin.title)
      && (!meta || sameId(c, meta) !== false)), meta?.year || twin.year));
  }

  // Asks every source on its own, then once more with the help of the other
  // source's answer. One promise per source, so they can be awaited independently.
  function ask(direct, viaTwin, ms) {
    const names = active();
    // LATE: the source is slow or down, so don't spend time on a second search
    const found = names.map(name => within(direct(name).catch(e => {
      console.error(`stremio: ${sources[name].name}: ${e.message}`);
      throw e;
    }), ms, LATE));
    return names.map(async (name, i) => {
      const hit = await found[i];
      if (hit) return hit === LATE ? null : hit;
      const twin = (await Promise.all(found)).find(other => other && other !== LATE);
      return twin ? within(viaTwin(name, twin), 4000, null) : null;
    });
  }

  const film = async page => page && { page, items: [page] };
  const find = id => ask(name => byName(name, id), (name, twin) => byTwin(name, id, twin), 4500)
    .map(async found => { const page = await found; return page && film(remember(page, id)); });

  /* ---- streams: IMDb id, season and episode -> episode on each source ---- */

  // The Lithuanian title is what the season pages of a show have in common. Finds
  // it among search results, by TMDB id or else by name and year, and remembers
  // the pages under it.
  function claim(source, cards, show, showNames, title) {
    const open = cards.filter(c => sameId(c, show) === undefined
      && (!yearOf(c.year) || fits(c.year, show, c.season)));
    const named = card => [showName(card.original), card.title].some(t => showNames.some(n => sameTitle(t, n)));
    const titles = new Set([title, seasonsOf(source, show.id)?.title,
      ...cards.filter(c => sameId(c, show) || (open.includes(c) && named(c))).map(c => c.title),
    ].filter(Boolean).map(fold));
    for (const card of cards) {
      if (sameId(card, show) || (open.includes(card) && titles.has(fold(card.title)))) rememberSeason(card, show.id);
    }
    return open;
  }

  async function seasonPages(source, show, season, showNames) {
    const known = () => seasonsOf(source, show.id);
    const missing = `none:${source}:${show.id}:${season}:${showNames.map(fold)}`;
    if (known()?.pages[season] || store.get(missing)) return known();
    const others = new Map();
    const search = async query => {
      const cards = await list(source, query, 1, true, 'series');
      for (const card of claim(source, cards, show, showNames)) others.set(fold(card.title), card);
      return cards.length;
    };
    if (!known()) await search(showNames[0]);
    if (!known()) await Promise.all(showNames.slice(1).map(search));
    if (!known()) {
      // the original name may stand only on the page itself
      for (const card of [...others.values()].slice(0, 4)) {
        const page = await details(source, card.slug, card, true, 'series');
        if (!page || !showNames.some(name => sameTitle(page.original, name))) continue;
        claim(source, [card], show, showNames, card.title);
        break;
      }
    }
    if (known() && !known().pages[season]) {
      const { title } = known();
      // a long show may not fit on one page of results
      if (await search(title) >= 10 && !known().pages[season]) await search(`${title} ${season} sezonas`);
    }
    if (!known()?.pages[season]) {
      console.log(`stremio: ${sources[source].name} nerasta: „${show.name}“, ${season} sezonas`);
      store.set(missing, true, HOUR);
    }
    return known();
  }

  async function onSource(source, show, season, episode, showNames) {
    const count = n => show.seasons[n]?.count || 0;
    let { pages: found = {} } = await seasonPages(source, show, season, showNames) || {};
    let slug = found[season], number = episode, total = count(season);
    // Some shows are one long "season 1" on the source: 335 episodes in a row.
    if (found[1] && Object.keys(found).length === 1 && Object.keys(show.seasons).length > 1) {
      const first = await episodesOf({ source, slug: found[1] });
      if (count(1) && Math.max(0, ...first.map(e => e.to)) >= 2 * count(1)) {
        found = (await seasonPages(source, show, season > 1 ? season : 2, showNames)).pages;
        if (Object.keys(found).length === 1) {
          slug = found[1];
          for (const n of Object.keys(show.seasons)) {
            if (Number(n) < season) number += count(n);
            if (Number(n) !== season) total += count(n);
          }
        }
      }
    }
    const page = slug && await details(source, slug, {}, true, 'series');
    if (!page || (!sameId(page, show) && yearOf(page.year) && !fits(page.year, show, page.season))) return null;
    return { page, items: pickEpisodes(await episodesOf(page), number, total).map(e => ({ ...page, ...e })) };
  }

  async function findEpisode(id, season, episode) {
    const show = await metaOf('series', id);
    if (!show) return [];
    return ask(name => onSource(name, show, season, episode, show.names),
      (name, twin) => onSource(name, show, season, episode, [twin.page.title]), 7000);
  }

  // The same for a title listed under an id of our own.
  async function findOwn(type, { source, slug, episode }) {
    const page = await details(source, slug, {}, true, type);
    if (!page || type === 'movie') return film(page);
    return { page, items: (await episodesOf(page)).filter(e => e.from === episode).map(e => ({ ...page, ...e })) };
  }

  /* ---- playback links ---- */

  // `movie` is a film or an episode (with `from`, its number).
  // Resolves to { path, bytes }, null when it can't be played natively, or
  // false when the source has deleted the file.
  // A link is reused for up to an hour, and never past half of its lifetime.
  function mediaOf(movie) {
    const key = `${movie.source}:${movie.slug}:${movie.from || ''}`;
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

  return { catalog, search, find, findEpisode, findOwn, details, episodesOf, mediaOf };
}

/* ---------------------------------- router --------------------------------- */

const sha = value => crypto.createHash('sha256').update(String(value)).digest();

function sizeLabel(bytes) {
  if (!bytes) return '';
  return bytes >= 1e9 ? ` · ${(bytes / 1e9).toFixed(1).replace('.', ',')} GB` : ` · ${Math.round(bytes / 1e6)} MB`;
}

// token:    secret path segment; without one every route answers 404
// originOf: (req) => public origin used in absolute links
// tmdb:     optional { imdbId(type, id), titles(id), search(name) }; without it fewer
//           shows with a foreign original name are recognised
// settings: () => { off, hidden }, see catalogsOf
module.exports = function stremio({
  token, originOf, sources, metadata = cinemeta, tmdb = null, cacheFile = '',
  settings = () => ({ off: [], hidden: [] }),
}) {
  const router = express.Router();
  router.shelves = shelvesOf(sources);
  const active = () => Object.keys(sources).filter(name => !settings().off.includes(name));
  const index = createIndex({ sources, metadata, tmdb, store: createStore(cacheFile), active });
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

  router.get('/:token/manifest.json', (req, res) => res.json(manifest(originOf(req), sources, settings())));

  // "Configure" on the add-on's page in Stremio
  router.get('/:token/configure', (req, res) => res.redirect(302, originOf(req) + '/stremio-setup#rodyti'));

  router.get('/:token/catalog/:type/:id/:extra?.json', handle(async (req, res) => {
    const { type, id } = req.params;
    const shelf = router.shelves.find(s => s.type === type && (s.id === id || (!s.source && s.id + APART === id)));
    if (!shelf) return res.sendStatus(404);
    // Express has already decoded :extra. Parse the raw segment exactly once,
    // so encoded ampersands and plus signs stay part of the title.
    const extra = new URLSearchParams(req.params.extra ? req.path.split('/').pop().slice(0, -5) : '');
    const query = (extra.get('search') || '').trim();
    const skip = Math.max(0, parseInt(extra.get('skip'), 10) || 0);
    if (!extra.has('search')) {
      const from = active().filter(name => !shelf.source || name === shelf.source);
      // the home screen still asks for a hidden shelf until the add-on is upgraded
      const hidden = settings().hidden.includes(shelf.key) && !extra.has('genre');
      return res.json({ metas: hidden || !from.length ? [] : await index.catalog(type, from, skip) });
    }
    if (skip || !fold(query) || query.length > 100) return res.json({ metas: [] });
    res.json({ metas: await index.search(type, query) });
  }));

  // An id of our own that names an existing source and a well-formed page
  function ownOf(req) {
    const own = parseOwn(req.params.id);
    return Object.hasOwn(KIND, req.params.type) && Object.hasOwn(sources, own.source || '')
      && SLUG.test(own.slug) ? own : null;
  }

  router.get('/:token/meta/:type/:id.json', handle(async (req, res) => {
    const own = ownOf(req);
    const page = own && await index.details(own.source, own.slug, {}, true, req.params.type);
    if (!page) return res.sendStatus(404);
    const id = ownId(page);
    const { type, title, season, year, poster, description } = page;
    const videos = type === 'series' ? (await index.episodesOf(page)).map(e => ({
      id: `${id}:${e.from}`, title: episodeName(e), season, episode: e.from, available: true,
    })) : undefined;
    res.json({ meta: {
      id, type, name: season ? `${title} (${season} sezonas)` : title,
      poster, posterShape: 'poster', background: poster, description, releaseInfo: year, videos,
    } });
  }));

  const episodeName = ({ from, to }) => (to > from ? `${from}-${to} serijos` : `${from} serija`);

  // `item` is a film or one episode. With `check` its file is looked up first:
  // a deleted one is left out, one that can't be played here opens in a browser.
  async function streamOf(item, origin, check) {
    const { name, web } = sources[item.source];
    const label = { name: '🇱🇹 ' + name };
    const title = item.from ? `${item.title}, ${item.season} sezonas, ${episodeName(item)}`
      : item.title + (item.year ? ` (${item.year})` : '');
    // Too slow to check now: still offer the film, its link is made on play.
    const file = check ? await within(index.mediaOf(item).catch(e => {
      console.error(`stremio: ${name}, „${title}“: ${e.message}`);
      return null;
    }), 4500, LATE) : LATE;
    if (file === false) return null;
    if (!file) return { ...label, description: title + '\nAtidaryti naršyklėje', externalUrl: web(item, origin) };
    const hints = {
      ...(file.bytes ? { videoSize: file.bytes } : {}),
      // lets Stremio go on to the next episode from the same source
      ...(item.from ? { bingeGroup: 'filmai-lt-' + item.source } : {}),
    };
    return {
      ...label,
      description: `${title}\n${item.assumed ? 'Kalba šaltinyje nenurodyta' : 'Lietuviškai įgarsinta'}${sizeLabel(file.bytes)}`,
      // Stremio keeps this address for "Continue watching", while the video
      // links behind it expire within hours, hence the redirect below.
      url: `${origin}/stremio/${token}/play/${item.source}/${encodeURIComponent(item.slug)}`
        + (item.from ? `/${item.from}.mp4` : '.mp4'),
      ...(Object.keys(hints).length ? { behaviorHints: hints } : {}),
    };
  }

  router.get('/:token/stream/:type/:id.json', handle(async (req, res) => {
    const { type, id } = req.params;
    const [imdbId, season, episode] = id.split(':');
    const own = ownOf(req);
    let answers = [];
    if (own) answers = [index.findOwn(type, own)];
    else if (type === 'movie' && IMDB.test(id)) answers = index.find(id);
    else if (type === 'series' && IMDB.test(imdbId) && season > 0 && episode > 0) {
      answers = await index.findEpisode(imdbId, Number(season), Number(episode));
    }
    const origin = originOf(req);
    const streams = await Promise.all(answers.map(answer => within((async () => {
      const items = (await answer)?.items || [];
      return Promise.all(items.slice(0, 60).map(item => streamOf(item, origin, items.length === 1)));
    })(), 13000, [])));
    res.json({ streams: streams.flat().filter(Boolean) });
  }));

  // Redirects to a fresh signed /stream link.
  async function play(req, res, itemOf) {
    const { source, slug } = req.params;
    if (!Object.hasOwn(sources, source) || !SLUG.test(slug)) return res.sendStatus(404);
    const item = await itemOf(source, slug);
    const file = item && await index.mediaOf(item).catch(() => index.mediaOf(item));   // one retry
    if (!file) return res.sendStatus(404);
    res.redirect(302, originOf(req) + file.path);
  }
  router.get('/:token/play/:source/:slug.mp4', handle((req, res) =>
    play(req, res, (source, slug) => index.details(source, slug, {}, true))));
  router.get('/:token/play/:source/:slug/:episode(\\d+).mp4', handle((req, res) =>
    play(req, res, async (source, slug) =>
      (await index.findOwn('series', { source, slug, episode: Number(req.params.episode) }))?.items[0])));

  router.use((req, res) => res.sendStatus(404));
  return router;
};
