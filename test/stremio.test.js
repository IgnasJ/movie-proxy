const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const stremio = require('../stremio');

const token = 'a'.repeat(48);
const origin = 'https://proxy.example';
const id = 'tt0133093';
const film = { kind: 'filmas', slug: 'matrica-online', title: 'Matrica', original: 'The Matrix', year: '1999' };
const topFilm = { ...film, slug: 'filmas-matrica-1999-online', original: '', imdbId: id };
const meta = { id, type: 'movie', name: film.original, releaseInfo: film.year, moviedb_id: 603, director: ['Lana Wachowski'] };
const file = (n = 1) => ({ path: '/stream/v.mp4?u=' + n, bytes: 734_000_000, expires: Date.now() + 6 * 3600_000 });

function provider(name, cards) {
  const p = {
    name,
    cards,
    media: async () => file(),
    web: movie => 'https://example.org/' + movie.slug,
  };
  return p;
}

async function start(t, opts = {}) {
  const sources = {
    eight: { ...provider('8filmai', [film]), originals: true },
    top: { ...provider('TOPfilmai', [topFilm]), credits: true },
  };
  for (const s of Object.values(sources)) {
    s.list = async (query, page) => (query || page === 1 ? s.cards : []);
    s.detail = async (slug, type) => ({ lang: 'Lietuvių k.', ...s.cards.find(c => c.slug === slug), kind: type });
    s.episodes = async () => [];
  }
  const metadata = async () => ({ meta, metas: [meta] });
  const app = express();
  app.use('/stremio', stremio({ token, originOf: () => origin, sources, metadata, ...opts }));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const get = (route, key = token, method = 'GET') =>
    fetch('http://127.0.0.1:' + server.address().port + '/stremio/' + key + '/' + route, { method, redirect: 'manual' });
  async function json(route) {
    const res = await get(route);
    assert.equal(res.status, 200);
    return res.json();
  }
  const streams = async (movie = id) => (await json('stream/movie/' + movie + '.json')).streams;
  const names = async movie => (await streams(movie)).map(s => s.name);
  const shelf = async route => (await json('catalog/' + route + '.json')).metas.map(m => [m.id, m.name]);
  const episode = async key => (await json('stream/series/' + key + '.json')).streams;
  return { sources, get, json, streams, names, shelf, episode };
}

test('without a token every route is closed', async t => {
  const { get } = await start(t, { token: '' });
  for (const key of [token, 'undefined', '']) assert.equal((await get('manifest.json', key)).status, 404);
});

test('manifest uses IMDb IDs, CORS and private token on every resource', async t => {
  const { get, json } = await start(t);
  const routes = ['manifest.json', 'catalog/movie/filmai-lt.json', 'stream/movie/' + id + '.json', 'play/eight/matrica-online.mp4'];
  for (const route of routes) {
    assert.equal((await get(route, 'wrong')).status, 404);
    const preflight = await get(route, token, 'OPTIONS');
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  }
  const manifest = await json('manifest.json');
  assert.deepEqual(manifest.types, ['movie', 'series']);
  assert.deepEqual(manifest.resources[2], { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'filmailt:'] });
  assert.deepEqual(manifest.catalogs.map(c => [c.type, c.id, c.name]), [
    ['movie', 'filmai-lt', 'Filmai lietuviškai'], ['series', 'serialai-lt', 'Serialai lietuviškai'],
    ['movie', 'nauji-eight', '8filmai'], ['movie', 'nauji-top', 'TOPfilmai'],
    ['series', 'nauji-eight', '8filmai'], ['series', 'nauji-top', 'TOPfilmai'],
  ]);
  assert.ok(!JSON.stringify(manifest).includes(token));
  assert.equal((await get('catalog/series/filmai-lt.json')).status, 404);
  for (const key of [id, id + ':0:1', id + ':1', 'filmailt:other:x:1', 'filmailt:eight:../x:1']) {
    assert.deepEqual(await json('stream/series/' + encodeURIComponent(key) + '.json'), { streams: [] });
  }
});

test('one catalog card for both sources, and the browser fallback is labelled', async t => {
  const { sources, json, streams } = await start(t, { metadata: async () => { throw Error('offline'); } });
  let calls = 0;
  sources.eight.media = async () => file(++calls);
  sources.top.media = async () => null;
  const { metas } = await json('catalog/movie/filmai-lt.json');
  assert.deepEqual(metas.map(m => [m.id, m.name, m.releaseInfo]), [[id, 'Matrica', '1999']]);
  assert.equal(calls, 0, 'the catalog must not resolve playback links');
  const [eight, top] = await streams();
  assert.equal(eight.url, `${origin}/stremio/${token}/play/eight/matrica-online.mp4`);
  assert.equal(eight.behaviorHints.videoSize, 734_000_000);
  assert.equal(top.externalUrl, 'https://example.org/filmas-matrica-1999-online');
  assert.match(top.description, /naršyklėje/);
});

test('a play link redirects to a signed stream and is renewed when that expires', async t => {
  const { sources, get } = await start(t);
  let calls = 0;
  sources.eight.media = async () => ({ ...file(++calls), expires: Date.now() + (calls === 1 ? 100 : 6 * 3600_000) });
  const location = async () => {
    const res = await get('play/eight/matrica-online.mp4');
    assert.equal(res.status, 302);
    return res.headers.get('location');
  };
  assert.equal(await location(), origin + '/stream/v.mp4?u=1');
  await new Promise(resolve => setTimeout(resolve, 80));   // past half of its lifetime
  assert.equal(await location(), origin + '/stream/v.mp4?u=2');
  assert.equal(await location(), origin + '/stream/v.mp4?u=2', 'a fresh link is reused');
  let failures = 1;
  sources.top.media = async () => { if (failures-- > 0) throw Error('refused'); return file(9); };
  assert.equal((await get('play/top/filmas-matrica-1999-online.mp4')).status, 302, 'a passing failure is retried');
  assert.equal((await get('play/other/matrica-online.mp4')).status, 404);
  assert.equal((await get('play/eight/' + encodeURIComponent('../wp-admin') + '.mp4')).status, 404);
});

test('a lookup asks Cinemeta once and rejects other years, series and wrong IDs', async t => {
  let calls = 0;
  const { sources, names, streams } = await start(t, { metadata: async route => {
    calls++;
    assert.equal(route, 'meta/movie/' + id);
    return { meta };
  } });
  sources.eight.cards = [film, { ...film, slug: 'b', year: '2003' }, { ...film, slug: 'c', kind: 'serialai' }];
  sources.top.cards = [{ ...topFilm, imdbId: 'tt0000001' }];
  assert.deepEqual(await streams('invalid'), []);
  assert.equal(calls, 0);
  assert.deepEqual(await names(), ['🇱🇹 8filmai']);
  assert.equal(calls, 1);
});

test('a neighbouring release year counts only when no film has the exact one', async t => {
  const { sources, streams } = await start(t);
  sources.top.cards = [];
  sources.eight.cards = [{ ...film, slug: 'near', year: '2000' }];
  assert.match((await streams())[0].url, /near\.mp4$/);
  const other = await start(t);
  other.sources.top.cards = [];
  other.sources.eight.cards = [{ ...film, slug: 'near', year: '2000' }, { ...film, slug: 'exact' }];
  assert.match((await other.streams())[0].url, /exact\.mp4$/);
});

test('search ignores diacritics, keeps punctuation and omits unrelated or subtitled films', async t => {
  const { sources, json } = await start(t);
  const query = 'Šviesa & Tamsa + 1';
  let searched;
  sources.eight.cards = [film, { ...film, slug: 'sviesa', title: query }];
  const list = sources.eight.list;
  sources.eight.list = async (q, page) => { searched = q; return list(q, page); };
  sources.top.cards = [{ ...topFilm, title: query, lang: 'Lietuvių subtitrai', imdbId: 'tt1111111', year: '2005' }];
  const find = async q => (await json('catalog/movie/filmai-lt/search=' + encodeURIComponent(q) + '.json')).metas;
  assert.deepEqual((await find(query)).map(m => [m.id, m.name]), [[id, query]]);
  assert.equal(searched, query);
  assert.deepEqual((await find('sviesa & tamsa')).map(m => m.name), [query]);
  assert.deepEqual(await find('?'), []);
});

test('only Lithuanian audio is offered', async t => {
  for (const [lang, title, offered] of [
    ['Lietuvių k.', 'Matrica', 1], ['LT', 'Matrica', 1], ['Lietuviškai', 'Matrica', 1],
    ['Lietuvių subtitrai', 'Matrica', 0], ['Anglų k. (LT subtitrai)', 'Matrica', 0], ['Rusų k.', 'Matrica', 0],
    ['', 'Matrica', 0], ['Lietuvių k.', 'Matrica (su subtitrais)', 0],
  ]) {
    const { sources, streams } = await start(t);
    sources.eight.cards = [];
    sources.top.cards = [{ ...topFilm, lang, title }];
    assert.equal((await streams()).length, offered, `${lang} / ${title}`);
  }
});

test('an ambiguous match gets no IMDb ID, and a failed source cannot hide the other one', async t => {
  const { sources, shelf, streams } = await start(t, { metadata: async () => ({
    meta, metas: [meta, { ...meta, id: 'tt0000002' }],
  }) });
  sources.top.list = async () => { throw Error('offline'); };
  assert.deepEqual(await shelf('movie/filmai-lt'), [['filmailt:eight:matrica-online', 'Matrica']]);
  sources.eight.media = async () => { throw Error('unavailable'); };
  const found = await streams();
  assert.equal(found.length, 1);
  assert.ok(found[0].externalUrl);
});

test('a film whose file was deleted is not offered', async t => {
  const { sources, names } = await start(t);
  sources.eight.media = async () => false;
  assert.deepEqual(await names(), ['🇱🇹 TOPfilmai']);
});

test('either source is found through the Lithuanian title used by the other', async t => {
  for (const [misses, other] of [['eight', 'top'], ['top', 'eight']]) {
    const { sources, names } = await start(t);
    if (misses === 'top') sources.top.cards = [{ ...topFilm, imdbId: undefined }];
    const queries = [];
    sources[misses].list = async query => {
      queries.push(query);
      return query === film.title ? sources[misses].cards : [];
    };
    assert.deepEqual(await names(), ['🇱🇹 8filmai', '🇱🇹 TOPfilmai'], misses + ' via ' + other);
    assert.deepEqual(queries, [film.original, film.title]);
  }
});

test('TOPfilmai films without an IMDb ID need a matching TMDB ID or director', async t => {
  for (const [card, offered] of [
    [{ tmdbId: '603' }, 1], [{ tmdbId: '604', directors: ['Lana Wachowski'] }, 0],
    [{ directors: ['Lana Wachowski'] }, 1], [{ directors: ['Kitas Žmogus'] }, 0], [{}, 0],
  ]) {
    const { sources, streams } = await start(t);
    sources.eight.cards = [];
    sources.top.cards = [{ ...topFilm, imdbId: undefined, ...card }];
    assert.equal((await streams()).length, offered, JSON.stringify(card));
  }
});

test('the catalog continues with the next source page after the films already shown', async t => {
  const { sources, json } = await start(t);
  const card = n => ({ ...topFilm, slug: 'f' + n, title: 'Filmas ' + n, imdbId: 'tt100000' + n });
  sources.eight.list = async () => [];
  sources.top.cards = [1, 2, 3, 4, 5].map(card);
  sources.top.list = async (query, page) => ({ 1: [card(1), card(2)], 2: [card(3), card(4)], 3: [card(5)] })[page] || [];
  const page = async skip => (await json(`catalog/movie/filmai-lt${skip ? '/skip=' + skip : ''}.json`)).metas.map(m => m.name);
  assert.deepEqual(await page(0), ['Filmas 1', 'Filmas 2']);
  assert.deepEqual(await page(2), ['Filmas 3', 'Filmas 4']);
  assert.deepEqual(await page(4), ['Filmas 5']);
  assert.deepEqual(await page(5), []);
});

test('the page after the one being shown is read ahead, but not for the first one', async t => {
  const { sources, shelf } = await start(t);
  const card = n => ({ ...topFilm, slug: 'f' + n, title: 'Filmas ' + n, imdbId: 'tt100000' + n });
  sources.top.cards = [1, 2, 3, 4].map(card);
  const asked = [];
  sources.top.list = async (query, page) => { asked.push(page); return page <= 4 ? [card(page)] : []; };
  assert.equal((await shelf('movie/nauji-top')).length, 1);
  assert.deepEqual(asked, [1]);
  assert.deepEqual(await shelf('movie/nauji-top/skip=1'), [['tt1000002', 'Filmas 2']]);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(asked, [1, 2, 3]);
  assert.deepEqual(await shelf('movie/nauji-top/skip=2'), [['tt1000003', 'Filmas 3']]);
});

test('a source that asks to slow down is asked again and not taken for a broken one', async t => {
  const { sources, shelf } = await start(t);
  const cards = Array.from({ length: 6 }, (_, n) => ({ ...topFilm, slug: 'f' + n, title: 'Filmas ' + n, imdbId: 'tt20000' + (10 + n) }));
  sources.top.cards = cards;
  const refused = new Set();
  sources.top.detail = async slug => {
    if (!refused.has(slug) && refused.size < 5) {
      refused.add(slug);
      throw Object.assign(Error('Šaltinis grąžino 429'), { status: 429 });
    }
    return { ...cards.find(c => c.slug === slug), lang: 'Lietuvių k.', kind: 'movie' };
  };
  assert.equal((await shelf('movie/nauji-top')).length, 6);
  assert.equal(refused.size, 5);
});

test('a source never gets more than two requests at once and rests after repeated failures', async t => {
  const { sources, json } = await start(t);
  const cards = Array.from({ length: 12 }, (_, n) => ({ ...topFilm, slug: 'f' + n, imdbId: 'tt20000' + (10 + n) }));
  sources.eight.list = async () => [];
  sources.top.cards = cards;
  let active = 0, peak = 0, calls = 0;
  sources.top.detail = async slug => {
    calls++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return { ...cards.find(c => c.slug === slug), lang: 'Lietuvių k.', kind: 'movie' };
  };
  assert.equal((await json('catalog/movie/filmai-lt.json')).metas.length, 12);
  assert.equal(peak, 2);

  const down = await start(t);
  down.sources.eight.list = async () => [];
  down.sources.top.cards = cards;
  calls = 0;
  down.sources.top.detail = async () => { calls++; throw Error('refused'); };
  assert.deepEqual((await down.json('catalog/movie/filmai-lt.json')).metas, []);
  assert.ok(calls <= 5, `${calls} requests to a failing source`);
});

test('film metadata survives a restart, playback links are not written to disk', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stremio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'cache.json');
  const first = await start(t, { cacheFile });
  await first.json('catalog/movie/filmai-lt.json');
  await first.streams();
  for (let i = 0; i < 60 && !fs.existsSync(cacheFile); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(!fs.readFileSync(cacheFile, 'utf8').includes('/stream/'));
  const second = await start(t, { cacheFile });
  second.sources.top.detail = second.sources.eight.detail = async () => { throw Error('must come from the cache'); };
  assert.equal((await second.json('catalog/movie/filmai-lt.json')).metas.length, 1);
});

test('films stored by version 1.0 keep their place on the shelf', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stremio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'cache.json');
  // it did not store the type, and Stremio leaves out titles that have none
  const value = { source: 'eight', slug: film.slug, title: film.title, original: film.original, year: film.year, poster: '', description: '' };
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 1, entries: [['movie:eight:' + film.slug, { value, expires: Date.now() + 3600_000 }]] }));
  const { json } = await start(t, { cacheFile });
  assert.deepEqual((await json('catalog/movie/nauji-eight.json')).metas.map(m => [m.id, m.type]), [[id, 'movie']]);
});

/* ---------------------------------- series --------------------------------- */

const showId = 'tt17491088';
const season = (n, year, extra = {}) => ({
  kind: 'serialai', slug: `diplomate-${n}-sezonas`, title: `Diplomatė ${n} sezonas`, year: String(year), ...extra,
});
const episodes = (count, from = 1) => async () => Array.from({ length: count }, (_, i) =>
  ({ label: `${from + count - 1 - i} Serija LT`, player: { n: from + count - 1 - i } }));   // newest first
const show = (seasons, extra = {}) => ({ meta: {
  id: showId, type: 'series', name: 'The Diplomat', year: '2023–', moviedb_id: 203857, ...extra,
  videos: [{ season: 0, episode: 1, released: '2020-01-01' }].concat(Object.entries(seasons).flatMap(([n, [count, year]]) =>
    Array.from({ length: count }, (_, i) => ({ season: +n, episode: i + 1, released: year + '-04-20T00:00:00Z' })))),
} });
const about = found => found.map(s => s.description.split('\n')[0].replace(/^.*?, /, ''));

test('an episode comes from the page of its season and plays through its own link', async t => {
  const { sources, episode, get } = await start(t, { metadata: async () => show({ 1: [8, 2023], 2: [6, 2024] }) });
  sources.eight.cards = [season(1, 2023, { original: 'The Diplomat' }), season(2, 2024, { original: 'The Diplomat Season 2' })];
  sources.top.cards = [season(2, 2024, { tmdbId: '203857' }), season(1, 2023, { tmdbId: '203857' })];
  sources.eight.episodes = sources.top.episodes = episodes(6);
  let played;
  sources.top.media = async item => { played = [item.slug, item.player.n]; return file(5); };
  const found = await episode(showId + ':2:5');
  assert.deepEqual(found.map(s => s.name), ['🇱🇹 8filmai', '🇱🇹 TOPfilmai']);
  assert.equal(found[1].description, 'Diplomatė, 2 sezonas, 5 serija\nLietuviškai įgarsinta · 734 MB');
  assert.equal(found[1].url, `${origin}/stremio/${token}/play/top/diplomate-2-sezonas/5.mp4`);
  assert.equal(found[1].behaviorHints.bingeGroup, 'filmai-lt-top');
  assert.deepEqual(played, ['diplomate-2-sezonas', 5]);
  const res = await get('play/top/diplomate-2-sezonas/5.mp4');
  assert.equal(res.headers.get('location'), origin + '/stream/v.mp4?u=5');
  assert.equal((await get('play/top/diplomate-2-sezonas/7.mp4')).status, 404);
  assert.deepEqual(await episode(showId + ':3:1'), []);
});

test('other shows, other years and foreign audio are not offered as an episode', async t => {
  for (const [card, offered] of [
    [{ original: 'The Diplomat 1 Season' }, 1], [{ original: 'Prison Break' }, 0], [{ original: 'The Diplomat', year: '2015' }, 0],
    [{ tmdbId: '1' , original: 'The Diplomat' }, 0], [{ tmdbId: '203857', year: '2015' }, 1],
    [{ tmdbId: '203857', lang: 'Anglų k.' }, 0], [{ original: 'The Diplomat', year: '' }, 1],
  ]) {
    const { sources, episode } = await start(t, { metadata: async () => show({ 1: [8, 2023] }) });
    sources.eight.cards = [];
    // like TOPfilmai: the original name and language stand only on the page
    const { original, lang, ...listed } = { ...season(1, 2023), ...card };
    sources.top.cards = [listed];
    sources.top.detail = async (slug, type) => ({ ...listed, original, lang: lang ?? 'Lietuvių k.', kind: type });
    sources.top.episodes = episodes(8);
    assert.equal((await episode(showId + ':1:1')).length, offered, JSON.stringify(card));
  }
});

test('a show is also found by its other names, the other source and a second page of results', async t => {
  const tmdb = { imdbId: async () => showId, titles: async () => ['Diplomatka', 'Diplomatė'], search: async () => [] };
  const listen = source => { const asked = []; const list = source.list; source.list = async (q, p) => { asked.push(q); return list(q, p); }; return asked; };
  const only = (source, wanted) => { source.list = async q => (q === wanted ? source.cards : []); };

  const named = await start(t, { tmdb, metadata: async () => show({ 1: [8, 2023] }) });
  named.sources.top.cards = [];
  named.sources.eight.cards = [season(1, 2023)];
  named.sources.eight.episodes = episodes(8);
  only(named.sources.eight, 'Diplomatė');
  assert.equal((await named.episode(showId + ':1:1')).length, 1, 'by the Lithuanian name on TMDB');

  const twin = await start(t, { metadata: async () => show({ 1: [8, 2023] }) });
  twin.sources.top.cards = [season(1, 2023, { tmdbId: '203857' })];
  twin.sources.eight.cards = [season(1, 2023)];
  twin.sources.eight.episodes = twin.sources.top.episodes = episodes(8);
  only(twin.sources.eight, 'Diplomatė');
  assert.equal((await twin.episode(showId + ':1:1')).length, 2, 'by the name on the other source');

  const long = await start(t, { metadata: async () => show(Object.fromEntries([...Array(12)].map((_, i) => [i + 1, [8, 2023 + i]]))) });
  long.sources.eight.cards = [];
  const all = Array.from({ length: 12 }, (_, i) => season(i + 1, 2023 + i, { tmdbId: '203857' })).reverse();
  long.sources.top.cards = all;
  long.sources.top.episodes = episodes(8);
  long.sources.top.list = async q => (q === 'Diplomatė 1 sezonas' ? all.slice(-1) : all.slice(0, 10));
  const asked = listen(long.sources.top);
  assert.deepEqual(about(await long.episode(showId + ':1:3')), ['1 sezonas, 3 serija']);
  await long.episode(showId + ':1:4');
  assert.equal(asked.length, 3, 'the next episode needs no new search');
});

test('episodes are matched when the source numbers or cuts them differently', async t => {
  const lookup = async (seasons, pages, key) => {
    const { sources, episode } = await start(t, { metadata: async () => show(seasons) });
    sources.eight.cards = [];
    sources.top.cards = Object.keys(pages).map(n => season(n, seasons[n][1], { tmdbId: '203857' }));
    sources.top.episodes = async slug => episodes(pages[slug.match(/\d+/)[0]])();
    return about(await episode(`${showId}:${key}`));
  };
  // one long first season on the source
  assert.deepEqual(await lookup({ 1: [32, 2007], 2: [21, 2007], 3: [300, 2008] }, { 1: 335 }, '2:3'), ['1 sezonas, 35 serija']);
  // a two-hour episode cut in three, over both seasons
  assert.deepEqual(await lookup({ 1: [17, 2019], 2: [4, 2019] }, { 1: 63 }, '1:2'),
    ['1 sezonas, 4 serija', '1 sezonas, 5 serija', '1 sezonas, 6 serija']);
  assert.deepEqual(await lookup({ 1: [17, 2019], 2: [4, 2019] }, { 1: 63 }, '2:4'),
    ['1 sezonas, 61 serija', '1 sezonas, 62 serija', '1 sezonas, 63 serija']);
  // a small surplus stays within reach of the last episode
  assert.deepEqual(await lookup({ 1: [8, 2023], 2: [6, 2024] }, { 1: 10, 2: 6 }, '1:7'), ['1 sezonas, 7 serija']);
  assert.deepEqual(await lookup({ 1: [8, 2023], 2: [6, 2024] }, { 1: 10, 2: 6 }, '1:8'),
    ['1 sezonas, 8 serija', '1 sezonas, 9 serija', '1 sezonas, 10 serija']);
  // a season still being published, and one the source doesn't have
  assert.deepEqual(await lookup({ 1: [8, 2023], 2: [6, 2024] }, { 1: 3 }, '1:4'), []);
  assert.deepEqual(await lookup({ 1: [8, 2023], 2: [6, 2024] }, { 1: 8 }, '2:1'), []);
});

test('episode labels of every kind are understood', async t => {
  const { sources, episode } = await start(t, { metadata: async () => show({ 1: [20, 2023] }) });
  sources.eight.cards = [];
  sources.top.cards = [season(1, 2023, { tmdbId: '203857' })];
  sources.top.episodes = async () => ['Serija 1', '2 Serija LT', '3-4 serija', 'Anonsas', undefined].map(label => ({ label }));
  const at = async n => about(await episode(`${showId}:1:${n}`));
  assert.deepEqual(await at(1), ['1 sezonas, 1 serija']);
  assert.deepEqual(await at(2), ['1 sezonas, 2 serija']);
  assert.deepEqual(await at(4), ['1 sezonas, 3-4 serijos']);
  assert.deepEqual(await at(5), []);
});

test('each source has its own shelves in its own order, with nothing left out', async t => {
  const { sources, json, shelf } = await start(t, { metadata: async route => (route.startsWith('meta/series')
    ? show({ 1: [8, 2023], 2: [6, 2024], 3: [8, 2025] }) : { metas: route.includes('Matrix') ? [meta] : [show({}).meta] }) });
  const unknown = { ...film, slug: 'naujas', title: 'Naujas filmas', original: 'Nobody Knows', year: '2026' };
  sources.eight.cards = [unknown, film, season(3, 2025, { original: 'The Diplomat' }), season(9, 2026, { original: 'The Diplomat' }), season(2, 2024)];
  sources.top.cards = [topFilm];
  assert.deepEqual(await shelf('movie/nauji-eight'), [['filmailt:eight:naujas', 'Naujas filmas'], [id, 'Matrica']]);
  assert.deepEqual(await shelf('movie/nauji-top'), [[id, 'Matrica']]);
  // the newest season stands for the show; one that Stremio doesn't list has a card of its own
  assert.deepEqual(await shelf('series/nauji-eight'),
    [[showId, 'Diplomatė (3 sezonas)'], ['filmailt:eight:diplomate-9-sezonas', 'Diplomatė (9 sezonas)']]);
  assert.deepEqual(await shelf('series/nauji-top'), []);
  // the shared shelf shows a series that both sources have only once
  const other = season(3, 2025, { title: 'Kitas serialas 1 sezonas', slug: 'kitas-1-sezonas', original: '' });
  sources.top.cards = [topFilm, season(3, 2025, { slug: 'serialas-diplomate-3-sezonas', original: 'The Diplomat' }), other];
  assert.deepEqual((await shelf('series/serialai-lt')).map(m => m[1]),
    ['Diplomatė (3 sezonas)', 'Diplomatė (9 sezonas)', 'Kitas serialas (1 sezonas)']);
  sources.top.cards = [topFilm];
  assert.deepEqual((await shelf('series/serialai-lt/search=diplomate')).map(m => m[1]), ['Diplomatė', 'Diplomatė (9 sezonas)']);
  assert.deepEqual((await json('catalog/movie/nauji-eight/skip=2.json')).metas, []);
});

test('a hidden shelf leaves the home screen but stays in Discover, and search keeps working', async t => {
  const hidden = ['movie:filmai-lt', 'movie:nauji-top'];
  const { json, shelf } = await start(t, { settings: () => ({ off: [], hidden }) });
  const { catalogs } = await json('manifest.json');
  const choice = { name: 'genre', isRequired: true, options: ['Visi'] };
  assert.deepEqual(catalogs.filter(c => c.type === 'movie').map(c => [c.id, c.extra]), [
    ['filmai-lt', [{ name: 'search', isRequired: true }]], ['filmai-lt-visi', [choice, { name: 'skip' }]],
    ['nauji-eight', [{ name: 'skip' }]], ['nauji-top', [choice, { name: 'skip' }]],
  ]);
  for (const route of ['movie/filmai-lt', 'movie/nauji-top']) assert.deepEqual(await shelf(route), []);
  for (const route of ['movie/filmai-lt-visi/genre=Visi', 'movie/nauji-top/genre=Visi', 'movie/nauji-eight', 'movie/filmai-lt/search=matrica']) {
    assert.deepEqual(await shelf(route), [[id, 'Matrica']], route);
  }
  hidden.length = 0;   // shown again: an add-on that wasn't upgraded still asks the other way
  assert.deepEqual(await shelf('movie/filmai-lt-visi/genre=Visi'), [[id, 'Matrica']]);
});

test('a source that is switched off is not asked for anything', async t => {
  const { sources, json, names, shelf } = await start(t, { settings: () => ({ off: ['eight'], hidden: [] }) });
  sources.eight.list = sources.eight.detail = sources.eight.media = async () => assert.fail('asked');
  assert.deepEqual((await json('manifest.json')).catalogs.map(c => c.id), ['filmai-lt', 'serialai-lt', 'nauji-top', 'nauji-top']);
  assert.deepEqual(await shelf('movie/filmai-lt'), [[id, 'Matrica']]);
  assert.deepEqual(await shelf('movie/filmai-lt/search=matrica'), [[id, 'Matrica']]);
  assert.deepEqual(await shelf('movie/nauji-eight'), []);
  assert.deepEqual(await names(), ['🇱🇹 TOPfilmai']);
});

test('a show with another name on Cinemeta is recognised by the TMDB number', async t => {
  for (const [tmdbId, expected] of [['203857', showId], ['5', 'filmailt:top:diplomate-2-sezonas']]) {
    const found = show({ 1: [8, 2023], 2: [6, 2024] }, { name: 'My Siblings' });
    const { sources, shelf } = await start(t, { metadata: async route => (route.startsWith('meta/') ? found : { metas: [found.meta] }) });
    sources.top.cards = [season(2, 2024, { original: 'Kardeşlerim 2 Season', tmdbId })];
    assert.deepEqual(await shelf('series/nauji-top'), [[expected, 'Diplomatė (2 sezonas)']]);
  }
});

test('a title unknown to IMDb opens with details and streams of our own', async t => {
  const { sources, get, json, episode, streams } = await start(t);
  sources.eight.cards = [film, season(1, 2024, { description: 'Aprašymas' })];
  sources.eight.episodes = episodes(3);
  const key = 'filmailt:eight:diplomate-1-sezonas';
  const { meta: page } = await json(`meta/series/${encodeURIComponent(key)}.json`);
  assert.deepEqual([page.id, page.name, page.description], [key, 'Diplomatė (1 sezonas)', 'Aprašymas']);
  assert.deepEqual(page.videos.map(v => [v.id, v.title, v.season, v.episode]),
    [1, 2, 3].map(n => [`${key}:${n}`, `${n} serija`, 1, n]));
  assert.deepEqual(about(await episode(key + ':2')), ['1 sezonas, 2 serija']);
  assert.deepEqual(await episode(key + ':4'), []);
  assert.equal((await json('meta/movie/filmailt:eight:matrica-online.json')).meta.name, 'Matrica');
  assert.match((await streams('filmailt:eight:matrica-online'))[0].url, /play\/eight\/matrica-online\.mp4$/);
  for (const other of [showId, 'filmailt:other:x']) assert.equal((await get(`meta/series/${other}.json`)).status, 404);
});

test('a series without a stated language is marked as such', async t => {
  const { sources, episode } = await start(t);
  sources.eight.cards = [season(1, 2024, { assumed: true })];
  sources.eight.episodes = episodes(1);
  assert.match((await episode('filmailt:eight:diplomate-1-sezonas:1'))[0].description, /Kalba šaltinyje nenurodyta/);
});
