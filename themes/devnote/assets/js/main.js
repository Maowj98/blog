(function () {
  var root = document.documentElement;
  var reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- 主题切换 ---------- */
  var themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) themeBtn.addEventListener('click', function () {
    var dark = root.dataset.theme === 'dark';
    if (dark) { delete root.dataset.theme; } else { root.dataset.theme = 'dark'; }
    try { localStorage.setItem('theme', dark ? 'light' : 'dark'); } catch (e) {}
  });

  /* ---------- 移动端菜单 ---------- */
  var navToggle = document.getElementById('nav-toggle');
  var nav = document.getElementById('site-nav');
  if (navToggle && nav) navToggle.addEventListener('click', function () { nav.classList.toggle('open'); });

  /* ---------- 离线搜索 ---------- */
  var searchBtn = document.getElementById('search-toggle');
  var panel = document.getElementById('search-panel');
  var input = document.getElementById('search-input');
  var results = document.getElementById('search-results');
  var index = null;

  function esc(s) { var d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }

  function loadIndex() {
    if (index) return Promise.resolve(index);
    return fetch(root.dataset.base + 'index.json')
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

  /* ---------- 阅读进度条 ---------- */
  var bar = document.getElementById('read-bar');
  if (bar && document.querySelector('.post-body')) {
    var ticking = false;
    var update = function () {
      ticking = false;
      var el = document.querySelector('.post-body');
      if (!el) return;
      var start = el.offsetTop;
      var h = el.offsetHeight - window.innerHeight + 120;
      var p = Math.min(1, Math.max(0, (window.scrollY - start + 80) / Math.max(h, 1)));
      bar.style.width = (p * 100).toFixed(2) + '%';
    };
    window.addEventListener('scroll', function () {
      if (!ticking) { ticking = true; requestAnimationFrame(update); }
    }, { passive: true });
    update();
  }

  /* ---------- 回到顶部 ---------- */
  var backtop = document.getElementById('backtop');
  if (backtop) {
    window.addEventListener('scroll', function () {
      backtop.classList.toggle('show', window.scrollY > 480);
    }, { passive: true });
    backtop.addEventListener('click', function () { window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' }); });
  }

  /* ---------- 卡片鼠标光斑 ---------- */
  var cards = document.querySelectorAll('.post-card, .sys-card');
  for (var i = 0; i < cards.length; i++) {
    cards[i].addEventListener('pointermove', function (e) {
      var r = this.getBoundingClientRect();
      this.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100).toFixed(1) + '%');
      this.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100).toFixed(1) + '%');
    });
  }

  /* ---------- 代码块复制按钮 ---------- */
  var pres = document.querySelectorAll('.post-body pre');
  for (var j = 0; j < pres.length; j++) {
    (function (pre) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'code-copy';
      btn.textContent = '复制';
      btn.addEventListener('click', function () {
        var text = pre.querySelector('code') ? pre.querySelector('code').innerText : pre.innerText;
        var done = function () {
          btn.textContent = '✓ 已复制';
          btn.classList.add('ok');
          setTimeout(function () { btn.textContent = '复制'; btn.classList.remove('ok'); }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
        } else { fallbackCopy(text); done(); }
      });
      pre.appendChild(btn);
    })(pres[j]);
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  /* ---------- TOC 滚动高亮 ---------- */
  var tocLinks = document.querySelectorAll('.post-toc nav a');
  if (tocLinks.length) {
    var map = {};
    var targets = [];
    for (var k = 0; k < tocLinks.length; k++) {
      var id = decodeURIComponent(tocLinks[k].getAttribute('href').split('#')[1] || '');
      var el = document.getElementById(id);
      if (el) { map[id] = tocLinks[k]; targets.push(el); }
    }
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          for (var m in map) map[m].classList.remove('active');
          var link = map[en.target.id];
          if (link) link.classList.add('active');
        }
      });
    }, { rootMargin: '-20% 0px -70% 0px' });
    targets.forEach(function (t) { spy.observe(t); });
  }

  /* ---------- 滚动入场动画 ---------- */
  if (!reduceMotion && 'IntersectionObserver' in window) {
    root.classList.add('js-anim');
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
      });
    }, { threshold: 0.06 });
    var items = document.querySelectorAll('.reveal, .post-card, .tl-item, .tl-year, .group, .sys-card');
    for (var n = 0; n < items.length; n++) {
      items[n].classList.add('reveal');
      items[n].style.transitionDelay = Math.min(n % 8, 6) * 55 + 'ms';
      io.observe(items[n]);
    }
  }

  /* ---------- 归档视图切换 ---------- */
  var vTime = document.getElementById('view-time');
  var vSys = document.getElementById('view-sys');
  var pTime = document.getElementById('pane-time');
  var pSys = document.getElementById('pane-sys');
  function switchView(on) {
    vTime.classList.toggle('on', on === 'time');
    vSys.classList.toggle('on', on === 'sys');
    pTime.hidden = on !== 'time';
    pSys.hidden = on !== 'sys';
    if (!pSys.hidden) {
      var pending = pSys.querySelectorAll('.reveal:not(.in)');
      for (var x = 0; x < pending.length; x++) pending[x].classList.add('in');
    }
  }
  if (vTime && vSys) {
    vTime.addEventListener('click', function () { switchView('time'); });
    vSys.addEventListener('click', function () { switchView('sys'); });
  }
})();
