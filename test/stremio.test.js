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
    list: async (query, page) => (query || page === 1 ? p.cards : []),
    detail: async slug => ({ lang: 'Lietuvių k.', ...p.cards.find(c => c.slug === slug), kind: 'movie' }),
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
    s.detail = async slug => ({ lang: 'Lietuvių k.', ...s.cards.find(c => c.slug === slug), kind: 'movie' });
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
  return { sources, get, json, streams, names };
}

test('without a token every route is closed', async t => {
  const { get } = await start(t, { token: '' });
  for (const key of [token, 'undefined', '']) assert.equal((await get('manifest.json', key)).status, 404);
});

test('manifest uses IMDb movie IDs, CORS and private token on every resource', async t => {
  const { get, json } = await start(t);
  const routes = ['manifest.json', 'catalog/movie/filmai-lt.json', 'stream/movie/' + id + '.json', 'play/eight/matrica-online.mp4'];
  for (const route of routes) {
    assert.equal((await get(route, 'wrong')).status, 404);
    const preflight = await get(route, token, 'OPTIONS');
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  }
  const manifest = await json('manifest.json');
  assert.deepEqual(manifest.types, ['movie']);
  assert.deepEqual(manifest.resources[1], { name: 'stream', types: ['movie'], idPrefixes: ['tt'] });
  assert.equal(manifest.catalogs[0].id, 'filmai-lt');
  assert.ok(!JSON.stringify(manifest).includes(token));
  assert.equal((await get('stream/series/' + id + '.json')).status, 404);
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

test('ambiguous matches are excluded, and a failed source cannot hide the other one', async t => {
  const { sources, json, streams } = await start(t, { metadata: async () => ({
    meta, metas: [meta, { ...meta, id: 'tt0000002' }],
  }) });
  sources.top.list = async () => { throw Error('offline'); };
  assert.deepEqual(await json('catalog/movie/filmai-lt.json'), { metas: [] });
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
