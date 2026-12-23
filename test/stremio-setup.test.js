const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { loadToken, publicOrigin, settingsFile } = require('../stremio-setup');

function site(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stremio-setup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'domains', 'filmai.example.org');
  const build = n => {
    const dir = path.join(root, 'hbuilds', 'versions', String(n), 'nodejs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { home, root, build };
}
const at = host => ({ headers: { host } });

test('the generated token survives restarts and new Hostinger builds', t => {
  const { root, build } = site(t);
  const first = loadToken(build(1), {});
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.equal(first.problem, '');
  assert.equal(first.dir, path.join(root, '.movie-proxy'));
  assert.equal(loadToken(build(1), {}).token, first.token);
  fs.rmSync(path.join(root, 'hbuilds'), { recursive: true });
  assert.equal(loadToken(build(2), {}).token, first.token);
  assert.deepEqual(fs.readdirSync(first.dir), ['stremio-token']);
});

test('settings are kept in a file, and without one everything is shown', t => {
  const { home } = site(t);
  const file = path.join(home, 'new', 'settings.json');
  const settings = settingsFile(file);
  assert.deepEqual(settings.get(), { off: [], hidden: [] });
  settings.save({ off: ['eight'], hidden: ['movie:nauji-top'] });
  assert.deepEqual(settingsFile(file).get(), { off: ['eight'], hidden: ['movie:nauji-top'] });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
  for (const damaged of ['', 'null', '{"off":"eight","hidden":[1]}']) {
    fs.writeFileSync(file, damaged);
    assert.deepEqual(settings.get(), { off: [], hidden: [] });
  }
  assert.throws(() => settingsFile('').save({ off: [], hidden: [] }));
});

test('outside Hostinger the token is kept in data/, and a damaged file is replaced', t => {
  const { home } = site(t);
  const { token, dir } = loadToken(home, {});
  assert.equal(dir, path.join(home, 'data'));
  fs.writeFileSync(path.join(dir, 'stremio-token'), '');
  const next = loadToken(home, {}).token;
  assert.match(next, /^[0-9a-f]{64}$/);
  assert.notEqual(next, token);
  assert.equal(loadToken(home, { STREMIO_DIR: 'kitur' }).dir, path.join(home, 'kitur'));
});

test('STREMIO_TOKEN wins, an unusable one is reported and ignored', t => {
  const { home } = site(t);
  const own = 'x'.repeat(40);
  assert.equal(loadToken(home, { STREMIO_TOKEN: own }).token, own);
  assert.ok(!fs.existsSync(path.join(home, 'data')));
  const bad = loadToken(home, { STREMIO_TOKEN: 'short' });
  assert.match(bad.token, /^[0-9a-f]{64}$/);
  assert.match(bad.problem, /STREMIO_TOKEN/);
});

test('when nothing can be written the add-on is closed instead of the site crashing', t => {
  const { home } = site(t);
  fs.writeFileSync(path.join(home, 'data'), 'a file where the folder should be');
  t.mock.method(console, 'error', () => {});
  const { token, problem } = loadToken(home, {});
  assert.equal(token, '');
  assert.match(problem, /STREMIO_TOKEN/);
});

test('public address: configuration, then the Hostinger domain, then the request', t => {
  const { home, build } = site(t);
  const auto = publicOrigin(build(1), {});
  assert.equal(auto(at('evil.example')), 'https://filmai.example.org');
  assert.equal(auto(at('www.filmai.example.org')), 'https://www.filmai.example.org');
  assert.equal(publicOrigin(build(1), { STREMIO_BASE_URL: 'https://kitas.example/' })(at('x')), 'https://kitas.example');
  const plain = publicOrigin(home, {});
  assert.equal(plain(at('movies.example')), 'https://movies.example');
  assert.equal(plain(at('localhost:3000')), 'http://localhost:3000');
  assert.equal(plain(at('192.168.1.5:3000')), 'http://192.168.1.5:3000');
  assert.equal(plain(at('bad host/"><script>')), 'http://localhost');
  t.mock.method(console, 'error', () => {});
  assert.equal(publicOrigin(build(1), { STREMIO_BASE_URL: 'nonsense' })(at('x')), 'https://filmai.example.org');
});
