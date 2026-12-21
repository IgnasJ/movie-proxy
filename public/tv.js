/* Spatial navigation for TV remotes (arrow keys move focus geometrically).
   preventDefault stops TVs with native spatial nav from double-moving. */
(function () {
  'use strict';

  function closest(el, sel) {
    while (el && el.nodeType === 1) {
      var m = el.matches || el.msMatchesSelector || el.webkitMatchesSelector;
      if (m && m.call(el, sel)) return el;
      el = el.parentNode;
    }
    return null;
  }

  function focusables() {
    var els = document.querySelectorAll('a[href], button, input, [tabindex]:not([tabindex="-1"])');
    var out = [];
    for (var i = 0; i < els.length; i++) {
      var r = els[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push({ el: els[i], r: r });
    }
    return out;
  }

  function center(r) { return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }

  function findNext(dir) {
    var active = document.activeElement;
    if (!active || active === document.body) return focusables()[0] ? focusables()[0].el : null;
    var ar = active.getBoundingClientRect();
    var ac = center(ar);
    var best = null, bestScore = Infinity;
    var all = focusables();
    var sideways = dir === 'left' || dir === 'right';
    for (var i = 0; i < all.length; i++) {
      if (all[i].el === active) continue;
      var r = all[i].r, c = center(r);
      var dx = c.x - ac.x, dy = c.y - ac.y;
      var inDir =
        (dir === 'left' && dx < -5) || (dir === 'right' && dx > 5) ||
        (dir === 'up' && dy < -5) || (dir === 'down' && dy > 5);
      if (!inDir) continue;
      // left/right stay on the current line: at the end of a shelf the focus
      // stops instead of jumping to whatever is nearest on another row
      if (sideways && !((c.y >= ar.top && c.y <= ar.bottom) || (ac.y >= r.top && ac.y <= r.bottom))) continue;
      var primary = sideways ? Math.abs(dx) : Math.abs(dy);
      var secondary = sideways ? Math.abs(dy) : Math.abs(dx);
      var score = primary + secondary * 2.5;
      if (score < bestScore) { bestScore = score; best = all[i].el; }
    }
    return best;
  }

  /* Bring the focused element on screen: instantly, and only when it is not
     fully visible already. Smooth-scrolling on every key press stutters on a TV
     stick, and a page that stays put while the focus moves is easier to follow. */
  function reveal(el) {
    if (!el || !el.scrollIntoView) return;
    var r = el.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    // a sticky header covers the top of the page
    var top = 0, bar = document.querySelector('.topbar, .playerbar');
    try {
      if (bar && window.getComputedStyle(bar).position === 'sticky') top = Math.max(0, bar.getBoundingClientRect().bottom);
    } catch (e) {}
    // inside a sideways-scrolling shelf the shelf's own edges clip the card
    var left = 0, right = vw, box = closest(el.parentNode, '.row, .cast');
    if (box) {
      var br = box.getBoundingClientRect();
      left = Math.max(left, br.left);
      right = Math.min(right, br.right);
    }
    if (r.top >= top + 4 && r.bottom <= vh - 4 && r.left >= left && r.right <= right) return;
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) { el.scrollIntoView(); }
  }
  function focusOn(el) {
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    reveal(el);
  }

  var keys = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };

  document.addEventListener('keydown', function (e) {
    var dir = keys[e.keyCode];
    if (!dir) return;
    var t = document.activeElement;
    // inside a text input left/right move the caret; they only leave the field
    // from its edge (so an empty search box is not a dead end on a remote)
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') && (dir === 'left' || dir === 'right')) {
      var pos = null;
      try { if (t.selectionStart === t.selectionEnd) pos = t.selectionStart; } catch (err) {}
      if (pos === null || pos === undefined) return;
      if (dir === 'left' ? pos > 0 : pos < (t.value || '').length) return;
    }
    var next = findNext(dir);
    if (next) {
      e.preventDefault();
      focusOn(next);
    }
  });

  // Back button on remotes (and Backspace outside inputs) -> history back
  document.addEventListener('keydown', function (e) {
    var isBack = e.keyCode === 461 /* LG */ || e.keyCode === 10009 /* Samsung */ ||
      (e.keyCode === 8 && document.activeElement && document.activeElement.tagName !== 'INPUT');
    // (history.length too: a page reached from the no-Referer player has an
    // empty document.referrer but still has somewhere to go back to)
    if (isBack && (document.referrer || history.length > 1)) {
      e.preventDefault();
      history.back();
    }
  });

  /* ---- episode groups: season / range tabs ---- */
  function showGroup(g) {
    var i, groups = document.querySelectorAll('.ep-group'), tabs = document.querySelectorAll('.ep-range');
    for (i = 0; i < groups.length; i++) groups[i].hidden = groups[i].getAttribute('data-g') !== String(g);
    for (i = 0; i < tabs.length; i++) {
      tabs[i].className = 'chip ep-range' + (tabs[i].getAttribute('data-g') === String(g) ? ' active' : '');
    }
  }

  /* ---- play links: the server and the subtitle language. The page arrives
     with the remembered server already in every link; picking another one
     stores it in a cookie and reloads, so the server renders the new links.
     The subtitle language is written into the links here as &sub=. ---- */
  var subCode = '';     // '' = untouched
  var SUBKEY = 'mpsub:' + location.pathname;
  var CHIPKEY = 'mpchip';   // "a server was just picked": refocus its chip

  function applyLinks() {
    if (!subCode) return;
    var links = document.querySelectorAll('a.ep-tile, a.btn.srv'), i, h;
    for (i = 0; i < links.length; i++) {
      h = links[i].getAttribute('href') || '';
      if (h.indexOf('/play?') !== 0) continue;
      links[i].setAttribute('href', h.replace(/&sub=[a-z]+/, '') + '&sub=' + subCode);
    }
  }
  function setPref(key) {
    var d = document.querySelector('.detail');
    var src = d && d.getAttribute('data-source');
    if (!src || !key) return;
    try {
      document.cookie = 'mpsrv_' + src + '=' + encodeURIComponent(key) + '; path=/; max-age=31536000; SameSite=Lax';
    } catch (e) {}
  }
  function markActive(sel, attr, val, cls) {
    var btns = document.querySelectorAll(sel);
    for (var i = 0; i < btns.length; i++) {
      btns[i].className = cls + (btns[i].getAttribute(attr) === val ? ' active' : '');
    }
  }

  document.addEventListener('click', function (e) {
    var tab = closest(e.target, '.ep-range');
    if (tab) { showGroup(tab.getAttribute('data-g')); return; }
    var srv = closest(e.target, '.srv-opt');
    if (srv) {
      if (srv.className.indexOf('active') !== -1) return;
      markActive('.srv-opt', 'data-srv', srv.getAttribute('data-srv'), 'chip srv-opt');
      setPref(srv.getAttribute('data-srv'));
      try { sessionStorage.setItem(CHIPKEY, location.pathname); } catch (err) {}
      location.reload();
      return;
    }
    var sub = closest(e.target, '.subs-pick');
    if (sub) {
      subCode = sub.getAttribute('data-sub');
      markActive('.subs-pick', 'data-sub', subCode, 'chip subs-pick');
      try { sessionStorage.setItem(SUBKEY, subCode); } catch (err) {}
      applyLinks();
    }
  });

  // the subtitle pick survives a trip to the player and back
  if (document.getElementById('sub-pick')) {
    try { subCode = sessionStorage.getItem(SUBKEY) || ''; } catch (e) { subCode = ''; }
    if (subCode) {
      markActive('.subs-pick', 'data-sub', subCode, 'chip subs-pick');
      applyLinks();
    }
  }

  /* ---- episode queue: when an episode is opened, remember every episode's
     link so the player can offer "next episode" (see player.js). Kept in
     viewing order, oldest first. ---- */
  function lastNum(s) { var m = String(s).match(/[0-9]+/g); return m ? parseInt(m[m.length - 1], 10) : NaN; }
  function buildQueue() {
    var tiles = document.querySelectorAll('a.ep-tile'), list = [], i;
    if (!tiles.length) return;
    for (i = 0; i < tiles.length; i++) {
      list.push({ h: tiles[i].getAttribute('href'), l: tiles[i].getAttribute('data-ep') || '' });
    }
    if (list.length > 1 && lastNum(list[0].l) > lastNum(list[list.length - 1].l)) list.reverse();
    try { sessionStorage.setItem('mpq', JSON.stringify({ back: location.pathname, list: list })); } catch (e) {}
  }

  /* ---- focus memory: coming back from a film or the player lands on the card
     or button that was opened, not at the top of the page ---- */
  var FKEY = 'mpf:' + location.pathname + location.search;
  document.addEventListener('click', function (e) {
    var a = closest(e.target, 'a');
    if (!a || !a.getAttribute('href')) return;
    notePath();
    if (a.getAttribute('data-srv')) setPref(a.getAttribute('data-srv'));
    if (a.getAttribute('data-i') !== null || a.getAttribute('data-epi') !== null) buildQueue();
    var href = a.getAttribute('href'), same = document.querySelectorAll('a[href]'), n = 0, i;
    for (i = 0; i < same.length; i++) {
      if (same[i].getAttribute('href') !== href) continue;
      if (same[i] === a) break;
      n++;
    }
    try { sessionStorage.setItem(FKEY, JSON.stringify({ h: href, n: n })); } catch (err) {}
  }, true);

  // The page we came from, kept in sessionStorage rather than read from
  // document.referrer: the TopFilmai player page sends no Referer at all.
  var prevPath = '';
  try { prevPath = sessionStorage.getItem('mpprev') || ''; } catch (e) {}
  function notePath() { try { sessionStorage.setItem('mpprev', location.pathname); } catch (e) {} }
  window.addEventListener('pagehide', notePath);

  function cameBack() {
    try {
      var nav = performance.getEntriesByType('navigation')[0];
      if (nav && nav.type === 'back_forward') return true;
    } catch (e) {}
    // arriving from a film/series page or a player = "coming back"
    return prevPath.indexOf('/t/') === 0 || prevPath.indexOf('/play') === 0 || prevPath.indexOf('/tv/play') === 0;
  }
  function restoreFocus() {
    // just switched the server: stay on the picker
    var chipFor = '';
    try { chipFor = sessionStorage.getItem(CHIPKEY) || ''; sessionStorage.removeItem(CHIPKEY); } catch (e) {}
    var chip = chipFor === location.pathname && document.querySelector('.srv-opt.active');
    if (chip) { focusOn(chip); return true; }
    if (document.body.className.indexOf('playerpage') !== -1 || !cameBack()) return false;
    var saved;
    try { saved = JSON.parse(sessionStorage.getItem(FKEY) || 'null'); } catch (e) { saved = null; }
    if (!saved || !saved.h) return false;
    var all = document.querySelectorAll('a[href]'), hit = null, n = 0, i;
    for (i = 0; i < all.length; i++) {
      if (all[i].getAttribute('href') !== saved.h) continue;
      hit = all[i];
      if (n++ === saved.n) break;
    }
    if (!hit) return false;
    var group = closest(hit, '.ep-group');
    if (group && group.hidden) showGroup(group.getAttribute('data-g'));
    focusOn(hit);
    return true;
  }

  /* ---- a clamped description (TV layout) opens on OK ---- */
  var desc = document.querySelector('.desc');
  if (desc && desc.scrollHeight > desc.clientHeight + 4) {
    var toggleDesc = function () {
      desc.className = desc.className.indexOf(' open') === -1 ? 'desc more open' : 'desc more';
    };
    desc.className = 'desc more';
    desc.tabIndex = 0;
    desc.addEventListener('click', toggleDesc);
    desc.addEventListener('keydown', function (e) {
      if (e.keyCode === 13 || e.keyCode === 32) { e.preventDefault(); toggleDesc(); }
    });
  }

  // initial focus so arrows work immediately: where the user left off, else
  // the thing most likely wanted on this page, else the first link
  function firstVisible(sel) {
    var els = document.querySelectorAll(sel);
    for (var i = 0; i < els.length; i++) {
      var r = els[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return els[i];
    }
    return null;
  }
  if (!restoreFocus() && (!document.activeElement || document.activeElement === document.body)) {
    var first = firstVisible('main [autofocus]') ||
      firstVisible('main .source-card.active') ||
      firstVisible('main .resume') ||
      firstVisible('main .play-main') ||
      firstVisible('main .ep-tile.is-next') ||
      firstVisible('main .ch') ||
      firstVisible('main .card') ||
      firstVisible('main a') ||
      firstVisible('.playerbar a, a[href]');
    if (first) focusOn(first);
  }

  // "Tęsti žiūrėti": the ✕ on a card removes that one title. Done in place
  // via fetch (the card disappears, the focus moves to its neighbour); falls
  // back to a normal POST + redirect.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.classList || !form.classList.contains('cont-rm') || !window.fetch) return;
    e.preventDefault();
    var item = closest(form, '.cont-item');
    fetch(form.action, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(new FormData(form)).toString()
    }).then(function (r) {
      if (!r.ok) throw new Error('remove failed');
      var row = item.parentNode;
      var near = item.nextElementSibling || item.previousElementSibling;
      row.removeChild(item);
      var target = near && near.querySelector('a.card');
      if (!target) {
        // that was the last one: the shelf and its heading go too
        var head = row.previousElementSibling;
        if (head && head.className.indexOf('section-title') !== -1) head.parentNode.removeChild(head);
        row.parentNode.removeChild(row);
        target = firstVisible('main .card') || firstVisible('main a');
      }
      if (target) focusOn(target);
    }).catch(function () { form.submit(); });
  });

  // Wishlist toggle: intercept the form submit and flip state in place via
  // fetch, so the page doesn't reload. Falls back to a normal POST + redirect
  // if fetch is unavailable or the request fails.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.classList || !form.classList.contains('wishlist-form') || !window.fetch) return;
    e.preventDefault();
    var btn = form.querySelector('.wishlist-btn');
    fetch(form.action, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(new FormData(form)).toString()
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (btn) btn.classList.toggle('active', !!data.inList);
      if (btn) btn.setAttribute('aria-pressed', data.inList ? 'true' : 'false');
    }).catch(function () { form.submit(); });
  });
})();
