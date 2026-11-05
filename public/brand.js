// Applies branding from /api/config. Exposes window.siteConfig (a Promise) for page scripts.
window.siteConfig = fetch('/api/config')
  .then((r) => r.json())
  .catch(() => ({ branding: {}, limits: {} }))
  .then((config) => {
    const b = config.branding || {};
    const root = document.documentElement.style;
    if (b.primary) root.setProperty('--primary', b.primary);
    if (b.accent) root.setProperty('--accent', b.accent);
    if (b.success) root.setProperty('--success', b.success);
    const set = (id, v) => { const el = document.getElementById(id); if (el && v) el.textContent = v; };
    set('brand-company', b.company);
    set('brand-title', b.siteTitle);
    set('tagline', b.tagline);
    const logo = document.getElementById('brand-logo');
    if (logo && b.logoUrl) { logo.src = b.logoUrl; logo.hidden = false; }
    const page = document.body.dataset.page;
    document.title = `${b.company || 'Moderne'} · ${b.siteTitle || 'Workshop Telemetry'}${page ? ` · ${page}` : ''}`;
    return config;
  });
