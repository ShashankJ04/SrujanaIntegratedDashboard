/* ═══════════════════════════════════════════════════════════════════════════
   HUB.JS — Central Operations Hub
   Unified API client, SPA router, sidebar, search, utilities
   ═══════════════════════════════════════════════════════════════════════════ */

const Hub = (() => {
  // ── State ──────────────────────────────────────────────────────────────
  let currentSection = 'overview';
  let sidebarCollapsed = localStorage.getItem('hub_sidebar') === 'collapsed';
  let currentTheme = localStorage.getItem('hub_theme') || 'light';
  let navGen = 0;
  let sectionAbort = null;

  function saveBlobInApp(blob, fileName) {
    if (!window.OpsHubAndroid || typeof window.OpsHubAndroid.startSave !== "function") {
      return Promise.resolve(false);
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
        const name = fileName || "download.xlsx";
        const size = 48000;
        window.OpsHubAndroid.startSave(name);
        for (let i = 0; i < base64.length; i += size) {
          window.OpsHubAndroid.appendSave(base64.slice(i, i + size));
        }
        window.OpsHubAndroid.finishSave();
        resolve(true);
      };
      reader.onerror = () => reject(reader.error || new Error("Could not read the file"));
      reader.readAsDataURL(blob);
    });
  }

  // ── API Client ─────────────────────────────────────────────────────────
  const api = {
    async fetch(path, options = {}) {
      const timeoutMs = options.timeoutMs == null ? 45000 : options.timeoutMs;
      const { timeoutMs: _timeoutMs, headers: extraHeaders, ...rest } = options;
      const headers = { ...(extraHeaders || {}) };
      const method = String(rest.method || 'GET').toUpperCase();
      if (rest.body != null && method !== 'GET' && method !== 'HEAD') {
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json';
        }
      }
      const ctrl = new AbortController();
      const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      let res;
      try {
        res = await fetch(path, {
          credentials: 'same-origin',
          ...rest,
          headers,
          signal: rest.signal || ctrl.signal,
        });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          throw new Error('Request timed out');
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (res.status === 401) {
        const next = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
        window.location.replace(`/login?next=${next}`);
        throw new Error('Session expired');
      }
      if (res.status === 403) {
        let msg = 'Access denied';
        try {
          const j = await res.json();
          msg = j.message || j.error || msg;
        } catch { /* ignore */ }
        throw new Error(msg);
      }
      if (!res.ok) {
        let msg;
        try {
          const j = await res.json();
          msg = j.message || j.error;
        } catch { msg = res.statusText; }
        throw new Error(msg || `Error ${res.status}`);
      }
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('json')) return res;
      const text = await res.text();
      return JSON.parse(text);
    },
    get(path)         { return this.fetch(path); },
    post(path, body)  { return this.fetch(path, { method: 'POST', body: JSON.stringify(body) }); },
    patch(path, body) { return this.fetch(path, { method: 'PATCH', body: JSON.stringify(body) }); },
    put(path, body)   { return this.fetch(path, { method: 'PUT', body: JSON.stringify(body) }); },
    del(path)         { return this.fetch(path, { method: 'DELETE' }); },
    async postForm(path, formData) {
      const res = await fetch(path, { method: 'POST', credentials: 'same-origin', body: formData });
      if (res.status === 401) {
        const next = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
        window.location.replace(`/login?next=${next}`);
        throw new Error('Session expired');
      }
      if (!res.ok) { let m; try { m = (await res.json()).message; } catch { m = res.statusText; } throw new Error(m || `Error ${res.status}`); }
      return res.json();
    },
    async download(path, body, fileName) {
      const res = await fetch(path, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        credentials: 'same-origin',
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 401) {
        const next = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
        window.location.replace(`/login?next=${next}`);
        throw new Error('Session expired');
      }
      if (res.status === 403) {
        let msg = 'Access denied';
        try {
          const j = await res.json();
          msg = j.message || j.error || msg;
        } catch { /* ignore */ }
        throw new Error(msg);
      }
      if (!res.ok) throw new Error(`Download error: ${res.status}`);
      const blob = await res.blob();
      if (await saveBlobInApp(blob, fileName)) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fileName || 'download.xlsx';
      document.body.appendChild(a); a.click();
      setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
    },
    // Legacy ApiClient compatibility
    buildQuery(params) {
      const sp = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => { if (v != null && v !== '') sp.set(k, String(v)); });
      return sp.toString();
    },
    buildExportUrl(params) { return `/api/export?${this.buildQuery(params)}`; },
    getDashboardRows(p)   { return this.get(`/api/dashboard-rows?${this.buildQuery(p)}`); },
    refreshDashboard()    { return this.post('/api/dashboard-refresh'); },
    updateBufferConfig(pn, q) { return this.put(`/api/buffer-config/${encodeURIComponent(pn)}`, { buffer_qty: q }); },
    getReportSummary(month, year, precise) {
      const params = new URLSearchParams();
      if (month != null && year != null) {
        params.set('month', String(month));
        params.set('year', String(year));
      }
      if (precise) params.set('precise', '1');
      const qs = params.toString();
      return this.get('/api/reports/summary' + (qs ? '?' + qs : ''));
    },
    getProductionVsReq(l) { return this.get(`/api/reports/production-vs-requirement?limit=${l || 15}`); },
    getCompletionBuckets(){ return this.get('/api/reports/completion-buckets'); },
    getTopShortfalls(l)   { return this.get(`/api/reports/top-shortfalls?limit=${l || 20}`); },
    getPendingTreemap(l)  { return this.get(`/api/reports/pending-treemap?limit=${l || 40}`); },
    getRmChartData(l, weeks) {
      const q = new URLSearchParams({ limit: String(l || 20) });
      if (weeks === false || weeks === 0 || weeks === '0') q.set('weeks', '0');
      return this.get(`/api/dashboard/rm-charts?${q}`);
    },
    getDailyProdVsTarget(){ return this.get('/api/dashboard/daily-production-vs-target'); },
  };

  // ── Utilities ──────────────────────────────────────────────────────────
  const utils = {
    formatIndian(n) {
      if (n == null || isNaN(n)) return '0';
      n = Math.round(Number(n));
      const neg = n < 0; const abs = Math.abs(n); const s = String(abs);
      if (s.length <= 3) return (neg ? '-' : '') + s;
      const last3 = s.slice(-3); let rest = s.slice(0, -3);
      const parts = [];
      while (rest.length > 2) { parts.unshift(rest.slice(-2)); rest = rest.slice(0, -2); }
      if (rest) parts.unshift(rest);
      return (neg ? '-' : '') + parts.join(',') + ',' + last3;
    },
    formatCompact(n) {
      if (n == null || isNaN(n)) return '0';
      n = Number(n); const abs = Math.abs(n); const neg = n < 0 ? '-' : '';
      if (abs >= 1_00_00_000) return neg + (abs / 1_00_00_000).toFixed(1).replace(/\.0$/, '') + 'Cr';
      if (abs >= 1_00_000)    return neg + (abs / 1_00_000).toFixed(1).replace(/\.0$/, '') + 'L';
      if (abs >= 1_000)       return neg + (abs / 1_000).toFixed(1).replace(/\.0$/, '') + 'K';
      return neg + String(Math.round(abs));
    },
    snackbar(msg, typeOrDur = 4000, durOverride) {
      const types = ['error', 'warning', 'success', 'info'];
      let type = '';
      let dur = 4000;
      if (typeof typeOrDur === 'string' && types.includes(typeOrDur)) {
        type = typeOrDur;
        dur = type === 'error' || type === 'warning' ? 8000 : 4000;
      } else if (typeof typeOrDur === 'number') {
        dur = typeOrDur;
      }
      if (typeof durOverride === 'number') dur = durOverride;

      if (window.PhoneUI && PhoneUI.isPhone()) {
        const text = String(msg || '');
        const looksOk = !type && /\b(saved|updated|added|deleted|created|posted|completed|confirmed|submitted|successfully)\b/i.test(text) &&
          !/\b(fail|failed|error|could not|cannot|unable|invalid|not)\b/i.test(text);
        const tone = type === 'success' || looksOk ? 'ok' : type === 'info' ? 'info' : 'err';
        PhoneUI.toast(msg, { tone, duration: tone === 'ok' ? 2500 : dur });
        return;
      }

      let el = document.getElementById('ti-snackbar');
      if (!el) {
        el = document.createElement('div');
        el.id = 'ti-snackbar';
        el.className = 'ti-snackbar';
        document.body.appendChild(el);
      }
      el.textContent = msg;
      el.className = 'ti-snackbar t-toast show' + (type ? ` ti-snackbar--${type}` : '');
      el.classList.add('is-open');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('show', 'is-open'), dur);
    },
    varianceChip(val, opts = {}) {
      const r = Math.round(val * 100) / 100;
      const el = document.createElement('span');
      el.className = 'ti-chip ';
      if (r === 0) { el.className += 'ti-chip-neutral'; el.textContent = '0'; }
      else if (r > 0) {
        el.className += opts.invert ? 'ti-chip-danger' : 'ti-chip-success';
        el.innerHTML = '▲ ' + (opts.fmt ? Math.abs(r).toFixed(2) : this.formatIndian(Math.abs(r)));
      } else {
        el.className += opts.invert ? 'ti-chip-success' : 'ti-chip-danger';
        el.innerHTML = '▼ ' + (opts.fmt ? Math.abs(r).toFixed(2) : this.formatIndian(Math.abs(r)));
      }
      return el;
    },
    $(sel) { return document.querySelector(sel); },
    $$(sel) { return document.querySelectorAll(sel); },
  };

  // ── SPA Router ─────────────────────────────────────────────────────
  /** Hub RM Variance section — off while under development; set true to restore nav + deep links */
  const RM_VARIANCE_HUB_ENABLED = false;

  const SECTIONS = {
    overview:    { title: 'Overview',        icon: '📊', glyph: 'grid' },
    production:  { title: 'Production',      icon: '🏭', glyph: 'factory' },
    inventory:   { title: 'Inventory',       icon: '📦', glyph: 'boxes' },
    maintenance: { title: 'Maintenance',     icon: '🔧', glyph: 'wrench' },
    'rm-variance':{ title: 'RM Variance',    icon: '📈', glyph: 'trending-up' },
    'rm-correction':{ title: 'RM Correction', icon: '✏️', glyph: 'pencil' },
    bom:         { title: 'RM & BOM',        icon: '🧩', glyph: 'calculator' },
    'rm-calculator': { title: 'RM Calculator', icon: '⚖️', glyph: 'calculator' },
    dpr:         { title: 'Daily Production Review', icon: '📝', glyph: 'clipboard' },
    'dispatch-calendar': { title: 'Dispatch Calendar', icon: '📅', glyph: 'truck' },
    'production-calendar': { title: 'Production Calendar', icon: '⏱️', glyph: 'calendar' },
    'machine-planning': { title: 'Machine Planning', icon: '⚒️', glyph: 'layers' },
    'production-scheduler': { title: 'Production Scheduler', icon: '🗓️', glyph: 'calendar-check' },
    'laser-welding': { title: 'Laser Welding', icon: '⚡', glyph: 'zap' },
    reports:     { title: 'Reports',         icon: '📋', glyph: 'file-text' },
    'reports-manage': { title: 'Report management', icon: '🗂️', glyph: 'sliders' },
    admin:       { title: 'Administration',  icon: '⚙️', glyph: 'shield' },
  };

  function phoneMark(glyph, emoji) {
    return (window.PhoneUI && PhoneUI.isPhone()) ? PhoneUI.icon(glyph, { size: 20 }) : emoji;
  }
  let ACCESS = new Set();
  let PLUS_ACCESS = new Set();

  function loadAccessSets() {
    const raw = (window.CURRENT_PERMISSIONS && window.CURRENT_PERMISSIONS.access) || [];
    ACCESS = new Set(raw);
    /* Legacy RBAC stored "reports" — server maps to rept; mirror here if the payload still has the old key */
    if (ACCESS.has('reports')) ACCESS.add('rept');
    PLUS_ACCESS = new Set((window.CURRENT_PERMISSIONS && window.CURRENT_PERMISSIONS.plusAccess) || []);
  }

  loadAccessSets();

  function canAccessSection(section) {
    if (section === 'overview') return true;
    if (section === 'admin') return Number(window.CURRENT_USER?.userId || 0) === 43;
    if (section === 'production') return ACCESS.has('production');
    if (section === 'dpr') return ACCESS.has('rept');
    if (section === 'weighing') return !!(window.SF_PERMS && window.SF_PERMS.weighing);
    if (section === 'outward') return !!(window.SF_PERMS && window.SF_PERMS.outward);
    if (section === 'inward') return !!(window.SF_PERMS && window.SF_PERMS.inward);
    if (section === 'dispatch-calendar') return ACCESS.has('rept');
    if (section === 'production-calendar') return ACCESS.has('rept');
    if (section === 'machine-planning') return ACCESS.has('rept');
    if (section === 'production-scheduler') return ACCESS.has('scdl');
    if (section === 'laser-welding') return ACCESS.has('lw');
    if (section === 'inventory') return ACCESS.has('rept');
    if (section === 'bom' || section === 'rm-calculator') return ACCESS.has('rept');
    if (section === 'rm-variance') return RM_VARIANCE_HUB_ENABLED && ACCESS.has('rm_variance');
    if (section === 'rm-correction') return ACCESS.has('rm_correction') || ACCESS.has('rm_variance');
    if (section === 'reports') return ACCESS.has('rept');
    if (section === 'reports-manage') return PLUS_ACCESS.has('rept_plus');
    if (section === 'maintenance') {
      return ACCESS.has('tools') || ACCESS.has('preventive_maintenance') || ACCESS.has('life_report');
    }
    return true;
  }

  function getDefaultSection() {
    const order = ['overview', 'production', 'maintenance', 'reports', 'admin'];
    return order.find(canAccessSection) || 'overview';
  }

  function applyNavVisibility() {
    utils.$$('.ti-nav-link[data-section]').forEach(link => {
      const section = link.dataset.section;
      const navItem = link.closest('.ti-nav-item');
      if (!section || !navItem) return;
      const allowed = canAccessSection(section);
      navItem.style.display = allowed ? '' : 'none';
      navItem.hidden = !allowed;
      link.setAttribute('aria-hidden', allowed ? 'false' : 'true');
      if (!allowed) link.classList.remove('active');
    });
    utils.$$('.m-tabbar__link[data-section]').forEach(link => {
      const allowed = canAccessSection(link.dataset.section);
      link.hidden = !allowed;
      link.style.display = allowed ? '' : 'none';
      link.setAttribute('aria-hidden', allowed ? 'false' : 'true');
      if (!allowed) link.classList.remove('active');
    });
    const hubScan = document.getElementById('m-hub-scan');
    if (hubScan) {
      const showScan = !!window.DPR_EDIT_ALLOWED || !!(window.SF_PERMS && window.SF_PERMS.track);
      hubScan.hidden = !showScan;
      hubScan.setAttribute('aria-hidden', showScan ? 'false' : 'true');
    }
  }

  window.__hubApplyNav = function () {
    loadAccessSets();
    applyNavVisibility();
  };

  function getReportIdFromLocation() {
    return new URLSearchParams(window.location.search).get('report');
  }

  function highlightReportInTree(reportId) {
    document.querySelectorAll('.ti-nav-report').forEach((el) => {
      el.classList.toggle('ti-nav-report--active', Boolean(reportId && el.dataset.reportId === String(reportId)));
    });
  }

  function expandReportGroupForReportId(reportId) {
    if (reportId == null || reportId === '') return;
    const rid = String(reportId);
    document.querySelectorAll('.ti-nav-report').forEach(el => {
      if (el.dataset.reportId !== rid) return;
      const group = el.closest('.ti-nav-tree-group');
      const ul = el.closest('.ti-nav-tree-reports');
      if (!ul) return;
      ul.hidden = false;
      if (group) group.setAttribute('data-open', 'true');
      const head = group
        ? group.querySelector('.ti-nav-tree-group-head')
        : ul.previousElementSibling;
      if (head && head.classList.contains('ti-nav-tree-group-head')) {
        head.setAttribute('aria-expanded', 'true');
        const chev = head.querySelector('.ti-nav-tree-group-chev');
        if (chev) chev.textContent = '▾';
      }
    });
  }

  let reportsFlyoutHideTimer = null;

  function hideReportsFlyoutImmediate() {
    clearTimeout(reportsFlyoutHideTimer);
    reportsFlyoutHideTimer = null;
    const flyout = document.getElementById('ti-reports-flyout');
    if (!flyout) return;
    flyout.classList.remove('is-visible');
    flyout.hidden = true;
    flyout.setAttribute('aria-hidden', 'true');
  }

  function positionReportsFlyout() {
    const wrap = document.getElementById('ti-nav-reports-wrap');
    const flyout = document.getElementById('ti-reports-flyout');
    if (!wrap || !flyout) return;
    const r = wrap.getBoundingClientRect();
    const gap = 6;
    flyout.style.top = `${Math.max(8, r.top)}px`;
    flyout.style.left = `${r.right + gap}px`;
    requestAnimationFrame(() => {
      const fr = flyout.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = parseFloat(flyout.style.left) || 0;
      let top = parseFloat(flyout.style.top) || 0;
      if (fr.right > vw - 8) {
        left = Math.max(8, r.left - fr.width - gap);
        flyout.style.left = `${left}px`;
      }
      if (fr.bottom > vh - 8) {
        top = Math.max(8, vh - fr.height - 8);
        flyout.style.top = `${top}px`;
      }
    });
  }

  function showReportsFlyout() {
    const sidebar = utils.$('.ti-sidebar');
    const flyout = document.getElementById('ti-reports-flyout');
    if (!sidebar || !flyout) return;
    if (!sidebar.classList.contains('collapsed')) return;
    if (window.innerWidth <= 768) return;
    clearTimeout(reportsFlyoutHideTimer);
    reportsFlyoutHideTimer = null;
    positionReportsFlyout();
    flyout.hidden = false;
    flyout.setAttribute('aria-hidden', 'false');
    flyout.classList.add('is-visible');
  }

  function scheduleHideReportsFlyout() {
    clearTimeout(reportsFlyoutHideTimer);
    reportsFlyoutHideTimer = setTimeout(() => hideReportsFlyoutImmediate(), 180);
  }

  function initReportsFlyoutHover() {
    const wrap = document.getElementById('ti-nav-reports-wrap');
    const flyout = document.getElementById('ti-reports-flyout');
    if (!wrap || !flyout) return;

    wrap.addEventListener('mouseenter', () => {
      if (utils.$('.ti-sidebar')?.classList.contains('collapsed')) showReportsFlyout();
    });
    wrap.addEventListener('mouseleave', scheduleHideReportsFlyout);
    flyout.addEventListener('mouseenter', () => {
      clearTimeout(reportsFlyoutHideTimer);
    });
    flyout.addEventListener('mouseleave', scheduleHideReportsFlyout);

    const reposition = () => {
      if (flyout.classList.contains('is-visible')) positionReportsFlyout();
    };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
  }

  function buildReportGroupElement(g, reports) {
    const groupLi = document.createElement('li');
    groupLi.className = 'ti-nav-tree-group t-acc';
    groupLi.setAttribute('data-open', 'false');

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'ti-nav-tree-group-head t-acc-head';
    head.setAttribute('aria-expanded', 'false');
    const chev = document.createElement('span');
    chev.className = 'ti-nav-tree-group-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = '▸';
    const flip = document.createElement('span');
    flip.className = 't-acc-chevron';
    flip.setAttribute('aria-hidden', 'true');
    flip.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 6.5L8 10.5L12 6.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const title = document.createElement('span');
    title.className = 'ti-nav-tree-group-title';
    title.textContent = g.name;
    const countEl = document.createElement('span');
    countEl.className = 'ti-nav-tree-group-count';
    countEl.textContent = String(reports.length);
    head.appendChild(chev);
    head.appendChild(flip);
    head.appendChild(title);
    head.appendChild(countEl);

    const ul = document.createElement('ul');
    ul.className = 'ti-nav-tree-reports';
    ul.hidden = true;

    head.addEventListener('click', () => {
      const open = head.getAttribute('aria-expanded') !== 'true';
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      groupLi.setAttribute('data-open', open ? 'true' : 'false');
      ul.hidden = !open;
      chev.textContent = open ? '▾' : '▸';
    });

    reports.forEach(r => {
      const rli = document.createElement('li');
      rli.className = 'ti-nav-report';
      rli.dataset.reportId = r.id;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ti-nav-report-btn';
      btn.textContent = r.name;
      btn.title = r.name;
      btn.addEventListener('click', e => {
        e.preventDefault();
        hideReportsFlyoutImmediate();
        navigate('reports', { reportId: r.id });
      });
      rli.appendChild(btn);
      ul.appendChild(rli);
    });

    const panel = document.createElement('div');
    panel.className = 't-acc-panel';
    const inner = document.createElement('div');
    inner.className = 't-acc-panel-inner';
    inner.appendChild(ul);
    panel.appendChild(inner);
    groupLi.appendChild(head);
    groupLi.appendChild(panel);
    return groupLi;
  }

  function expandReportsNav(open) {
    const tree = document.getElementById('ti-nav-reports-tree');
    const chev = document.getElementById('ti-nav-reports-chevron');
    const wrap = document.getElementById('ti-nav-reports-wrap');
    if (!tree) return;
    if (wrap) wrap.setAttribute('data-open', open ? 'true' : 'false');
    tree.hidden = !open;
    if (chev) {
      chev.setAttribute('aria-expanded', open ? 'true' : 'false');
      const glyph = chev.querySelector('.ti-nav-chevron-glyph');
      if (glyph) glyph.textContent = open ? '▾' : '▸';
      else chev.textContent = open ? '▾' : '▸';
    }
  }

  function updateNavActive(section) {
    utils.$$('.ti-nav-link[data-section]').forEach(link => {
      link.classList.toggle('active', link.dataset.section === section);
    });
    const more = document.getElementById('m-tabbar-more');
    if (more) {
      const primary = section === 'overview' || section === 'production' || section === 'inventory' || section === 'maintenance';
      const drawerOpen = !!utils.$('.ti-sidebar')?.classList.contains('mobile-open');
      more.classList.toggle('active', drawerOpen || !primary);
    }
    if (section !== 'reports') {
      highlightReportInTree(null);
    }
  }

  const REPORTS_CATALOG_KEY = 'hub.reportsCatalog.v1';

  function readReportsCatalogCache() {
    try {
      const raw = sessionStorage.getItem(REPORTS_CATALOG_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.hash !== 'string' || !Array.isArray(parsed.groups)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function writeReportsCatalogCache(payload) {
    try {
      sessionStorage.setItem(REPORTS_CATALOG_KEY, JSON.stringify({
        hash: payload.hash,
        groups: payload.groups || [],
      }));
    } catch {
      /* sessionStorage can be full or blocked */
    }
  }

  function findCachedReport(reportId) {
    const id = String(reportId || '');
    if (!id) return null;
    const cached = readReportsCatalogCache();
    if (!cached) return null;
    for (const group of cached.groups) {
      const hit = (group.reports || []).find((report) => String(report.id) === id);
      if (hit) return hit;
    }
    return null;
  }

  async function ensureReportsCatalog() {
    const cached = readReportsCatalogCache();
    let hash = '';
    try {
      const rev = await api.get('/api/reports/revision');
      hash = rev && rev.hash ? String(rev.hash) : '';
    } catch {
      hash = '';
    }
    if (hash && cached && cached.hash === hash) return cached.groups;
    const catalog = await api.get('/api/reports/catalog?pinnedOnly=1');
    writeReportsCatalogCache(catalog || {});
    return (catalog && catalog.groups) || [];
  }

  let reportsTreeStarted = false;
  async function loadReportsSidebarTree() {
    const tree = document.getElementById('ti-nav-reports-tree');
    const flyoutInner = document.getElementById('ti-reports-flyout-inner');
    if (!tree && !flyoutInner) return;
    try {
      const groups = await ensureReportsCatalog();
      const bundles = [];
      for (const g of (groups || [])) {
        const reports = g.reports || [];
        if (reports.length) bundles.push({ g, reports });
      }
      const fill = (container) => {
        if (!container) return;
        container.innerHTML = '';
        for (const { g, reports } of bundles) {
          container.appendChild(buildReportGroupElement(g, reports));
        }
      };
      fill(tree);
      fill(flyoutInner);
      const rid = getReportIdFromLocation();
      highlightReportInTree(rid);
      expandReportGroupForReportId(rid);
      updateNavActive(currentSection);
      if (typeof window.__hubReportsRefreshPicker === 'function') window.__hubReportsRefreshPicker();
    } catch (err) {
      console.error('Reports nav tree:', err);
    }
  }

  function setSectionTitle(text, sectionKey) {
    const t = String(text || '');
    const key = sectionKey || currentSection;
    const glyph = (key && SECTIONS[key] && SECTIONS[key].glyph) || 'grid';
    utils.$$('.ti-section-title').forEach((el) => {
      const label = el.querySelector('.ti-section-title__text');
      const use = el.querySelector('.m-appbar-ico use');
      if (label) {
        label.textContent = t;
        if (use) use.setAttribute('href', '#i-' + glyph);
      } else {
        el.textContent = t;
      }
    });
  }

  function parsePeriod(month, year) {
    const m = Number(month);
    const y = Number(year);
    if (m >= 1 && m <= 12 && y >= 1900 && y <= 2100) return { month: m, year: y };
    return null;
  }

  function getPeriodFromLocation() {
    const params = new URLSearchParams(window.location.search);
    return parsePeriod(params.get('month'), params.get('year'));
  }

  function appendPeriodToUrl(url, opts = {}) {
    const period = parsePeriod(opts.month, opts.year);
    if (!period) return url;
    return `${url}&month=${encodeURIComponent(period.month)}&year=${encodeURIComponent(period.year)}`;
  }

  function periodStateFields(opts = {}) {
    const period = parsePeriod(opts.month, opts.year);
    if (!period) return {};
    return { month: period.month, year: period.year };
  }

  function unmountSection(name) {
    const reg = window.HubSectionRegistry && window.HubSectionRegistry[name];
    if (reg && typeof reg.unmount === 'function') {
      try { reg.unmount(); } catch (err) { console.error(err); }
    }
  }

  function ensureLazyScript(section) {
    const src = window.HUB_LAZY_SRC && window.HUB_LAZY_SRC[section];
    if (!src) return Promise.resolve();
    if (document.querySelector(`script[data-hub-lazy="${section}"]`)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.dataset.hubLazy = section;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`Failed to load ${section}`));
      document.body.appendChild(s);
    });
  }

  async function navigate(section, opts = {}) {
    if (section === 'rm-calculator') {
      return navigate('bom', { ...opts, bomTab: opts.bomTab || 'rm' });
    }
    if (!SECTIONS[section]) section = 'overview';
    if (section === 'component-stock') section = 'overview';
    if (!canAccessSection(section)) section = getDefaultSection();
    if (section !== 'dpr') document.body.classList.remove('dpr-fullscreen-mode');
    const skipHistory = opts.skipHistory === true;

    let reportId = null;
    if (section === 'reports') {
      if ('reportId' in opts) {
        reportId = opts.reportId == null || opts.reportId === '' ? null : String(opts.reportId);
      } else {
        const r = getReportIdFromLocation();
        reportId = r ? String(r) : null;
      }
    }

    const contentEl = utils.$('#hub-content');
    const fastReports =
      currentSection === 'reports' &&
      section === 'reports' &&
      contentEl?.querySelector('#section-reports') &&
      'reportId' in opts &&
      !opts.forceReload;

    if (fastReports) {
      currentSection = section;
      if (!skipHistory) {
        let url = '/app?section=reports';
        if (reportId) url += '&report=' + encodeURIComponent(reportId);
        if (opts.rowFilter) url += '&rowFilter=' + encodeURIComponent(opts.rowFilter);
        url = appendPeriodToUrl(url, opts);
        history.pushState({
          section: 'reports',
          reportId: reportId || undefined,
          rowFilter: opts.rowFilter || undefined,
          ...periodStateFields(opts),
        }, '', url);
      }
      if (window.__hubReportsOpenReport) {
        await window.__hubReportsOpenReport(reportId || null);
      }
      updateNavActive(section);
      highlightReportInTree(reportId);
      expandReportGroupForReportId(reportId);
      expandReportsNav(true);
      setSectionTitle(SECTIONS[section].title, section);
      if (isMobileViewport()) setDrawer('');
      return;
    }

    if (currentSection !== section) unmountSection(currentSection);
    currentSection = section;

    if (!skipHistory) {
      let url = section === 'overview' ? '/app' : `/app?section=${encodeURIComponent(section)}`;
      if (section === 'reports' && reportId) {
        url += '&report=' + encodeURIComponent(reportId);
      }
      if (section === 'bom') {
        const bomTab = opts.bomTab || new URLSearchParams(window.location.search).get('bomTab');
        if (bomTab === 'sets' || bomTab === 'rm') {
          url += '&bomTab=' + encodeURIComponent(bomTab);
        }
      }
      if ((section === 'inventory' || section === 'dispatch-calendar' || section === 'reports') && opts.rowFilter) {
        url += '&rowFilter=' + encodeURIComponent(opts.rowFilter);
      }
      url = appendPeriodToUrl(url, opts);
      const st = {
        section,
        reportId: section === 'reports' ? (reportId || undefined) : undefined,
        rowFilter:
          section === 'inventory' || section === 'dispatch-calendar' || section === 'reports'
            ? (opts.rowFilter || undefined)
            : undefined,
        ...periodStateFields(opts),
      };
      const cur = window.location.pathname + window.location.search;
      if (cur === url) {
        history.replaceState(st, '', url);
      } else {
        history.pushState(st, '', url);
      }
    }

    updateNavActive(section);
    setSectionTitle(SECTIONS[section].title, section);
    if (isMobileViewport()) {
      setDrawer('');
      document.documentElement.classList.remove('m-appbar-visible');
    }

    if (section === 'reports') expandReportsNav(true);

    const content = utils.$('#hub-content');
    if (!content) return;
    const myGen = ++navGen;

    try {
      await ensureLazyScript(section);
      const res = await fetchSectionHtml(section);
      if (myGen !== navGen) return;
      if (res.status === 401) {
        const next = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
        window.location.replace(`/login?next=${next}`);
        return;
      }
      if (!res.ok) throw new Error(`Failed to load section: ${res.status}`);
      const html = await res.text();
      if (myGen !== navGen) return;
      const applyHtml = () => { content.innerHTML = html; setSectionFlags(section); };
      if (isMobileViewport() && document.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        await document.startViewTransition(applyHtml).updateCallbackDone.catch(applyHtml);
      } else {
        applyHtml();
      }

      content.querySelectorAll('script').forEach(oldScript => {
        const newScript = document.createElement('script');
        if (oldScript.src) { newScript.src = oldScript.src; }
        else { newScript.textContent = oldScript.textContent; }
        oldScript.replaceWith(newScript);
      });

      const reg = window.HubSectionRegistry && window.HubSectionRegistry[section];
      if (reg && typeof reg.mount === 'function') {
        await reg.mount(content);
      } else {
        if (section === 'machine-planning' && typeof window.MachinePlanningPage?.init === 'function') {
          window.MachinePlanningPage.init();
        }
        if (section === 'production-scheduler' && typeof window.ProductionSchedulerPage?.init === 'function') {
          window.ProductionSchedulerPage.init();
        }
        if (section === 'laser-welding' && typeof window.LaserWeldingPage?.init === 'function') {
          window.LaserWeldingPage.init();
        }
      }

      if (section === 'reports') {
        const rid = getReportIdFromLocation();
        highlightReportInTree(rid);
        expandReportGroupForReportId(rid);
      }
      document.body.dispatchEvent(new Event('hub:section-ready'));
      if (isMobileViewport() && window.PhoneUI) {
        content.querySelectorAll('.m-prod-list, .m-dpr-list, .m-tool-list, #calPhoneList, #dprPhoneList, #rmcPhoneList, #prodPhoneList, #invPhoneList, #mpPhoneList').forEach(list => {
          if (list.children.length) PhoneUI.stagger(list);
        });
      }
    } catch (err) {
      if (myGen !== navGen) return;
      console.error(err);
      const raw = err && err.message ? err.message : `Failed to load ${SECTIONS[section]?.title || section}`;
      setSectionFlags('');
      if (window.PhoneUI && PhoneUI.isPhone()) {
        content.innerHTML = PhoneUI.errorHtml(raw);
      } else {
        const detail = String(raw).replace(/[&<>"']/g, (ch) => ({
          '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[ch]));
        content.innerHTML = `<div class="ti-empty"><div class="ti-empty-icon">⚠️</div><div class="ti-empty-text">${detail}</div></div>`;
      }
    }

  }

  // ── Sidebar ────────────────────────────────────────────────────────
  function toggleSidebar() {
    const sidebar = utils.$('.ti-sidebar');
    if (!sidebar) return;
    sidebarCollapsed = !sidebarCollapsed;
    sidebar.classList.toggle('collapsed', sidebarCollapsed);
    localStorage.setItem('hub_sidebar', sidebarCollapsed ? 'collapsed' : 'expanded');
    if (!sidebarCollapsed) hideReportsFlyoutImmediate();
  }

  function isMobileViewport() {
    return document.documentElement.hasAttribute('data-phone');
  }

  function setDrawer(name) {
    const next = name || '';
    if (next) document.body.dataset.drawer = next;
    else delete document.body.dataset.drawer;
    const sb = utils.$('.ti-sidebar');
    const overlay = utils.$('.ti-mobile-overlay');
    if (next === 'nav') {
      sb?.classList.add('mobile-open');
      sb?.classList.remove('collapsed');
      sb?.removeAttribute('inert');
      overlay?.classList.add('open');
      // Phones hide the Reports tree in More, so building it there only slows the sheet's slide.
      if (!reportsTreeStarted && !isMobileViewport()) {
        reportsTreeStarted = true;
        loadReportsSidebarTree();
      }
    } else {
      sb?.classList.remove('mobile-open');
      overlay?.classList.remove('open');
      if (isMobileViewport()) sb?.setAttribute('inert', '');
      else sb?.removeAttribute('inert');
      if (!isMobileViewport() && localStorage.getItem('hub_sidebar') === 'collapsed') {
        sb?.classList.add('collapsed');
      }
    }
    if (next !== 'search') utils.$('.ti-cmdpal-overlay')?.classList.remove('open');
    const moreBtn = document.getElementById('m-tabbar-more');
    if (moreBtn) moreBtn.setAttribute('aria-expanded', next === 'nav' ? 'true' : 'false');
    updateNavActive(currentSection);
  }

  function closeMobileSidebar() { setDrawer(''); }
  function openMobileSidebar() { setDrawer('nav'); }

  /* Which section is in #hub-content, as html[data-hub-section] and two LW classes.
     The CSS reads these instead of html:has(#section-…): with :has() at the root, every
     DOM change re-checked the whole page (40–50 ms per layout on a phone, measured).
     Set in the same DOM update that swaps the section markup. */
  function setSectionFlags(section) {
    const root = document.documentElement;
    if (section) root.dataset.hubSection = section;
    else delete root.dataset.hubSection;
    const lw = section === 'laser-welding' ? document.getElementById('lw-root') : null;
    root.classList.toggle('hub-lw-work', !!(lw && lw.classList.contains('is-lw-work')));
    root.classList.toggle('hub-lw-reports', !!(lw && lw.classList.contains('is-lw-reports')));
  }

  const SECTION_FETCH_TIMEOUT_MS = 20000;

  function sectionLoadingHtml() {
    return '<div class="ti-loading"><div class="ti-spinner"></div></div>';
  }

  async function fetchSectionHtml(section) {
    if (sectionAbort) {
      try { sectionAbort.abort(); } catch (e) { /* ignore */ }
    }
    const ctrl = new AbortController();
    sectionAbort = ctrl;
    const timer = setTimeout(() => ctrl.abort(), SECTION_FETCH_TIMEOUT_MS);
    try {
      return await fetch(`/app/section/${section}`, {
        credentials: 'same-origin',
        signal: ctrl.signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(
          `Section took too long to load (${Math.round(SECTION_FETCH_TIMEOUT_MS / 1000)}s timeout)`
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Sidebar status LED (PM tool health) ───────────────────────────
  async function updatePulseBar() {
    const bar = utils.$('.ti-pulse-bar');
    if (!bar) return;
    try {
      const pmData = await api.get('/api/pm/status?threshold=80&mode=above');
      if (Array.isArray(pmData)) {
        const critical = pmData.filter(d => d.pmPercentage >= 100).length;
        const warning = pmData.filter(d => d.pmPercentage >= 80 && d.pmPercentage < 100).length;
        if (critical > 0) bar.className = 'ti-pulse-bar critical';
        else if (warning > 0) bar.className = 'ti-pulse-bar warning';
        else bar.className = 'ti-pulse-bar';
      }
    } catch (err) { /* silent */ }
  }

  // ── Command Palette (Ctrl+K) ──────────────────────────────────────
  function initCmdPal() {
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        toggleCmdPal();
      }
      if (e.key === 'Escape') {
        closeCmdPal();
        if (window.matchMedia('(max-width: 768px)').matches) closeMobileSidebar();
      }
    });

    const overlay = utils.$('.ti-cmdpal-overlay');
    if (overlay) overlay.addEventListener('click', e => { if (e.target === overlay) closeCmdPal(); });

    const input = utils.$('.ti-cmdpal-input');
    if (input) input.addEventListener('input', () => filterCmdPal(input.value));
  }

  function toggleCmdPal() {
    const overlay = utils.$('.ti-cmdpal-overlay');
    if (!overlay) return;
    const isOpen = overlay.classList.contains('open');
    if (isOpen) { closeCmdPal(); } else { openCmdPal(); }
  }

  function openCmdPal() {
    const overlay = utils.$('.ti-cmdpal-overlay');
    if (!overlay) return;
    overlay.classList.add('open');
    if (isMobileViewport()) setDrawer('search');
    const input = utils.$('.ti-cmdpal-input');
    if (input) { input.value = ''; input.focus(); }
    renderCmdPalItems('');
  }

  function closeCmdPal() {
    const overlay = utils.$('.ti-cmdpal-overlay');
    overlay?.classList.remove('open');
    if (document.body.dataset.drawer === 'search') setDrawer('');
  }


  function renderCmdPalItems(query) {
    const container = utils.$('.ti-cmdpal-results');
    if (!container) return;

    const items = Object.entries(SECTIONS)
      .filter(([key]) => canAccessSection(key))
      .map(([key, info]) => ({
      key, label: info.title, icon: phoneMark(info.glyph, info.icon), type: 'section'
      }));

    const q = query.toLowerCase();
    const filtered = q ? items.filter(i => i.label.toLowerCase().includes(q)) : items;

    container.innerHTML = filtered.map(i => `
      <div class="ti-cmdpal-item" data-action="section" data-key="${i.key}">
        <span class="ti-cmdpal-item-icon">${i.icon}</span>
        <span class="ti-cmdpal-item-label">${i.label}</span>
        <span class="ti-cmdpal-item-hint">Navigate</span>
      </div>
    `).join('') || '<div class="ti-placeholder">No results</div>';

    container.querySelectorAll('.ti-cmdpal-item').forEach(el => {
      el.addEventListener('click', () => {
        navigate(el.dataset.key);
        closeCmdPal();
      });
    });
  }

  async function filterCmdPal(query) { 
    if (query.length < 1) {
      renderCmdPalItems(query);
      return;
    }
    
    // Global search fetch
    const container = utils.$('.ti-cmdpal-results');
    if (!container) return;
    
    try {
      const results = await api.get(`/api/search/global?q=${encodeURIComponent(query)}`);
      if (results.length === 0) {
        container.innerHTML = '<div class="ti-placeholder">No global results found</div>';
        return;
      }
      
      const iconByType = {
        Part: phoneMark('factory', '🏭'),
        Tag: phoneMark('package', '📦'),
        Order: phoneMark('file-text', '🧾'),
        Report: phoneMark('file-text', '📋'),
        'DPR Machine': phoneMark('wrench', '🛠️'),
        'DPR Part': phoneMark('clipboard', '📝'),
      };

      container.innerHTML = results.map(i => `
        <div class="ti-cmdpal-item" data-type="${i.type}" data-link="${i.link}">
          <span class="ti-cmdpal-item-icon">${iconByType[i.type] || phoneMark('sliders', '⚙️')}</span>
          <span class="ti-cmdpal-item-label">${i.label}</span>
          <span class="ti-cmdpal-item-hint">${i.type}</span>
        </div>
      `).join('');

      container.querySelectorAll('.ti-cmdpal-item').forEach(el => {
        el.addEventListener('click', () => {
          if (el.dataset.link.startsWith('/app')) {
            const url = new URL(el.dataset.link, window.location.origin);
            const section = url.searchParams.get('section') || 'overview';
            const reportId = url.searchParams.get('report');
            if (section === 'reports' && reportId) {
              const rowFilter = url.searchParams.get('rowFilter');
              const period = parsePeriod(url.searchParams.get('month'), url.searchParams.get('year'));
              navigate('reports', {
                reportId,
                rowFilter: rowFilter || undefined,
                forceReload: true,
                month: period?.month,
                year: period?.year,
              });
            } else {
              const rowFilter = url.searchParams.get('rowFilter');
              const period = parsePeriod(url.searchParams.get('month'), url.searchParams.get('year'));
              navigate(section, {
                rowFilter: rowFilter || undefined,
                month: period?.month,
                year: period?.year,
              });
            }
          } else {
            window.location.href = el.dataset.link;
          }
          closeCmdPal();
        });
      });
    } catch (err) {
      console.error('Global search failed:', err);
    }
  }

  const PHONE_SKINS = [
    { id: 'light', label: 'Day' },
    { id: 'floorboard', label: 'Floorboard' },
  ];

  function normalizePhoneSkin(id) {
    if (id === 'night' || id === 'kyoto') return 'floorboard';
    return id;
  }

  function applyPhoneSkin(id) {
    const skin = PHONE_SKINS.find((item) => item.id === normalizePhoneSkin(id)) || PHONE_SKINS[1];
    document.documentElement.dataset.mSkin = skin.id;
    localStorage.setItem('hub_phone_skin', skin.id);
    document.querySelectorAll('#m-skin-head [data-skin]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.skin === skin.id);
      btn.setAttribute('aria-pressed', btn.dataset.skin === skin.id ? 'true' : 'false');
    });
  }

  function initPhoneSkins() {
    const saved = normalizePhoneSkin(localStorage.getItem('hub_phone_skin'));
    applyPhoneSkin(saved || 'floorboard');
    document.getElementById('m-skin-head')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-skin]');
      if (!btn) return;
      event.preventDefault();
      applyPhoneSkin(btn.dataset.skin);
    });
  }

  // ── Init ────────────────────────────────────────────────────────────
  function init() {
    // After login_redirect.html, drop a clean history entry so Back skips login.
    try {
      if (sessionStorage.getItem('hub_just_logged_in') === '1') {
        sessionStorage.removeItem('hub_just_logged_in');
        history.replaceState(history.state, '', location.href);
      }
    } catch (_) { /* ignore */ }

    // Sidebar collapse state
    const sidebar = utils.$('.ti-sidebar');
    if (sidebar && sidebarCollapsed) sidebar.classList.add('collapsed');

    applyNavVisibility();
    initPhoneSkins();

    // Nav click handlers
    utils.$$('.ti-nav-link[data-section]').forEach(link => {
      link.addEventListener('click', e => {
        const section = link.dataset.section;
        // Shop-floor routes leave the hub SPA.
        if (section === 'weighing') {
          e.preventDefault();
          window.location.assign(link.getAttribute('href') || '/weighing');
          return;
        }
        if (section === 'outward' || section === 'inward') {
          e.preventDefault();
          window.location.assign(link.getAttribute('href') || '/' + section);
          return;
        }
        e.preventDefault();
        navigate(section);
      });
    });

    const chev = document.getElementById('ti-nav-reports-chevron');
    const tree = document.getElementById('ti-nav-reports-tree');
    if (chev && tree) {
      chev.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const wrap = document.getElementById('ti-nav-reports-wrap');
        const open = wrap?.getAttribute('data-open') === 'true';
        expandReportsNav(!open);
      });
    }
    initReportsFlyoutHover();
    if (!isMobileViewport()) {
      reportsTreeStarted = true;
      loadReportsSidebarTree();
    }

    utils.$('.ti-collapse-btn')?.addEventListener('click', toggleSidebar);

    if (isMobileViewport()) utils.$('.ti-sidebar')?.setAttribute('inert', '');

    utils.$('.ti-sidebar-mobile-toggle')?.addEventListener('click', () => {
      if (document.body.dataset.drawer === 'nav') setDrawer('');
      else setDrawer('nav');
    });
    utils.$('.ti-mobile-overlay')?.addEventListener('click', () => setDrawer(''));
    document.getElementById('m-tabbar-more')?.addEventListener('click', () => {
      if (document.body.dataset.drawer === 'nav') setDrawer('');
      else setDrawer('nav');
    });

    window.addEventListener('resize', () => {
      if (!isMobileViewport()) setDrawer('');
      else if (document.body.dataset.drawer !== 'nav') {
        utils.$('.ti-sidebar')?.setAttribute('inert', '');
      }
    });

    // Search trigger
    utils.$('.ti-search-trigger')?.addEventListener('click', openCmdPal);

    // Command palette
    initCmdPal();

    window.addEventListener('popstate', () => {
      const params = new URLSearchParams(window.location.search);
      const rowFilter = params.get('rowFilter');
      const section = getInitialSection();
      const period = getPeriodFromLocation();
      const opts = {
        skipHistory: true,
        rowFilter: rowFilter || undefined,
        month: period?.month,
        year: period?.year,
      };
      if (section === 'reports') {
        const reportId = params.get('report');
        if (reportId) opts.reportId = reportId;
      }
      navigate(section, opts);
    });

    // Initial section
    const initParams = new URLSearchParams(window.location.search);
    const initRowFilter = initParams.get('rowFilter');
    const initPeriod = getPeriodFromLocation();
    const section = getInitialSection();
    navigate(section, {
      rowFilter: initRowFilter || undefined,
      month: initPeriod?.month,
      year: initPeriod?.year,
    });

    // Sidebar PM status LED
    updatePulseBar();
    setInterval(updatePulseBar, 60000); // every 60s

    // Theme toggle
    initTheme();
  }

  function initTheme() {
    applyTheme(currentTheme);
    const btn = utils.$('#theme-toggle');
    if (btn) btn.addEventListener('click', () => {
      currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('hub_theme', currentTheme);
      applyTheme(currentTheme);
    });
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const btn = utils.$('#theme-toggle');
    if (btn) btn.textContent = theme === 'dark' ? '\u2600\uFE0F' : '\uD83C\uDF19';
    // Re-render any visible Plotly charts with the new text color
    if (typeof HubCharts !== 'undefined' && HubCharts.recolor) HubCharts.recolor(theme);
  }

  function getInitialSection() {
    const params = new URLSearchParams(window.location.search);
    let requested = params.get('section') || 'overview';
    if (requested === 'component-stock') requested = 'overview';
    return canAccessSection(requested) ? requested : getDefaultSection();
  }

  // ── Public API ─────────────────────────────────────────────────────
  document.addEventListener('DOMContentLoaded', init);

  return {
    api,
    utils,
    navigate,
    getPeriodFromLocation,
    updatePulseBar,
    SECTIONS,
    getTheme: () => currentTheme,
    refreshReportsNav: loadReportsSidebarTree,
    reportsCatalog: {
      ensure: ensureReportsCatalog,
      find: findCachedReport,
    },
  };
})();

window.Hub = Hub;
window.HubRefreshReportsNav = Hub.refreshReportsNav;

// ── Legacy Compatibility Layer ─────────────────────────────────────────
// These globals ensure existing table.js, pagination.js, etc. work unchanged
const ApiClient = Hub.api;
const apiFetch  = (p, o) => Hub.api.fetch(p, o);
window.apiFetch = apiFetch;
const apiPost   = (p, b) => Hub.api.post(p, b);
const apiPatch  = (p, b) => Hub.api.patch(p, b);
const apiPut    = (p, b) => Hub.api.put(p, b);
const apiDelete = (p) => Hub.api.del(p);
const apiPostForm = (p, f) => Hub.api.postForm(p, f);
const apiDownload = (p, b, f) => Hub.api.download(p, b, f);
const apiDownloadGet = (p, f) => Hub.api.download(p, null, f);
const formatIndianNumber = Hub.utils.formatIndian;
const formatIndianCompact = Hub.utils.formatCompact;
const showSnackbar = Hub.utils.snackbar;
const createVarianceChip = (v, o) => Hub.utils.varianceChip(v, { invert: o?.invertColors, fmt: o?.format });
