(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const fmtInt = (n) => Math.round(n).toLocaleString();
  const fmtHours = (h) => (h > 0 && h < 10 ? h.toLocaleString(undefined, { maximumFractionDigits: 1 }) : fmtInt(h));
  const shown = new Map();
  let money = (n) => `$${fmtInt(n)}`;

  /** Animate a number from its current value to `to`, and flash its card when it changes. */
  function animate(key, el, to, fmt) {
    const from = shown.has(key) ? shown.get(key) : null;
    shown.set(key, to);
    if (from === null || from === to || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.textContent = fmt(to);
      return;
    }
    const card = el.closest('.metric, .savings');
    card.classList.remove('bump');
    void card.offsetWidth; // restart the CSS animation
    card.classList.add('bump');
    const start = performance.now();
    const dur = 900;
    const step = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = fmt(from + (to - from) * eased);
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function render(m) {
    animate('hours', $('m-hours'), m.hoursSaved, fmtHours);
    animate('runs', $('m-runs'), m.recipeRuns, fmtInt);
    animate('people', $('m-people'), m.people, fmtInt);
    $('empty').hidden = m.recipeRuns > 0;
    renderRecipeCards(m);
    const when = new Date(m.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    $('footnote').textContent = m.recipeRuns > 0
      ? `Last change ${when}`
      : '';
  }

  function makeMoney(currency) {
    try {
      const compact = new Intl.NumberFormat(undefined, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 2 });
      const full = new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 });
      return (n) => (Math.abs(n) >= 10_000 ? compact : full).format(n);
    } catch {
      return (n) => `${fmtInt(n)} ${currency}`;
    }
  }

  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function renderRecipeCards(m) {
    const cards = m.recipeCards || [];
    $('savings').hidden = cards.length === 0;
    if (cards.length === 0) return;
    money = makeMoney(m.currency || 'USD');
    const showCost = m.hourlyRate > 0;
    const rate = `${money(m.hourlyRate)}/h`;
    $('rate-note').textContent = showCost ? `Manual effort avoided · $ at a blended ${rate}` : 'Manual effort avoided';

    const container = $('recipe-cards');
    const ids = new Set(cards.map((c) => c.id));
    for (const el of [...container.children]) if (!ids.has(el.dataset.id)) el.remove();
    for (const c of cards) {
      let el = container.querySelector(`[data-id="${c.id}"]`);
      if (!el) {
        el = document.createElement('article');
        el.className = 'savings';
        el.dataset.id = c.id;
        el.innerHTML = `
          <div class="savings-label"></div>
          <div class="savings-hours"><span class="v">–</span><span class="unit">h</span></div>
          <div class="savings-cost"></div>
          <div class="savings-range"></div>
          <div class="savings-formula"></div>
          <div class="savings-recipes"></div>`;
        container.appendChild(el);
      }
      const q = (sel) => el.querySelector(sel);
      const reposWord = c.countRepos === 'changed' ? 'repos changed' : 'repos';
      const p = c.perRepo;
      q('.savings-label').textContent = c.title;
      animate(`${c.id}:hours`, q('.savings-hours .v'), c.hours.medium, fmtInt);
      q('.savings-cost').hidden = !showCost;
      if (showCost) animate(`${c.id}:cost`, q('.savings-cost'), c.cost, (n) => money(n));
      q('.savings-range').innerHTML =
        `range <b>${fmtInt(c.hours.min)} h – ${fmtInt(c.hours.max)} h</b><span class="sep">|</span>` +
        `<b>${fmtInt(c.repos)}</b> ${reposWord} × ${fmtInt(p.min)}–${fmtInt(p.max)} h manual baseline`;
      q('.savings-formula').textContent =
        `hours = (${reposWord}) × manual h/repo (low ${p.min} · mid ${p.medium} · high ${p.max})` +
        (showCost ? `  |  $ = hours × ${rate}` : '');
      q('.savings-recipes').innerHTML = c.recipes.map((r) => `<code>${esc(r)}</code>`).join(' ');
    }
  }

  function setLive(state) {
    $('live').dataset.state = state;
    $('live-text').textContent = { live: 'Live', connecting: 'Connecting…', offline: 'Reconnecting…' }[state];
  }

  // Live updates over Server-Sent Events. EventSource reconnects on its own; if the
  // browser or a proxy doesn't support it, fall back to polling.
  let pollTimer = null;
  function poll() {
    fetch('/api/metrics', { cache: 'no-store' })
      .then((r) => r.json())
      .then((m) => { render(m); setLive('live'); })
      .catch(() => setLive('offline'))
      .finally(() => { pollTimer = setTimeout(poll, 10_000); });
  }

  if ('EventSource' in window) {
    const es = new EventSource('/api/metrics/stream');
    es.addEventListener('metrics', (e) => { render(JSON.parse(e.data)); setLive('live'); });
    es.onerror = () => {
      if (es.readyState !== EventSource.CLOSED) return setLive('connecting');
      setLive('offline');
      if (!pollTimer) poll(); // the stream gave up for good; keep the numbers fresh anyway
    };
    es.onopen = () => setLive('live');
  } else {
    poll();
  }
  setLive('connecting');
})();
