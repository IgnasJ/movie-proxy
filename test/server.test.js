// Starts the real server against local stand-ins for the source sites.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const VIDEO = crypto.randomBytes(200_000);
const token = 'k'.repeat(40);
// Season pages as each source builds them
const PAGES = {
  '/serialai/diplomate-2-sezonas-online/?old': `<div class="sheader"><div class="poster"><img src="/t/p/w185/x.jpg"></div>
    <div class="data"><h1>Diplomatė 2 Sezonas</h1><div class="extra"><span class="date">2024</span></div></div></div>
    <ul id="playeroptions">${[1, 2].map(n => `<li class="clickable"><span class="title">${n} Serija</span></li>
      <div class="collapse"><ul><li class="dooplay_player_option" data-post="7" data-type="stream-tv" data-nume="${n}">
      <span class="title">1 Serveris</span><span class="server">STREAMT</span></li></ul></div>`).join('')}</ul>`,
  '/serialas-diplomate-1-sezonas-2023-online': `<meta name="description" content="Serialas Diplomatė 1 sezonas (The Diplomat 1 Season, 2023) – žiūrėkite">
    <div class="zfx__main-header"><h1>Diplomatė 1 sezonas</h1></div><div class="zfx__img"><img src="/uploads/poster-203857-s1.webp"></div>
    <ul class="zfx__list"><li><span>Metai:</span><a>2023</a></li><li><span>Kalba:</span></li></ul>
    <script>rdPlayer("player", "new", "8", "1.a", "")</script>`,
  '/engine/modules/rd-link.php?id=8': JSON.stringify({ file: [3, 2, 1].map(n => ({ title: n + ' Serija LT', file: `https://cdn.example/s01e0${n}.mp4` })) }),
};
let base, cookie, upstream, child, dir, served = 0;

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

before(async () => {
  upstream = http.createServer((req, res) => {
    const page = PAGES[req.url.split('&')[0]];
    if (page) return res.end(page);
    if (req.url !== '/film.mp4') return res.writeHead(404).end();
    const m = (req.headers.range || '').match(/^bytes=(\d+)-(\d*)$/);
    const from = m ? +m[1] : 0, to = m && m[2] ? +m[2] : VIDEO.length - 1;
    res.writeHead(m ? 206 : 200, {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1,
      ...(m ? { 'Content-Range': `bytes ${from}-${to}/${VIDEO.length}` } : {}),
    });
    served += to - from + 1;
    res.end(VIDEO.subarray(from, to + 1));
  });
  const source = 'http://127.0.0.1:' + await listen(upstream);
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-proxy-'));
  const file = name => path.join(dir, name);
  child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, PORT: port, AUTH_USER: 'user', AUTH_PASS: 'secret', SOURCE_URL: source, TOPFILMAI_URL: source,
      STREMIO_DIR: dir, STREMIO_TOKEN: token, STREMIO_BASE_URL: 'https://filmai.example.org', WATCHED_FILE: file('w.json'),
      WISHLIST_FILE: file('l.json'), PROGRESS_FILE: file('p.json'), IPTV_FILE: file('iptv.m3u'),
    },
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => String(d).includes('movie-proxy veikia') && resolve());
    child.once('exit', code => reject(new Error('server exited: ' + code)));
  });
  base = 'http://127.0.0.1:' + port;
  base = { url: base, source };
});

after(() => {
  child?.kill();
  upstream?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = (route, opts = {}) => fetch(base.url + route, { redirect: 'manual', ...opts });
const authed = (route, opts = {}) => get(route, { ...opts, headers: { cookie, ...opts.headers } });

test('website login still works and guards the setup page', async () => {
  for (const route of ['/', '/sources', '/stremio-setup']) {
    const res = await get(route);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^\/login/);
  }
  const login = password => get('/login', { method: 'POST', body: new URLSearchParams({ username: 'user', password }) });
  assert.equal((await login('wrong')).status, 401);
  const ok = await login('secret');
  assert.equal(ok.status, 302);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(await (await authed('/sources')).text(), /href="\/stremio-setup"/);
});

test('setup page shows the install link, copy button and stremio:// button', async () => {
  const res = await authed('/stremio-setup');
  const html = await res.text();
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(html.includes(`value="https://filmai.example.org/stremio/${token}/manifest.json"`));
  assert.ok(html.includes(`href="stremio://filmai.example.org/stremio/${token}/manifest.json"`));
  assert.match(html, /Kopijuoti nuorodą/);
});

test('the setup page switches sources and shelves', async () => {
  const manifest = async () => (await (await get(`/stremio/${token}/manifest.json`)).json()).catalogs.map(c => c.type + ':' + c.id);
  const all = await manifest();
  const post = (body, send = authed) => send('/stremio-setup', { method: 'POST', body: new URLSearchParams(body) });
  const ticked = async () => [...(await (await authed('/stremio-setup')).text()).matchAll(/value="([^"]+)" checked/g)].map(m => m[1]);
  assert.deepEqual(await ticked(), ['eight', 'top', ...all]);

  assert.match((await post([['source', 'top']], get)).headers.get('location'), /^\/login/);
  assert.deepEqual(await manifest(), all, 'a visitor without a login changes nothing');

  const saved = await post([['source', 'eight'], ['shelf', 'movie:nauji-eight'], ['shelf', 'series:nauji-eight'], ['shelf', 'x']]);
  assert.equal(saved.status, 303);
  assert.match(await (await authed(saved.headers.get('location').split('#')[0])).text(), /Išsaugota/);
  assert.deepEqual(await ticked(), ['eight', 'movie:nauji-eight', 'series:nauji-eight']);
  assert.deepEqual(await manifest(), ['movie:filmai-lt', 'movie:filmai-lt-visi', 'series:serialai-lt', 'series:serialai-lt-visi', 'movie:nauji-eight', 'series:nauji-eight']);

  await post([['source', 'eight'], ['source', 'top'], ...all.map(key => ['shelf', key])]);
  assert.deepEqual(await manifest(), all);
  const configure = await get(`/stremio/${token}/configure`);
  assert.equal(configure.headers.get('location'), 'https://filmai.example.org/stremio-setup#rodyti');
});

test('the add-on answers without a login, but only with its token', async () => {
  const res = await get(`/stremio/${token}/manifest.json`);
  assert.equal((await res.json()).name, 'Filmai lietuviškai');
  assert.equal((await get('/stremio/' + 'z'.repeat(40) + '/manifest.json')).status, 404);
  assert.equal((await get('/stremio')).status, 404);
});

test('/stream serves only signed URLs, with ranges, HEAD and CORS', async () => {
  const u = base.source + '/film.mp4', r = base.source + '/';
  const auth = crypto.createHash('sha256').update('user:secret:mp-salt').digest('hex');
  const s = crypto.createHash('sha256').update(`${u}|${r}|${auth}`).digest('hex').slice(0, 16);
  const link = sig => '/stream/v.mp4?' + new URLSearchParams({ u, r, s: sig });
  assert.equal((await get(link('0'.repeat(16)))).status, 403);
  const part = await get(link(s), { headers: { range: 'bytes=150000-150099' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 150000-150099/200000');
  assert.equal(part.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), VIDEO.subarray(150000, 150100));
  const full = await get(link(s));
  assert.equal(full.status, 200);
  assert.equal((await full.arrayBuffer()).byteLength, VIDEO.length);
  served = 0;
  const head = await get(link(s), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '200000');
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal(served, 1, 'HEAD must not download the film');
});

test('season pages of both sources open in the add-on with their episodes', async () => {
  const meta = async id => (await (await get(`/stremio/${token}/meta/series/${id}.json`)).json()).meta;
  const eight = await meta('filmailt:eight:diplomate-2-sezonas-online');
  assert.deepEqual([eight.name, eight.releaseInfo, eight.videos.map(v => v.title)], ['Diplomatė (2 sezonas)', '2024', ['1 serija', '2 serija']]);
  const top = await meta('filmailt:top:serialas-diplomate-1-sezonas-2023-online');
  assert.deepEqual([top.name, top.releaseInfo, top.videos.map(v => v.episode)], ['Diplomatė (1 sezonas)', '2023', [1, 2, 3]]);
  const res = await get(`/stremio/${token}/stream/series/filmailt:eight:diplomate-2-sezonas-online:2.json`);
  const [stream] = (await res.json()).streams;
  assert.equal(stream.externalUrl, 'https://filmai.example.org/t/serialai/diplomate-2-sezonas-online');
});
