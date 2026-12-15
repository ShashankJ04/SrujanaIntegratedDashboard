/* Phone-only UI helpers (max-width 768px). Desktop never runs the DOM changes here. */
const PhoneUI = (() => {
  const phoneMq = window.matchMedia('(max-width: 768px)');
  const motionMq = window.matchMedia('(prefers-reduced-motion: reduce)');

  const isPhone = () => phoneMq.matches;
  const reducedMotion = () => motionMq.matches;

  function icon(name, opts = {}) {
    const size = opts.size || 20;
    const cls = ['m-ico', `m-ico--${size}`, opts.cls || ''].join(' ').trim();
    return `<svg class="${cls}" aria-hidden="true" focusable="false"><use href="#i-${name}"></use></svg>`;
  }

  const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ── List entrance: first 8 cards rise in 40ms apart; the rest appear at once ──
  function stagger(list, selector = ':scope > *', max = 8) {
    if (!list || !isPhone() || reducedMotion()) return;
    const items = [...list.querySelectorAll(selector)].slice(0, max);
    items.forEach((el, i) => {
      el.classList.remove('m-enter');
      el.style.setProperty('--m-i', i);
    });
    void list.offsetWidth;
    items.forEach((el) => el.classList.add('m-enter'));
  }

  // `items` must already be filtered and sorted; this only slices what is shown.
  function paged(list, items, toHtml, step = 50) {
    if (!list) return;
    let shown = 0;
    const next = () => {
      const old = list.querySelector(':scope > .m-page-more');
      if (old) old.remove();
      const batch = items.slice(shown, shown + step);
      list.insertAdjacentHTML('beforeend', batch.map(toHtml).join(''));
      shown += batch.length;
      if (shown < items.length) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'm-page-more';
        btn.innerHTML = icon('chevron-down', { size: 16 }) + 'Show ' + Math.min(step, items.length - shown) + ' more' +
          '<span>' + shown.toLocaleString('en-IN') + ' of ' + items.length.toLocaleString('en-IN') + '</span>';
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const from = list.children.length;
          next();
          stagger(list, ':scope > :nth-child(n+' + from + '):not(.m-page-more)');
        });
        list.appendChild(btn);
      }
    };
    const first = !list._mPaged;
    list._mPaged = true;
    list.innerHTML = '';
    next();
    if (first) stagger(list, ':scope > :not(.m-page-more)');
  }

  // ── Loading, empty, and error states ──
  function skeletonHtml(count = 3) {
    const card =
      '<div class="m-skel-card" aria-hidden="true">' +
      '<div class="m-skel-head"><span class="m-skel m-skel--title"></span><span class="m-skel m-skel--chip"></span></div>' +
      '<span class="m-skel m-skel--line"></span>' +
      '<div class="m-skel-row"><span class="m-skel"></span><span class="m-skel"></span><span class="m-skel"></span></div>' +
      '</div>';
    return '<div class="m-skel-list" role="status" aria-label="Loading">' + card.repeat(count) + '</div>';
  }

  function skeleton(el, count = 3) {
    if (!el) return;
    el.hidden = false;
    el.innerHTML = skeletonHtml(count);
  }

  function pendingCounts(ids) {
    if (!isPhone()) return;
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.textContent = '-';
    });
  }

  function emptyHtml(message, opts = {}) {
    const action = opts.action
      ? '<button type="button" class="m-empty__action"' + (opts.actionAttr ? ' ' + opts.actionAttr : '') + '>' + escHtml(opts.action) + '</button>'
      : '';
    return '<div class="m-empty">' + icon(opts.icon || 'inbox', { size: 40 }) + '<p>' + escHtml(message) + '</p>' + action + '</div>';
  }

  function errorHtml(message, retryKey) {
    return '<div class="m-empty m-empty--error" role="alert">' + icon('alert-circle', { size: 40 }) +
      '<p>' + escHtml(message) + '</p>' +
      '<button type="button" class="m-empty__action" data-retry="' + escHtml(retryKey || '') + '">' +
      icon('refresh', { size: 16 }) + 'Retry</button></div>';
  }

  // ── Card action row: up to three labeled line icons; destructive goes in Details ──
  function actions(list) {
    return (list || []).filter(Boolean).slice(0, 3).map((a) =>
      '<button type="button" class="m-act' + (a.tone ? ' m-act--' + a.tone : '') + (a.cls ? ' ' + a.cls : '') + '"' +
      (a.attrs ? ' ' + a.attrs : '') + (a.disabled ? ' disabled' : '') +
      (a.title ? ' title="' + escHtml(a.title) + '"' : '') + '>' +
      icon(a.icon, { size: 20 }) + '<span>' + escHtml(a.label) + '</span></button>'
    ).join('');
  }

  function dangerHtml(label, attrs) {
    return '<div class="m-card-danger"><button type="button" class="m-act m-act--danger"' + (attrs ? ' ' + attrs : '') + '>' +
      icon('trash', { size: 16 }) + '<span>' + escHtml(label) + '</span></button></div>';
  }

  function detailsBtnHtml(open, attrs, cls) {
    return '<button type="button" class="m-more-btn' + (cls ? ' ' + cls : '') + '"' + (attrs ? ' ' + attrs : ' data-more') +
      ' aria-expanded="' + (open ? 'true' : 'false') + '"><span>Details</span>' +
      icon('chevron-down', { size: 16, cls: 'm-more-chev' }) + '</button>';
  }

  // ── Shared debounce for phone list filters ──
  function debounce(fn, ms = 250) {
    let t = 0;
    const wrapped = (...args) => {
      clearTimeout(t);
      t = window.setTimeout(() => fn(...args), ms);
    };
    wrapped.cancel = () => clearTimeout(t);
    return wrapped;
  }

  // ── Keyboard inset + sheet scroll lock ──
  function kbInsetPx() {
    const vv = window.visualViewport;
    if (!vv) return 0;
    return Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  }

  function scrollFieldAboveKeyboard(el) {
    if (!el || !el.getBoundingClientRect) return;
    const scroller =
      el.closest('.ti-modal-body, .m-sheet__body, .mdpr-sheet-card, .m-sheet__panel') ||
      el.closest('.ti-modal, .m-sheet, .mdpr-sheet');
    const vv = window.visualViewport;
    const visibleBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const pad = 28;
    const run = () => {
      const rect = el.getBoundingClientRect();
      if (rect.bottom <= visibleBottom - pad && rect.top >= (vv ? vv.offsetTop : 0) + 8) return;
      if (scroller && scroller.scrollHeight > scroller.clientHeight) {
        const sRect = scroller.getBoundingClientRect();
        const comfort = Math.min(100, Math.max(48, sRect.height * 0.22));
        const next = scroller.scrollTop + (rect.top - sRect.top) - comfort;
        scroller.scrollTo({
          top: Math.max(0, next),
          behavior: reducedMotion() ? 'auto' : 'smooth',
        });
        return;
      }
      try {
        el.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
      } catch (_) { /* ignore */ }
    };
    requestAnimationFrame(() => requestAnimationFrame(run));
  }

  function applyKeyboardInset() {
    const inset = isPhone() ? kbInsetPx() : 0;
    document.documentElement.style.setProperty('--m-kb-inset', inset + 'px');
    document.body.classList.toggle('m-kb-open', inset > 72);
    if (!inset) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body) return;
    if (!focused.closest?.('.m-sheet, .ti-modal-overlay.open, .mdpr-sheet')) return;
    if (focused.matches?.('input, textarea, select, [contenteditable="true"]')) {
      scrollFieldAboveKeyboard(focused);
    }
  }

  let kbBound = false;
  function bindKeyboardInset() {
    if (!isPhone() || kbBound) {
      applyKeyboardInset();
      return;
    }
    kbBound = true;
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('resize', applyKeyboardInset);
      vv.addEventListener('scroll', applyKeyboardInset);
    }
    window.addEventListener('resize', applyKeyboardInset);
    window.addEventListener('focusin', applyKeyboardInset);
    applyKeyboardInset();
  }

  function unbindKeyboardInset() {
    if (!kbBound) {
      document.documentElement.style.setProperty('--m-kb-inset', '0px');
      document.body.classList.remove('m-kb-open');
      return;
    }
    kbBound = false;
    const vv = window.visualViewport;
    if (vv) {
      vv.removeEventListener('resize', applyKeyboardInset);
      vv.removeEventListener('scroll', applyKeyboardInset);
    }
    window.removeEventListener('resize', applyKeyboardInset);
    window.removeEventListener('focusin', applyKeyboardInset);
    document.documentElement.style.setProperty('--m-kb-inset', '0px');
    document.body.classList.remove('m-kb-open');
  }

  function anySheetOpen() {
    return !!(
      document.querySelector('.m-sheet:not([hidden]):not(.dpr-hidden)') ||
      document.querySelector('.ti-modal-overlay.open') ||
      document.querySelector('.mdpr-sheet:not([hidden])')
    );
  }

  function setSheetOpen(open) {
    const on = !!open || anySheetOpen();
    document.body.classList.toggle('m-sheet-open', on);
    if (!on) {
      document.documentElement.style.overflow = '';
      unbindKeyboardInset();
      return;
    }
    document.documentElement.style.overflow = 'hidden';
    bindKeyboardInset();
  }

  function openSheetEl(el, opts = {}) {
    if (!el) return;
    el.hidden = false;
    el.classList.remove('dpr-hidden', 'is-closing');
    el.classList.add('is-open');
    setSheetOpen(true);
    // Shop-floor pages: the phone's Back button closes the sheet (opts.onBack = the sheet's own X).
    if (window.SFNav && el.id) {
      window.SFNav.overlay.open(el.id, opts.onBack || (() => closeSheetEl(el)));
    }
    if (opts.haptic !== false && isPhone() && navigator.vibrate && !reducedMotion()) {
      navigator.vibrate(8);
    }
    const panel = el.querySelector('.m-sheet__panel, .mdpr-sheet-card, .ti-modal');
    if (panel && !reducedMotion()) {
      panel.style.animation = 'none';
      void panel.offsetWidth;
      panel.style.animation = '';
    }
  }

  function closeSheetEl(el) {
    if (!el) return;
    if (window.SFNav && el.id) window.SFNav.overlay.close(el.id);
    const finish = () => {
      el.hidden = true;
      el.classList.add('dpr-hidden');
      el.classList.remove('is-open', 'is-closing');
      if (!anySheetOpen()) setSheetOpen(false);
      else document.body.classList.add('m-sheet-open');
    };
    if (!isPhone() || reducedMotion() || el.hidden) {
      finish();
      return;
    }
    el.classList.add('is-closing');
    const panel = el.querySelector('.m-sheet__panel, .mdpr-sheet-card, .ti-modal');
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      if (panel) panel.removeEventListener('animationend', onEnd);
      // Opened again while it was closing: leave it open.
      if (el.classList.contains('is-closing')) finish();
    };
    // Only the panel's own exit ends the close: an animation inside it bubbles animationend too.
    const onEnd = (e) => {
      if (e.target === panel) end();
    };
    if (panel) {
      panel.addEventListener('animationend', onEnd);
      window.setTimeout(end, 320);
    } else {
      end();
    }
  }

  // ── Confirm sheet: replaces window.confirm on Android WebView ──
  let confirmEl = null;
  let confirmPending = null;

  /** Promise-based confirm. opts: string | { title?, message, okLabel?, cancelLabel?, danger? } */
  function confirm(opts) {
    const o = typeof opts === 'string' ? { message: opts } : opts || {};
    const title = o.title || 'Confirm';
    const message = o.message || '';
    const okLabel = o.okLabel || 'OK';
    const cancelLabel = o.cancelLabel || 'Cancel';
    const danger = !!o.danger;

    return new Promise((resolve) => {
      if (confirmPending) {
        const prev = confirmPending;
        confirmPending = null;
        prev(false);
      }
      confirmPending = resolve;

      if (!confirmEl) {
        confirmEl = document.createElement('div');
        confirmEl.id = 'm-confirm-sheet';
        confirmEl.className = 'm-sheet dpr-hidden';
        confirmEl.hidden = true;
        document.body.appendChild(confirmEl);
      }

      const okCls = 'm-sheet-btn' + (danger ? ' m-sheet-btn--danger' : ' m-sheet-cta');
      confirmEl.innerHTML =
        '<button type="button" class="m-sheet__backdrop" data-m-confirm-cancel aria-label="Cancel"></button>' +
        '<div class="m-sheet__panel m-sheet__panel--compact" role="dialog" aria-modal="true" aria-labelledby="m-confirm-title" aria-describedby="m-confirm-msg">' +
        '<div class="m-sheet__grab" aria-hidden="true"></div>' +
        '<h3 id="m-confirm-title" class="m-sheet__head-solo">' + escHtml(title) + '</h3>' +
        (message
          ? '<p id="m-confirm-msg" class="m-sheet__copy">' + escHtml(message) + '</p>'
          : '<p id="m-confirm-msg" class="m-sheet__copy" hidden></p>') +
        '<div class="m-sheet__foot m-sheet__foot--split">' +
        '<button type="button" class="m-sheet-btn" data-m-confirm-cancel>' + escHtml(cancelLabel) + '</button>' +
        '<button type="button" class="' + okCls + '" data-m-confirm-ok>' + escHtml(okLabel) + '</button>' +
        '</div></div>';

      const settle = (ok) => {
        if (!confirmPending) {
          closeSheetEl(confirmEl);
          return;
        }
        const pending = confirmPending;
        confirmPending = null;
        closeSheetEl(confirmEl);
        pending(!!ok);
      };

      confirmEl.querySelectorAll('[data-m-confirm-cancel]').forEach((btn) => {
        btn.addEventListener('click', () => settle(false));
      });
      confirmEl.querySelector('[data-m-confirm-ok]')?.addEventListener('click', () => settle(true));

      openSheetEl(confirmEl, { onBack: () => settle(false) });
      window.setTimeout(() => confirmEl.querySelector('[data-m-confirm-ok]')?.focus({ preventScroll: true }), 60);
    });
  }

  // ── Bottom-sheet dialogs: x close in every .ti-modal header ──
  function closeModal(overlay) {
    if (overlay._mClose) return overlay._mClose();
    const footBtns = [...overlay.querySelectorAll('.ti-modal-footer button')];
    const dismiss = footBtns.find((b) => /^(cancel|close|no)\b/i.test(b.textContent.trim()));
    if (dismiss) dismiss.click();
    else {
      overlay.classList.remove('open');
      if (!anySheetOpen()) setSheetOpen(false);
    }
  }

  function enhanceModal(overlay) {
    if (overlay.dataset.mSheet) return;
    const header = overlay.querySelector('.ti-modal-header');
    if (!header) return;
    overlay.dataset.mSheet = '1';
    if (header.querySelector('.m-modal-x, .m-sheet-x, [aria-label="Close"]')) return;
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'm-sheet-x m-modal-x m-phone-only';
    x.setAttribute('aria-label', 'Close');
    x.innerHTML = icon('x', { size: 20 });
    x.addEventListener('click', () => closeModal(overlay));
    header.appendChild(x);
  }

  // ── Sort: an inline strip of sort buttons becomes "Sort: X" + a bottom sheet ──
  const SORT_GROUPS = '#calSortMenu';

  // items: [{ label, icon?, tone?, selected?, onPick }]. `selected` (true/false) shows a trailing check.
  function sheet(title, items) {
    const overlay = document.createElement('div');
    overlay.className = 'ti-modal-overlay m-sort-overlay';
    overlay.innerHTML =
      '<div class="ti-modal" role="dialog" aria-modal="true" aria-label="' + escHtml(title) + '">' +
      '<div class="ti-modal-header"><h3>' + escHtml(title) + '</h3></div>' +
      '<div class="ti-modal-body"><div class="m-sort-opts">' +
      items.map((it, i) => {
        const pick = typeof it.selected === 'boolean';
        const cls = 'm-sort-opt' + (it.selected ? ' is-on' : '') + (it.tone ? ' m-sort-opt--' + it.tone : '');
        return '<button type="button" class="' + cls + '"' + (pick ? ' aria-pressed="' + it.selected + '"' : '') + ' data-i="' + i + '">' +
          (it.icon ? icon(it.icon, { size: 20, cls: 'm-sort-opt__lead' }) : '') +
          '<span>' + escHtml(it.label) + '</span>' + (pick ? icon('check', { size: 20 }) : '') + '</button>';
      }).join('') +
      '</div></div></div>';
    document.body.appendChild(overlay);
    enhanceModal(overlay);

    const onKey = (e) => { if (e.key === 'Escape') close(); };
    function close() {
      document.removeEventListener('keydown', onKey);
      overlay.classList.remove('open');
      if (window.SFNav) window.SFNav.overlay.close('m-pick-sheet');
      if (!anySheetOpen()) setSheetOpen(false);
      setTimeout(() => overlay.remove(), 300);
    }
    overlay._mClose = close;
    // Shop-floor pages: the phone's Back button closes the picker.
    if (window.SFNav) window.SFNav.overlay.open('m-pick-sheet', close);
    // Ignore the opening gesture's leftover click on the backdrop (common when
    // callers open from pointerdown). Option picks still work immediately.
    const openedAt = performance.now();
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        if (performance.now() - openedAt < 350) return;
        return close();
      }
      const opt = e.target.closest('.m-sort-opt');
      if (!opt) return;
      const it = items[Number(opt.dataset.i)];
      close();
      if (it && it.onPick) it.onPick();
    });
    document.addEventListener('keydown', onKey);
    void overlay.offsetWidth;
    overlay.classList.add('open');
    setSheetOpen(true);
    if (isPhone() && navigator.vibrate && !reducedMotion()) navigator.vibrate(8);
    const first = overlay.querySelector('.m-sort-opt.is-on') || overlay.querySelector('.m-sort-opt');
    if (first) first.focus({ preventScroll: true });
  }

  function openSortSheet(group, title) {
    sheet(title, [...group.querySelectorAll('button')].map((b) => ({
      label: b.textContent.trim(),
      selected: b.classList.contains('is-on'),
      onPick: () => { if (b.isConnected) b.click(); },
    })));
  }

  function sortSheet(group, title) {
    if (!group || group.dataset.mSortSheet) return;
    group.dataset.mSortSheet = '1';
    group.classList.add('m-sort-src');
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'm-sort-trigger';
    trigger.setAttribute('aria-haspopup', 'dialog');
    group.before(trigger);
    const paint = () => {
      const on = group.querySelector('button.is-on') || group.querySelector('button');
      const label = on ? on.textContent.trim() : '';
      trigger.innerHTML = icon('sort', { size: 16 }) + '<span>Sort: ' + escHtml(label) + '</span>';
      trigger.setAttribute('aria-label', 'Sort by ' + label);
    };
    paint();
    new MutationObserver(paint).observe(group, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    trigger.addEventListener('click', () => openSortSheet(group, title || 'Sort by'));
  }

  // Spinner blocks keep their show/hide logic; on phone they also carry skeleton cards.
  function enhanceLoader(el) {
    if (el.classList.contains('m-skel-host')) return;
    el.classList.add('m-skel-host');
    el.insertAdjacentHTML('beforeend', skeletonHtml(3));
  }

  // ── Feedback: toast above the dock, field shake, number count-up ──
  function toast(message, opts = {}) {
    const tone = opts.tone || 'info';
    let el = document.getElementById('m-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'm-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    const glyph = tone === 'ok'
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path class="m-toast__tick" d="m8 12.5 3 3 5-6.5"/></svg>'
      : icon(tone === 'err' ? 'alert-circle' : 'info', { size: 20 });
    el.className = 'm-toast m-toast--' + tone;
    el.innerHTML = glyph + '<span>' + escHtml(message) + '</span>';
    void el.offsetWidth;
    el.classList.add('is-in');
    if (tone === 'ok' && navigator.vibrate) navigator.vibrate(10);
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('is-in'), opts.duration || (tone === 'err' ? 4000 : 2500));
  }

  function shake(el) {
    if (!el || reducedMotion()) return;
    el.classList.remove('m-shake');
    void el.offsetWidth;
    el.classList.add('m-shake');
    el.addEventListener('animationend', () => el.classList.remove('m-shake'), { once: true });
  }

  function writeNum(el, text) {
    el._mLast = text;
    el.textContent = text;
  }

  function countUp(el, to, format) {
    if (!el) return;
    const fmt = format || ((n) => Math.round(n).toLocaleString('en-IN'));
    const from = typeof el._mVal === 'number' ? el._mVal : 0;
    el._mVal = to;
    if (!isPhone() || reducedMotion() || from === to || !Number.isFinite(to)) { writeNum(el, fmt(to)); return; }
    el.classList.add('m-countup');
    writeNum(el, fmt(from));
    const run = () => {
      const t0 = performance.now();
      const dur = 500;
      const step = (now) => {
        if (el._mVal !== to) return;
        const p = Math.min(1, Math.max(0, (now - t0) / dur));
        writeNum(el, fmt(from + (to - from) * (1 - Math.pow(1 - p, 3))));
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
    const r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.top < innerHeight) return run();
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      run();
    });
    io.observe(el);
  }

  // KPI tiles count up whenever app code writes a plain number into them.
  const KPI_VALUES = '#hub-content :is(.ti-monitor-metric-value, .ti-kpi-value)';
  function onKpiMutations(records) {
    if (!isPhone() || reducedMotion()) return;
    const seen = new Set();
    records.forEach((r) => {
      const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (!el || seen.has(el)) return;
      seen.add(el);
      if (el.classList.contains('m-count')) {
        const chip = el.textContent.trim();
        if (!chip || chip === '-' || chip === el._mLast) return;
        el._mLast = chip;
        el.classList.remove('is-pop');
        void el.offsetWidth;
        el.classList.add('is-pop');
        return;
      }
      if (!el.matches(KPI_VALUES)) return;
      const text = el.textContent.trim();
      if (text === el._mLast) return;
      if (!/^[\d,]+(\.\d+)?$/.test(text)) { el._mVal = undefined; return; }
      const dec = (text.split('.')[1] || '').length;
      const grouped = text.includes(',');
      countUp(el, parseFloat(text.replace(/,/g, '')), (n) => grouped
        ? n.toLocaleString('en-IN', { minimumFractionDigits: dec, maximumFractionDigits: dec })
        : n.toFixed(dec));
    });
  }

  // ── Segmented tracks: one indicator slides under the selected button ──
  const SEG_TRACKS = '.ti-tabs__nav, .m-day-switch, .m-cal-scope, .m-ps-scope, .ti-rmc-mode-selector, .ti-breakdown-status-tabs, .m-tabbar';
  function segIndicator(track) {
    if (track._mSeg) return;
    const ind = document.createElement('span');
    ind.className = 'm-seg-ind' + (track.classList.contains('m-tabbar') ? ' m-seg-ind--dock' : '');
    ind.setAttribute('aria-hidden', 'true');
    track._mSeg = ind;
    const place = (animate) => {
      const on = track.classList.contains('m-tabbar')
        ? track.querySelector(':scope > a.m-tabbar__link.active, :scope > .m-tabbar__link.active')
        : track.querySelector(':scope > button:is(.active, .is-on)');
      if (!on || !on.offsetWidth) { ind.style.opacity = '0'; return; }
      if (!animate) ind.style.transition = 'none';
      if (track.classList.contains('m-tabbar')) {
        const w = Math.min(28, Math.max(16, on.offsetWidth * 0.35));
        ind.style.width = w + 'px';
        ind.style.height = '3px';
        ind.style.borderRadius = '2px';
        const y = track.clientHeight - 6;
        ind.style.transform = 'translate(' + (on.offsetLeft + (on.offsetWidth - w) / 2) + 'px, ' + y + 'px)';
      } else {
        ind.style.width = on.offsetWidth + 'px';
        ind.style.height = on.offsetHeight + 'px';
        ind.style.borderRadius = getComputedStyle(on).borderRadius;
        ind.style.transform = 'translate(' + on.offsetLeft + 'px, ' + on.offsetTop + 'px)';
      }
      ind.style.opacity = '1';
      if (!animate) { void ind.offsetWidth; ind.style.transition = ''; }
    };
    track.appendChild(ind);
    track.classList.add('m-seg-ready');
    place(false);
    new MutationObserver(() => place(true)).observe(track, { subtree: true, attributes: true, attributeFilter: ['class'] });
    new ResizeObserver(() => place(false)).observe(track);
  }

  // Overview KPI label → sprite glyph (phone only).
  const KPI_GLYPHS = {
    Scheduled: 'calendar-check',
    Planned: 'layers',
    Produced: 'factory',
    Dispatched: 'truck',
    'RM Inward': 'package',
    'Tool BreakDown': 'wrench',
    Comp: 'boxes',
    Tool: 'wrench',
    Cust: 'users',
    RM: 'package',
    'Balance Qty': 'scale',
    'Actual Produced': 'check-circle',
    'Excess Production': 'trending-up',
    'Total Scheduled': 'calendar',
    'Dispatched Qty': 'truck',
    'Total Parts': 'boxes',
    'Parts Completed': 'check-circle',
    'Parts Pending': 'clock',
    Delivered: 'send',
    Balance: 'scale',
    'Balance Production Qty': 'scale',
    'Balance Dispatch Qty': 'scale',
    'Balance Delivery Qty': 'scale',
  };

  function enhanceKpiLabels(root) {
    root.querySelectorAll('.ti-monitor-metric-label').forEach((el) => {
      if (el.querySelector('.m-ico') || el.dataset.mKpiIco) return;
      const key = (el.getAttribute('title') || el.textContent || '').trim();
      const glyph = KPI_GLYPHS[key] || KPI_GLYPHS[el.textContent.trim()];
      if (!glyph) return;
      el.dataset.mKpiIco = '1';
      el.insertAdjacentHTML('afterbegin', icon(glyph, { size: 16, cls: 'm-kpi-ico m-phone-only' }));
    });
  }

  function enhanceExportBtns(root) {
    root.querySelectorAll('#dispatch-calendar-export, #lw-history-export, #mp-export-btn, #btn-export-rm-shortage').forEach((btn) => {
      if (btn.dataset.mExportIco) return;
      if (btn.querySelector('use[href="#i-download"], .m-ico, svg')) {
        btn.dataset.mExportIco = '1';
        return;
      }
      btn.dataset.mExportIco = '1';
      btn.insertAdjacentHTML('afterbegin', icon('download', { size: 16, cls: 'm-phone-only' }));
    });
  }

  function initOverviewChartDock(root) {
    const card = root.querySelector('#rm-shortage-chart-card');
    const intro = card?.querySelector('.m-chart-head__intro');
    if (!card || !intro || !isPhone() || intro.dataset.mDockIo) return;
    intro.dataset.mDockIo = '1';
    const io = new IntersectionObserver(
      ([entry]) => { card.classList.toggle('is-chart-docked', !entry.isIntersecting); },
      { threshold: 0, rootMargin: '-4px 0px 0px 0px' },
    );
    io.observe(intro);
  }

  const SEARCH_WRAP_IDS = '#global-search, #reportsGridSearch, #mpPhoneSearch, #dispatch-calendar-search';

  /** Expanding search lens in dispatch / production calendar nav (mobile). */
  function bindCalSearchLens(section) {
    if (!section) return;
    const lens = section.querySelector('#calSearchLens');
    const searchBtn = section.querySelector('#calSearchBtn');
    const search = section.querySelector('#dispatch-calendar-search');
    const nav = section.querySelector('.m-cal-nav');
    const slot = section.querySelector('#calSearchToolbarSlot');
    if (!lens || !searchBtn || !search || lens.dataset.bound === '1') return;
    lens.dataset.bound = '1';

    const placeSearch = () => {
      if (!slot) return;
      if (isPhone()) {
        if (search.parentElement !== lens) lens.appendChild(search);
        search.classList.add('m-plan-search-lens__input');
        search.setAttribute('aria-hidden', lens.classList.contains('is-open') ? 'false' : 'true');
        search.tabIndex = lens.classList.contains('is-open') ? 0 : -1;
      } else {
        lens.classList.remove('is-open');
        nav?.classList.remove('is-search-open');
        section.classList.remove('is-search-open');
        searchBtn.setAttribute('aria-expanded', 'false');
        if (search.parentElement !== slot) slot.appendChild(search);
        search.classList.remove('m-plan-search-lens__input');
        search.removeAttribute('aria-hidden');
        search.tabIndex = 0;
      }
    };

    const setSearchOpen = (open) => {
      if (!isPhone()) return;
      lens.classList.toggle('is-open', open);
      nav?.classList.toggle('is-search-open', open);
      section.classList.remove('is-search-open');
      searchBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      search.setAttribute('aria-hidden', open ? 'false' : 'true');
      search.tabIndex = open ? 0 : -1;
      if (open) requestAnimationFrame(() => search.focus({ preventScroll: true }));
      else search.blur();
    };

    placeSearch();
    phoneMq.addEventListener?.('change', placeSearch);

    searchBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!isPhone()) return;
      const wasOpen = lens.classList.contains('is-open');
      if (wasOpen) {
        if (search.value.trim()) {
          search.value = '';
          search.dispatchEvent(new Event('input', { bubbles: true }));
        }
        setSearchOpen(false);
        return;
      }
      setSearchOpen(true);
    });

    search.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !isPhone()) return;
      e.preventDefault();
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      setSearchOpen(false);
      searchBtn.focus();
    });

    search.addEventListener('blur', () => {
      if (!isPhone()) return;
      window.setTimeout(() => {
        if (document.activeElement === search) return;
        if (!search.value.trim() && !lens.matches(':focus-within')) setSearchOpen(false);
      }, 200);
    });
  }

  function wrapSearchInput(input) {
    if (!input || !isPhone() || input.closest('.m-search-input-wrap')) return;
    /* Calendars use #calSearchBtn; wrapping leaves a stray lens when the field is display:none. */
    if (input.id === 'dispatch-calendar-search') return;
    if (input.id === 'reportsGridSearch' && input.closest('.m-rr-search-expand')) return;
    const wrap = document.createElement('span');
    wrap.className = 'm-search-input-wrap' + (input.id === 'reportsGridSearch' ? ' m-rr-search-wrap' : '');
    if (input.id === 'reportsGridSearch') {
      wrap.hidden = input.style.display === 'none' || input.offsetParent === null;
      if (wrap.hidden) wrap.style.display = 'none';
    }
    input.parentNode.insertBefore(wrap, input);
    wrap.insertAdjacentHTML('afterbegin', icon('search', { size: 18 }));
    wrap.appendChild(input);
    if (input.id === 'reportsGridSearch') {
      const count = document.getElementById('reportsGridCount');
      if (count) {
        count.classList.add('m-search-count', 'rr-pill', 'sg-count');
        wrap.appendChild(count);
      }
    }
    input.dataset.mSearchWrap = '1';
  }

  function enhanceSearchFields(root) {
    if (!isPhone()) return;
    root.querySelectorAll(SEARCH_WRAP_IDS).forEach(wrapSearchInput);
  }

  function enhanceReportsSearchExpand(root) {
    const shell = root.querySelector('#rrSearchShell');
    if (!shell || shell.dataset.mRrSearch === '1' || !isPhone()) return;
    shell.dataset.mRrSearch = '1';
    const toggle = shell.querySelector('#rrSearchToggle');
    const input = shell.querySelector('#reportsGridSearch');
    if (!toggle || !input) return;

    const open = () => {
      shell.classList.add('is-open');
      toggle.setAttribute('aria-expanded', 'true');
      requestAnimationFrame(() => input.focus());
    };
    const close = () => {
      if ((input.value || '').trim()) return;
      shell.classList.remove('is-open');
      toggle.setAttribute('aria-expanded', 'false');
    };

    toggle.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (shell.classList.contains('is-open')) {
        if (!(input.value || '').trim()) close();
        else input.focus();
      } else open();
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        close();
        toggle.focus();
      }
    });

    document.addEventListener('click', (e) => {
      if (!shell.classList.contains('is-open')) return;
      if (e.target.closest('#rrSearchShell')) return;
      close();
    });

    input.addEventListener('input', () => {
      if ((input.value || '').trim()) shell.classList.add('is-open');
    });

    if (window.matchMedia('(hover: hover)').matches) {
      shell.addEventListener('mouseenter', () => {
        if (!shell.hidden) open();
      });
      shell.addEventListener('mouseleave', () => close());
    }
  }

  function enhanceDateFields(root) {
    root.querySelectorAll('input[type="date"], input[type="month"]').forEach((inp) => {
      if (inp.closest('#lw-root') || inp.classList.contains('m-lw-date') || inp.classList.contains('m-plan-month')) return;
      if (
        inp.id === 'weigh-date' || inp.id === 'mdpr-date' || inp.id === 'invPhoneMonth' || inp.id === 'mpPhoneMonth' || inp.id === 'psPhoneMonth' ||
        inp.id === 'out-date' || inp.id === 'out-line-target' || inp.id === 'out-filter-date' ||
        inp.classList.contains('m-inv-month') || inp.classList.contains('m-plan-month-sr') || inp.classList.contains('m-ps-month-sr') ||
        inp.classList.contains('mdpr-date-input') || inp.classList.contains('out-date-input') ||
        inp.closest('.m-cap-field') || inp.closest('.m-date-wrap') || inp.closest('.mdpr-date-wrap') ||
        inp.closest('.out-date-wrap') || inp.closest('.out-field') || inp.closest('body.outward-body') ||
        inp.closest('.m-month-chip') || inp.dataset.mDate
      ) return;
      inp.dataset.mDate = '1';
      const wrap = document.createElement('span');
      wrap.className = 'm-date-wrap';
      inp.parentNode.insertBefore(wrap, inp);
      wrap.appendChild(inp);
      wrap.insertAdjacentHTML('afterbegin', icon('calendar', { size: 16, cls: 'm-date-ico m-phone-only' }));
    });
  }

  function enhance(root = document) {
    root.querySelectorAll('.ti-modal-overlay').forEach(enhanceModal);
    root.querySelectorAll(SORT_GROUPS).forEach((g) => sortSheet(g));
    if (isPhone()) {
      root.querySelectorAll('#hub-content .ti-loading, #hub-content .ti-dc-loading').forEach(enhanceLoader);
      root.querySelectorAll(SEG_TRACKS).forEach(segIndicator);
      enhanceKpiLabels(root);
      enhanceExportBtns(root);
      enhanceSearchFields(root);
      enhanceReportsSearchExpand(root);
      enhanceDateFields(root);
      root.querySelectorAll('#section-dispatch-calendar, #section-production-calendar').forEach(bindCalSearchLens);
      if (root.querySelector('[data-section-root="overview"]')) initOverviewChartDock(root);
    }
  }

  let pending = false;
  function scheduleEnhance() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      enhance();
    });
  }

  // Dropdown sort menus (.m-sort-btn + aria-controls menu) open as the sort sheet instead.
  function onSortMenuClick(e) {
    if (!isPhone()) return;
    const btn = e.target.closest('.m-sort-btn[aria-controls]');
    if (!btn) return;
    const menu = document.getElementById(btn.getAttribute('aria-controls'));
    const opts = menu ? [...menu.querySelectorAll('button')] : [];
    if (!opts.length) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    sheet('Sort by', opts.map((b) => ({
      label: b.textContent.trim(),
      selected: b.classList.contains('is-on'),
      onPick: () => b.click(),
    })));
  }

  // Swipe down from a sheet's grabber or header to dismiss it.
  function dragTarget(e) {
    const t = e.target;
    if (t.closest('button, input, select, textarea, a, label')) return null;
    const modal = t.closest('.ti-modal-overlay.open .ti-modal');
    if (modal) {
      if (!t.closest('.ti-modal-header') && e.clientY - modal.getBoundingClientRect().top > 28) return null;
      const overlay = modal.closest('.ti-modal-overlay');
      return { panel: modal, close: () => (overlay._mClose ? overlay._mClose() : closeModal(overlay)) };
    }
    const panel = t.closest('.m-sheet__panel');
    if (panel && t.closest('.m-sheet__grab, .m-sheet__head')) {
      const sheet = panel.closest('.m-sheet');
      const closer = sheet && (sheet.querySelector('.m-sheet-x') || sheet.querySelector('.m-sheet__backdrop'));
      return closer ? { panel, close: () => closer.click() } : null;
    }
    const side = document.body.dataset.drawer === 'nav' && t.closest('aside#sidebar');
    if (side && e.clientY - side.getBoundingClientRect().top < 76) {
      return { panel: side, close: () => document.getElementById('mobile-overlay')?.click() };
    }
    return null;
  }

  function onDragStart(e) {
    if (!isPhone() || e.button > 0) return;
    const d = dragTarget(e);
    if (!d) return;
    const y0 = e.clientY;
    const t0 = performance.now();
    let dy = 0;
    d.panel.style.transition = 'none';
    const move = (ev) => {
      dy = Math.max(0, ev.clientY - y0);
      d.panel.style.transform = 'translateY(' + dy + 'px)';
    };
    const end = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      d.panel.style.transition = '';
      d.panel.style.transform = '';
      const fast = dy / Math.max(1, performance.now() - t0) > 0.5;
      if (dy > 90 || (fast && dy > 24)) d.close();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  }

  let anchoredMenu = null;
  let anchoredMenuCloser = null;

  function closeAnchoredMenu() {
    if (anchoredMenuCloser) {
      document.removeEventListener('pointerdown', anchoredMenuCloser, true);
      window.removeEventListener('scroll', anchoredMenuCloser, true);
      window.removeEventListener('resize', anchoredMenuCloser);
      anchoredMenuCloser = null;
    }
    if (anchoredMenu) {
      anchoredMenu.remove();
      anchoredMenu = null;
    }
  }

  /** Option list on document.body so it paints above full-screen sheets. */
  function openAnchoredMenu(anchor, title, items, options) {
    closeAnchoredMenu();
    if (!anchor || !items || !items.length) return;
    const opts = options && typeof options === 'object' ? options : {};
    const filterable = !!opts.filterable;
    const menu = document.createElement('div');
    menu.className = 'm-anchored-menu' + (filterable ? ' m-anchored-menu--filter' : '');
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', title || 'Choose');
    let listHost = menu;
    let filterInput = null;
    if (filterable) {
      filterInput = document.createElement('input');
      filterInput.type = 'search';
      filterInput.className = 'm-anchored-menu__filter';
      filterInput.placeholder = opts.filterPlaceholder || 'Type to filter…';
      filterInput.setAttribute('autocomplete', 'off');
      filterInput.setAttribute('aria-label', opts.filterPlaceholder || 'Type to filter');
      filterInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeAnchoredMenu();
          anchor.focus?.();
        }
      });
      menu.appendChild(filterInput);
      listHost = document.createElement('div');
      listHost.className = 'm-anchored-menu__list';
      menu.appendChild(listHost);
    }
    const renderItems = () => {
      const q = String(filterInput?.value || '').trim().toLowerCase();
      listHost.innerHTML = '';
      let shown = 0;
      items.forEach((it) => {
        const label = String(it.label || '').trim() || '—';
        if (q && !label.toLowerCase().includes(q)) return;
        shown += 1;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'm-anchored-menu__opt' + (it.selected ? ' is-on' : '');
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', it.selected ? 'true' : 'false');
        btn.textContent = label;
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeAnchoredMenu();
          if (it.onPick) it.onPick();
        });
        listHost.appendChild(btn);
      });
      if (!shown) {
        const empty = document.createElement('p');
        empty.className = 'm-anchored-menu__empty';
        empty.textContent = 'No matches';
        listHost.appendChild(empty);
      }
    };
    if (filterInput) filterInput.addEventListener('input', renderItems);
    renderItems();
    document.body.appendChild(menu);
    const rect = anchor.getBoundingClientRect();
    const pad = 8;
    const width = Math.max(rect.width, filterable ? 220 : 160);
    const left = Math.max(pad, Math.min(rect.left, window.innerWidth - width - pad));
    menu.style.width = width + 'px';
    menu.style.left = left + 'px';
    // Keep the menu inside the visible viewport (keyboard / mobile chrome via visualViewport).
    const vv = window.visualViewport;
    const viewTop = vv ? vv.offsetTop : 0;
    const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const spaceBelow = Math.max(0, viewBottom - rect.bottom - pad);
    const spaceAbove = Math.max(0, rect.top - viewTop - pad);
    const preferUp = spaceBelow < 220 && spaceAbove > spaceBelow;
    const avail = Math.max(120, preferUp ? spaceAbove : spaceBelow);
    const maxH = Math.min(filterable ? 360 : 280, avail);
    menu.style.maxHeight = maxH + 'px';
    if (preferUp) {
      menu.style.top = 'auto';
      menu.style.bottom = Math.max(pad, window.innerHeight - rect.top + 4) + 'px';
    } else {
      menu.style.top = Math.min(viewBottom - maxH - pad, Math.max(viewTop + pad, rect.bottom + 4)) + 'px';
      menu.style.bottom = 'auto';
    }
    anchoredMenu = menu;
    const closer = (e) => {
      if (e && e.target && (menu.contains(e.target) || anchor.contains(e.target))) return;
      closeAnchoredMenu();
    };
    anchoredMenuCloser = closer;
    setTimeout(() => {
      document.addEventListener('pointerdown', closer, true);
      window.addEventListener('scroll', closer, true);
      window.addEventListener('resize', closer);
      filterInput?.focus({ preventScroll: true });
    }, 0);
  }

  function bindSelectMenu(sel, title, options) {
    if (!sel || sel.dataset.mAnchored === '1') return;
    if (sel.closest('#dprLineSheet')) return;
    sel.dataset.mAnchored = '1';
    const menuOpts = options && typeof options === 'object' ? options : {};
    let lock = false;
    const open = (e) => {
      if (e.type === 'mousedown' && e.button !== 0) return;
      if (sel.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      if (lock) return;
      lock = true;
      setTimeout(() => { lock = false; }, 280);
      const items = [...sel.options].map((o) => ({
        label: (o.textContent || '').trim() || o.value || '—',
        selected: o.value === sel.value,
        onPick: () => {
          sel.value = o.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          sel.dispatchEvent(new Event('input', { bubbles: true }));
        },
      }));
      if (!items.length) return;
      openAnchoredMenu(sel, title || 'Choose', items, menuOpts);
    };
    sel.addEventListener('pointerdown', open);
    sel.addEventListener('mousedown', open);
    sel.addEventListener('click', (e) => {
      e.preventDefault();
    });
    sel.addEventListener('focus', () => {
      if (isPhone()) sel.blur();
    });
    sel.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') open(e);
    });
  }

  // WebView-safe <datalist> replacement (Android WebView never paints native suggestions).
  let textSuggestEl = null;
  let textSuggestCloser = null;
  let textSuggestReposition = null;
  let textSuggestBlurTimer = null;
  let textSuggestAnchor = null;
  let textSuggestDrag = { x: 0, y: 0, moved: false };
  const textSuggestBindings = new WeakMap();

  function closeTextSuggest() {
    if (textSuggestBlurTimer) {
      clearTimeout(textSuggestBlurTimer);
      textSuggestBlurTimer = null;
    }
    if (textSuggestCloser) {
      document.removeEventListener('pointerdown', textSuggestCloser, true);
      textSuggestCloser = null;
    }
    if (textSuggestReposition) {
      window.removeEventListener('resize', textSuggestReposition);
      window.removeEventListener('scroll', textSuggestReposition, true);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', textSuggestReposition);
        window.visualViewport.removeEventListener('scroll', textSuggestReposition);
      }
      textSuggestReposition = null;
    }
    if (textSuggestEl) {
      textSuggestEl.remove();
      textSuggestEl = null;
    }
    textSuggestAnchor = null;
  }

  function normalizeSuggestItems(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (it == null) continue;
      if (typeof it === 'string' || typeof it === 'number') {
        const value = String(it).trim();
        if (value) out.push({ value, label: '' });
        continue;
      }
      const value = String(it.value ?? it.part_no ?? it.partNo ?? it.id ?? '').trim();
      if (!value) continue;
      const label = String(it.label ?? it.part_name ?? it.partName ?? it.name ?? '').trim();
      out.push({ value, label, raw: it });
    }
    return out;
  }

  function filterSuggestItems(items, query, limit) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const value = String(it.value || '').toLowerCase();
      const label = String(it.label || '').toLowerCase();
      if (value.includes(q) || label.includes(q)) {
        out.push(it);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  function positionTextSuggest(anchor) {
    const el = anchor || textSuggestAnchor;
    if (!textSuggestEl || !el) return;
    const rect = el.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewTop = vv ? vv.offsetTop : 0;
    const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const width = Math.max(rect.width, 180);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    textSuggestEl.style.width = width + 'px';
    textSuggestEl.style.left = left + 'px';
    const spaceBelow = viewBottom - rect.bottom;
    const spaceAbove = rect.top - viewTop;
    if (spaceBelow < 140 && spaceAbove > spaceBelow) {
      textSuggestEl.style.top = 'auto';
      textSuggestEl.style.bottom = Math.max(8, window.innerHeight - rect.top + 4) + 'px';
      textSuggestEl.style.maxHeight = Math.min(280, Math.max(96, spaceAbove - 12)) + 'px';
    } else {
      textSuggestEl.style.top = Math.max(viewTop + 8, rect.bottom + 4) + 'px';
      textSuggestEl.style.bottom = 'auto';
      textSuggestEl.style.maxHeight = Math.min(280, Math.max(96, spaceBelow - 12)) + 'px';
    }
  }

  function pickTextSuggest(input, item, onPick) {
    if (!input || !item) return;
    input.value = String(item.value || '').trim();
    closeTextSuggest();
    if (typeof onPick === 'function') onPick(item.value, item);
    else {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function renderTextSuggest(input, getItems, opts) {
    if (!input) {
      closeTextSuggest();
      return;
    }
    const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 12;
    const minChars = opts.minChars == null ? 1 : Number(opts.minChars);
    const query = String(input.value || '');
    if (String(query).trim().length < minChars) {
      closeTextSuggest();
      return;
    }
    const items = filterSuggestItems(
      normalizeSuggestItems(typeof getItems === 'function' ? getItems() : getItems),
      query,
      limit
    );
    if (!items.length) {
      closeTextSuggest();
      return;
    }
    textSuggestAnchor = input;
    if (!textSuggestEl) {
      textSuggestEl = document.createElement('div');
      textSuggestEl.className = 'm-anchored-menu m-text-suggest';
      textSuggestEl.setAttribute('role', 'listbox');
      textSuggestEl.setAttribute('aria-label', opts.ariaLabel || 'Suggestions');
      // Track drag vs tap so scrolling the list does not select a row.
      textSuggestEl.addEventListener('pointerdown', (e) => {
        textSuggestDrag = { x: e.clientX, y: e.clientY, moved: false };
        e.stopPropagation(); // keep outside-closer from firing; do not preventDefault (blocks scroll)
      });
      textSuggestEl.addEventListener(
        'pointermove',
        (e) => {
          if (
            Math.abs(e.clientX - textSuggestDrag.x) > 10 ||
            Math.abs(e.clientY - textSuggestDrag.y) > 10
          ) {
            textSuggestDrag.moved = true;
          }
        },
        { passive: true }
      );
      document.body.appendChild(textSuggestEl);
      const closer = (e) => {
        if (e && e.target && (textSuggestEl?.contains(e.target) || input.contains(e.target))) return;
        closeTextSuggest();
      };
      textSuggestCloser = closer;
      textSuggestReposition = (e) => {
        // Ignore scrolls inside the suggest panel itself (repositioning fights pan-y).
        if (e && textSuggestEl && (e.target === textSuggestEl || textSuggestEl.contains(e.target))) {
          return;
        }
        positionTextSuggest(textSuggestAnchor);
      };
      setTimeout(() => {
        document.addEventListener('pointerdown', closer, true);
        window.addEventListener('resize', textSuggestReposition);
        window.addEventListener('scroll', textSuggestReposition, true);
        if (window.visualViewport) {
          window.visualViewport.addEventListener('resize', textSuggestReposition);
          window.visualViewport.addEventListener('scroll', textSuggestReposition);
        }
      }, 0);
    }
    textSuggestEl.innerHTML = '';
    const current = String(input.value || '').trim().toLowerCase();
    items.forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className =
        'm-anchored-menu__opt m-text-suggest__opt' +
        (String(item.value).toLowerCase() === current ? ' is-on' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute(
        'aria-selected',
        String(item.value).toLowerCase() === current ? 'true' : 'false'
      );
      const code = document.createElement('span');
      code.className = 'm-text-suggest__code';
      code.textContent = item.value;
      btn.appendChild(code);
      if (item.label) {
        const nameEl = document.createElement('span');
        nameEl.className = 'm-text-suggest__name';
        nameEl.textContent = item.label;
        btn.appendChild(nameEl);
      }
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (textSuggestDrag.moved) return;
        pickTextSuggest(input, item, opts.onPick);
      });
      textSuggestEl.appendChild(btn);
    });
    if (!textSuggestEl.childElementCount) {
      closeTextSuggest();
      return;
    }
    positionTextSuggest(input);
  }

  /**
   * Bind a text input to a fixed suggest panel (works in Android WebView).
   * getItems: () => [{ value, label? }] or [{ part_no, part_name }]
   */
  function bindTextSuggest(input, getItems, options) {
    if (!input || input.dataset.mTextSuggest === '1') return;
    if (typeof getItems !== 'function' && !Array.isArray(getItems)) return;
    input.dataset.mTextSuggest = '1';
    input.removeAttribute('list');
    input.setAttribute('autocomplete', 'off');
    const opts = options && typeof options === 'object' ? options : {};
    textSuggestBindings.set(input, { getItems, opts });
    const refresh = () => {
      if (document.activeElement !== input) return;
      renderTextSuggest(input, getItems, opts);
    };
    input.addEventListener('focus', () => {
      scrollFieldAboveKeyboard(input);
      refresh();
    });
    input.addEventListener('input', refresh);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeTextSuggest();
        return;
      }
      if (e.key !== 'Enter' || !textSuggestEl) return;
      const first = textSuggestEl.querySelector('.m-text-suggest__opt');
      if (!first) return;
      e.preventDefault();
      const code = first.querySelector('.m-text-suggest__code');
      const value = code ? code.textContent : '';
      const items = filterSuggestItems(
        normalizeSuggestItems(typeof getItems === 'function' ? getItems() : getItems),
        input.value,
        Number(opts.limit) > 0 ? Number(opts.limit) : 12
      );
      const hit = items.find((it) => it.value === value) || items[0];
      if (hit) pickTextSuggest(input, hit, opts.onPick);
    });
    input.addEventListener('blur', () => {
      // Longer delay so a tap on a row can fire click after input blur.
      textSuggestBlurTimer = setTimeout(() => {
        if (document.activeElement === input) return;
        if (textSuggestEl?.contains(document.activeElement)) return;
        if (textSuggestAnchor === input) closeTextSuggest();
      }, 220);
    });
  }

  /** Re-render suggestions after async item loads (stock search, etc.). */
  function refreshTextSuggest(input) {
    if (!input || document.activeElement !== input) return;
    const binding = textSuggestBindings.get(input);
    if (!binding) return;
    renderTextSuggest(input, binding.getItems, binding.opts);
  }

  function pinDock() {
    const bar = document.querySelector('.m-tabbar');
    if (!bar || !isPhone()) return;
    if (bar.parentElement !== document.body) document.body.appendChild(bar);
  }

  function initAppBarReveal() {
    /* Floating section title pill removed — dock already shows where you are. */
    document.documentElement.classList.remove('m-appbar-visible');
  }

  function init() {
    document.addEventListener('pointerdown', onDragStart);
    document.addEventListener('click', onSortMenuClick, true);
    document.addEventListener('invalid', (e) => { if (isPhone()) shake(e.target); }, true);
    pinDock();
    initAppBarReveal();
    phoneMq.addEventListener?.('change', pinDock);
    enhance();
    new MutationObserver(scheduleEnhance).observe(document.body, { childList: true, subtree: true });
    new MutationObserver(onKpiMutations).observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  return {
    isPhone,
    reducedMotion,
    icon,
    escHtml,
    enhance,
    stagger,
    paged,
    toast,
    shake,
    countUp,
    skeleton,
    skeletonHtml,
    pendingCounts,
    emptyHtml,
    errorHtml,
    sortSheet,
    sheet,
    confirm,
    bindSelectMenu,
    closeAnchoredMenu,
    bindTextSuggest,
    closeTextSuggest,
    refreshTextSuggest,
    actions,
    dangerHtml,
    detailsBtnHtml,
    bindCalSearchLens,
    debounce,
    bindKeyboardInset,
    unbindKeyboardInset,
    applyKeyboardInset,
    scrollFieldAboveKeyboard,
    setSheetOpen,
    openSheetEl,
    closeSheetEl,
    anySheetOpen,
    stagger,
  };
})();

window.PhoneUI = PhoneUI;
