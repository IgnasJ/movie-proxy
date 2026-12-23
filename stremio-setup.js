// Zero-configuration part of the Stremio add-on: where its private token lives
// and which public address goes into its links.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TOKEN = /^[\w-]{32,128}$/;

// Hostinger runs the app from ~/domains/<domain>/hbuilds/versions/<build>/nodejs
// (older apps: ~/domains/<domain>/nodejs). The path is written by the hosting
// itself, so it is a trusted source for the site's own domain.
function hostingerSite(appDir) {
  const m = appDir.replace(/\\/g, '/')
    .match(/^(.*\/domains\/([a-z0-9-]+(?:\.[a-z0-9-]+)+))\/(?:hbuilds|nodejs|public_html)(?:\/|$)/i);
  return m ? { root: m[1], domain: m[2].toLowerCase() } : null;
}

// Every Hostinger deployment starts from an empty build folder, so ./data does
// not survive one. A folder next to the builds does. STREMIO_DIR overrides both.
function storageDirs(appDir, env = process.env) {
  if (env.STREMIO_DIR) return [path.resolve(appDir, env.STREMIO_DIR)];
  const site = hostingerSite(appDir);
  return [...(site ? [path.join(site.root, '.movie-proxy')] : []), path.join(appDir, 'data')];
}

function readToken(file) {
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    return TOKEN.test(token) ? token : '';
  } catch { return ''; }
}

// Returns the token in `file`, creating it first when it is missing. Several
// server processes may start at once: link() is atomic and never overwrites, so
// they all end up reading the same token.
function readOrCreateToken(file) {
  const saved = readToken(file);
  if (saved) return saved;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) fs.rmSync(file);   // emptied or damaged
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const token = readToken(file);
  if (!token) throw new Error('raktas neišsaugotas');
  return token;
}

// { token, dir, problem }: dir is where the add-on may keep its files.
// STREMIO_TOKEN wins over the generated token.
function loadToken(appDir, env = process.env) {
  const configured = (env.STREMIO_TOKEN || '').trim();
  let problem = '';
  if (configured && !TOKEN.test(configured)) {
    problem = 'STREMIO_TOKEN netinka: reikia 32–128 raidžių, skaičių, „-“ arba „_“. Naudojamas automatiškai sukurtas raktas.';
  }
  const dirs = storageDirs(appDir, env);
  for (const [i, dir] of dirs.entries()) {
    try {
      const token = TOKEN.test(configured) ? configured : readOrCreateToken(path.join(dir, 'stremio-token'));
      if (token !== configured && i > 0) {
        problem = 'Raktas išsaugotas programos kataloge, todėl po kito diegimo gali pasikeisti. Įrašyk jį į STREMIO_TOKEN.';
      }
      return { token, dir, problem };
    } catch (e) {
      console.error(`stremio: nepavyko išsaugoti rakto (${dir}):`, e.message);
    }
  }
  return { token: '', dir: '', problem: 'Serveris negali išsaugoti rakto. Nustatyk STREMIO_TOKEN ir paleisk serverį iš naujo.' };
}

const isLocal = hostname => /^(localhost|\[::1\]|\d+(\.\d+){3})$/.test(hostname);

// Returns (req) => origin for absolute links. In order: STREMIO_BASE_URL, the
// domain Hostinger deployed to, the address the request came to.
function publicOrigin(appDir, env = process.env) {
  const configured = (env.STREMIO_BASE_URL || '').trim();
  if (configured) {
    if (URL.canParse(configured) && /^https?:$/.test(new URL(configured).protocol)) {
      const { origin } = new URL(configured);
      return () => origin;
    }
    console.error('stremio: STREMIO_BASE_URL netinka, adresas nustatomas automatiškai');
  }
  const domain = hostingerSite(appDir)?.domain;
  return req => {
    const host = String(req.headers.host || '').toLowerCase();
    if (domain) {
      // the same site with or without www, whichever is actually in use
      const twin = domain.startsWith('www.') ? domain.slice(4) : 'www.' + domain;
      return 'https://' + (host === twin ? twin : domain);
    }
    const url = /^[a-z0-9.\-[\]:]+$/.test(host) && URL.canParse('http://' + host) ? new URL('http://' + host) : null;
    if (!url) return 'http://localhost';
    return (isLocal(url.hostname) ? 'http://' : 'https://') + url.host;
  };
}

// What the owner has switched off on the setup page: { off: sources that aren't
// used at all, hidden: shelves kept off Stremio's home screen }. Only these are
// stored, so whatever is added later shows up by itself. The file is read every
// time, because the hosting may run more than one server process.
function settingsFile(file) {
  const names = value => (Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);
  return {
    get() {
      try {
        const { off, hidden } = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { off: names(off), hidden: names(hidden) };
      } catch { return { off: [], hidden: [] }; }
    },
    save({ off, hidden }) {
      if (!file) throw new Error('nėra kur išsaugoti');
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ off, hidden }, null, 2) + '\n');
      fs.renameSync(tmp, file);
    },
  };
}

module.exports = { loadToken, publicOrigin, settingsFile };
