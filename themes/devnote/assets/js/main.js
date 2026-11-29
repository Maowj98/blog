(function () {
  var root = document.documentElement;
  var themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) themeBtn.addEventListener('click', function () {
    var dark = root.dataset.theme === 'dark';
    if (dark) { delete root.dataset.theme; } else { root.dataset.theme = 'dark'; }
    try { localStorage.setItem('theme', dark ? 'light' : 'dark'); } catch (e) {}
  });

  var navToggle = document.getElementById('nav-toggle');
  var nav = document.getElementById('site-nav');
  if (navToggle && nav) navToggle.addEventListener('click', function () { nav.classList.toggle('open'); });

  var searchBtn = document.getElementById('search-toggle');
  var panel = document.getElementById('search-panel');
  var input = document.getElementById('search-input');
  var results = document.getElementById('search-results');
  var index = null;

  function esc(s) { var d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }

  function loadIndex() {
    if (index) return Promise.resolve(index);
    return fetch(document.documentElement.dataset.base + 'index.json')
      .then(function (r) { return r.json(); })
      .then(function (d) { index = d; return d; });
  }

  function search(q) {
    loadIndex().then(function (docs) {
      var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
      var hits = docs.map(function (doc) {
        var hay = ((doc.title || '') + ' ' + (doc.tags || []).join(' ') + ' ' + (doc.section || '') + ' ' + (doc.path || '') + ' ' + (doc.text || '')).toLowerCase();
        var score = 0;
        terms.forEach(function (t) {
          if ((doc.title || '').toLowerCase().indexOf(t) >= 0) score += 10;
          if ((doc.tags || []).join(' ').toLowerCase().indexOf(t) >= 0) score += 5;
          if (((doc.section || '') + ' ' + (doc.path || '')).toLowerCase().indexOf(t) >= 0) score += 6;
          if (hay.indexOf(t) >= 0) score += 1;
        });
        return { doc: doc, score: score };
      }).filter(function (h) { return h.score >= terms.length; })
        .sort(function (a, b) { return b.score - a.score; })
        .slice(0, 10);
      if (!hits.length) { results.innerHTML = '<div class="search-empty">没有找到匹配的文章：' + esc(q) + '</div>'; return; }
      results.innerHTML = hits.map(function (h) {
        var crumb = '';
        if (h.doc.section || h.doc.path) {
          crumb = '<div class="hit-crumb">' + esc(h.doc.section || '') + (h.doc.path ? ' / ' + esc(h.doc.path) : '') + '</div>';
        }
        return '<a href="' + h.doc.uri + '">' + crumb + '<div class="hit-title">' + esc(h.doc.title) + '</div><div class="hit-desc">' + esc(h.doc.summary || '') + '</div></a>';
      }).join('');
    });
  }

  if (searchBtn && panel && input) {
    searchBtn.addEventListener('click', function () {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) { input.focus(); searchBtn.setAttribute('aria-expanded', 'true'); }
    });
    var timer;
    input.addEventListener('input', function () {
      clearTimeout(timer);
      var v = input.value.trim();
      if (!v) { results.innerHTML = ''; return; }
      timer = setTimeout(function () { search(v); }, 200);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !panel.hidden) { panel.hidden = true; input.blur(); }
    });
  }
})();
