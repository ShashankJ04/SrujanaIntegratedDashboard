/** Shop-floor navigation: Back always goes one step back.
 *
 *  item    — an open card / draft / DC is a history entry that carries the item in the URL.
 *            Header Back and the phone Back button both land on the list.
 *  overlay — a bottom sheet or camera panel is a transient history entry; Back closes it.
 *  trail   — the shop-floor pages visited in this tab. Back between pages uses history when the
 *            previous page is known, otherwise the page's logical parent (never the hub).
 *  view    — per-screen view state (tab, filters, search, scroll) kept across page loads.
 *
 *  No API calls and no business logic live here. History entries are only added on phones;
 *  on wider screens the URL is kept in step with replaceState. */
(function (global) {
  const hist = global.history;
  const loc = global.location;
  const TRAIL_KEY = "sfNavTrail";
  const VIEW_PREFIX = "sfView:";
  const TRAIL_MAX = 40;
  const framed = (() => {
    try {
      return global.top !== global.self;
    } catch (_) {
      return true;
    }
  })();

  function isPhone() {
    return !!global.OpsHubAndroid || global.matchMedia("(max-width: 768px)").matches;
  }

  function here() {
    return loc.pathname + loc.search;
  }

  function st() {
    const s = hist.state;
    return s && typeof s === "object" ? s : {};
  }

  function readJson(store, key) {
    try {
      return JSON.parse(store.getItem(key) || "null");
    } catch (_) {
      return null;
    }
  }

  function writeJson(store, key, value) {
    try {
      store.setItem(key, JSON.stringify(value));
    } catch (_) {
      /* private mode / quota */
    }
  }

  // —— Programmatic history.back() bookkeeping ————————————————————————————————
  // history.back() is asynchronous. Anything that must run after it (a new entry, a page
  // navigation) waits in `settled`, otherwise the pending traversal can cancel it.
  let pendingBacks = 0;
  let settleTimer = 0;
  const settled = [];

  function flushSettled() {
    clearTimeout(settleTimer);
    pendingBacks = 0;
    while (settled.length) {
      const fn = settled.shift();
      try {
        fn();
      } catch (err) {
        console.warn(err);
      }
    }
  }

  function quietBack() {
    pendingBacks += 1;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(flushSettled, 600);
    hist.back();
  }

  function whenSettled(fn) {
    if (pendingBacks > 0) settled.push(fn);
    else fn();
  }

  /** Leave the page once any sheet-closing traversal has finished. */
  function go(url) {
    whenSettled(() => loc.assign(url));
  }

  // —— Trail: shop-floor pages visited in this tab ————————————————————————————
  let trail = [];

  function referrerPath() {
    try {
      if (!document.referrer) return "";
      const ref = new URL(document.referrer);
      return ref.origin === loc.origin ? ref.pathname + ref.search : "";
    } catch (_) {
      return "";
    }
  }

  function saveTrail() {
    if (trail.length > TRAIL_MAX) trail = trail.slice(-TRAIL_MAX);
    writeJson(sessionStorage, TRAIL_KEY, trail);
  }

  function syncTrail() {
    if (framed) return;
    const saved = readJson(sessionStorage, TRAIL_KEY);
    trail = Array.isArray(saved) ? saved.filter((t) => t && t.id && t.url) : [];
    const state = st();
    const at = state.sfT ? trail.findIndex((t) => t.id === state.sfT) : -1;
    if (at >= 0) {
      // Reload, or arrived by Back: everything after this page is gone.
      trail = trail.slice(0, at + 1);
      trail[at].url = here();
    } else {
      const top = trail[trail.length - 1];
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const ref = referrerPath();
      if (top && ref && ref === top.url) trail.push({ id, url: here() });
      else trail = [{ id, url: here() }];
      try {
        hist.replaceState({ ...state, sfT: id }, "");
      } catch (_) {
        /* ignore */
      }
    }
    saveTrail();
  }

  /** Keep the trail's entry for this page on the URL currently shown. */
  function touchTrail() {
    if (framed || !trail.length) return;
    const top = trail[trail.length - 1];
    if (top.id !== st().sfT || top.url === here()) return;
    top.url = here();
    saveTrail();
  }

  function cameFromShopFloor() {
    return trail.length > 1;
  }

  function readMachinePath() {
    const scan = global.ShopFloorScan;
    if (scan && typeof scan.resolveMachineDprPath === "function") return scan.resolveMachineDprPath();
    try {
      const stored = sessionStorage.getItem("sfMachineDprPath") || "";
      if (stored.indexOf("/machine/") === 0) return stored;
    } catch (_) {
      /* ignore */
    }
    const m = document.cookie.match(/(?:^|;\s*)sf_machine_path=([^;]*)/);
    const cookie = m ? decodeURIComponent(m[1]) : "";
    return cookie.indexOf("/machine/") === 0 ? cookie : "";
  }

  /** Where a shop-floor user "lives" when there is nothing to go back to. */
  function homePath() {
    const p = global.SF_PERMS || {};
    if (p.weighing) return "/weighing";
    if (p.outward) return "/outward";
    if (p.inward) return "/inward";
    return readMachinePath() || (p.track ? "/track" : "/app");
  }

  /** Back between pages: the previous shop-floor page when known, else the logical parent. */
  function back(fallback) {
    if (overlays.length) {
      closeTopOverlay();
      return;
    }
    if (cameFromShopFloor()) {
      hist.back();
      return;
    }
    const dest = (typeof fallback === "function" ? fallback() : fallback) || homePath();
    loc.replace(dest);
  }

  function wireBack(el, fallback) {
    if (!el) return;
    if (el.tagName === "A") {
      const href = typeof fallback === "function" ? fallback() : fallback;
      el.setAttribute("href", href || homePath());
    }
    el.addEventListener("click", (e) => {
      e.preventDefault();
      back(fallback);
    });
  }

  // —— Overlays: sheets and camera panels —————————————————————————————————————
  const overlays = [];

  function overlayDepth() {
    return Number(st().sfOv) || 0;
  }

  function overlayOpen(id, closeFn) {
    if (framed || !id || !isPhone()) return;
    if (overlays.some((o) => o.id === id)) return;
    const entry = { id, close: closeFn };
    overlays.push(entry);
    whenSettled(() => {
      const depth = overlays.indexOf(entry) + 1;
      if (!depth || overlayDepth() >= depth) return;
      try {
        hist.pushState({ ...st(), sfOv: depth }, "");
      } catch (_) {
        /* ignore */
      }
    });
  }

  /** Run a sheet's own close. It may answer `false` (or a promise of it) when it stayed open,
   *  e.g. a line that failed validation: the sheet then gets its history entry back. */
  function runClose(entry, onClosed) {
    let res;
    try {
      res = entry.close();
    } catch (err) {
      console.warn(err);
    }
    const settle = (closed) => {
      if (closed === false) overlayOpen(entry.id, entry.close);
      else if (onClosed) onClosed();
    };
    if (res && typeof res.then === "function") res.then(settle, () => settle(true));
    else settle(res);
  }

  /** The sheet was closed from the page (X, backdrop, Save): drop its history entry. */
  function overlayClose(id) {
    const at = overlays.findIndex((o) => o.id === id);
    if (at < 0) return;
    overlays.splice(at, 1);
    if (overlayDepth() > overlays.length) quietBack();
  }

  function closeTopOverlay() {
    const top = overlays[overlays.length - 1];
    if (!top) return;
    // A close handler that did not report back still must not leave a dead entry.
    runClose(top, () => overlayClose(top.id));
  }

  function closeOverlaysAbove(depth) {
    while (overlays.length > depth) runClose(overlays.pop());
  }

  // —— Item: the open card / draft / DC ——————————————————————————————————————
  let itemCfg = null;
  let shownKey = "";

  function itemParams() {
    if (!itemCfg) return null;
    const q = new URLSearchParams(loc.search);
    const out = {};
    let any = false;
    itemCfg.keys.forEach((k) => {
      const v = (q.get(k) || "").trim();
      if (v) {
        out[k] = v;
        any = true;
      }
    });
    return any ? out : null;
  }

  function keyOf(params) {
    if (!params || !itemCfg) return "";
    return itemCfg.keys
      .filter((k) => params[k])
      .map((k) => `${k}=${params[k]}`)
      .join("&");
  }

  function itemUrl(params) {
    const url = new URL(loc.href);
    itemCfg.keys.forEach((k) => url.searchParams.delete(k));
    if (params) {
      itemCfg.keys.forEach((k) => {
        if (params[k]) url.searchParams.set(k, params[k]);
      });
    }
    return url.pathname + url.search;
  }

  function withoutItem(state) {
    const next = { ...state };
    delete next.sfItem;
    return next;
  }

  /** cfg: { keys: ["card"], open(params), close() }. Returns the item in the URL, if any. */
  function itemInit(cfg) {
    itemCfg = cfg;
    const cur = itemParams();
    shownKey = "";
    if (framed || !cur || st().sfItem) return cur;
    try {
      if (isPhone() && !cameFromShopFloor()) {
        // Deep link (QR, login redirect): put the list underneath so Back lands on it.
        hist.replaceState(withoutItem(st()), "", itemUrl(null));
        hist.pushState({ ...st(), sfItem: { base: true } }, "", itemUrl(cur));
      } else {
        hist.replaceState({ ...st(), sfItem: { base: false } }, "");
      }
    } catch (_) {
      /* ignore */
    }
    touchTrail();
    return cur;
  }

  /** The module is now showing this item: make the URL (and history) say so. */
  function itemSet(params) {
    if (!itemCfg || framed) return;
    const key = keyOf(params);
    if (!key) return;
    shownKey = key;
    whenSettled(() => {
      if (shownKey !== key || keyOf(itemParams()) === key) return;
      const s = st();
      try {
        if (s.sfItem || !isPhone()) {
          hist.replaceState({ ...s, sfItem: s.sfItem || { base: false } }, "", itemUrl(params));
        } else {
          hist.pushState({ ...s, sfItem: { base: true } }, "", itemUrl(params));
        }
      } catch (_) {
        /* ignore */
      }
      touchTrail();
    });
  }

  /** The module went back to its list by itself (open failed, item deleted, item posted). */
  function itemClear() {
    if (!itemCfg || framed) return;
    shownKey = "";
    whenSettled(() => {
      if (shownKey || !itemParams()) return;
      const s = st();
      if (s.sfItem && s.sfItem.base) {
        quietBack();
        return;
      }
      try {
        hist.replaceState(withoutItem(s), "", itemUrl(null));
      } catch (_) {
        /* ignore */
      }
      touchTrail();
    });
  }

  /** Header Back on an open item. */
  function itemClose() {
    if (!itemCfg) return;
    if (overlays.length) {
      closeTopOverlay();
      return;
    }
    const s = st();
    if (s.sfItem && s.sfItem.base) {
      hist.back(); // popstate closes the item
      return;
    }
    if (itemParams() && isPhone() && cameFromShopFloor()) {
      hist.back(); // the previous page, e.g. the DC this was opened from
      return;
    }
    if (itemParams()) {
      try {
        hist.replaceState(withoutItem(s), "", itemUrl(null));
      } catch (_) {
        /* ignore */
      }
      touchTrail();
    }
    shownKey = "";
    itemCfg.close();
  }

  /** Change the query string without adding an entry (keeps nav bookkeeping in state). */
  function replaceUrl(url) {
    try {
      hist.replaceState(st(), "", url);
    } catch (_) {
      /* ignore */
    }
    touchTrail();
  }

  global.addEventListener("popstate", () => {
    if (pendingBacks > 0) pendingBacks -= 1;
    touchTrail();
    closeOverlaysAbove(overlayDepth());
    if (itemCfg) {
      const params = itemParams();
      const key = keyOf(params);
      if (key !== shownKey) {
        shownKey = key;
        try {
          if (params) itemCfg.open(params);
          else itemCfg.close();
        } catch (err) {
          console.warn(err);
        }
      }
    }
    if (pendingBacks === 0) flushSettled();
  });

  // —— View state ————————————————————————————————————————————————————————————
  function viewLoad(key) {
    const saved = readJson(sessionStorage, VIEW_PREFIX + key);
    return saved && typeof saved === "object" ? saved : null;
  }

  function viewSave(key, value) {
    writeJson(sessionStorage, VIEW_PREFIX + key, value);
  }

  /** Save `read()` whenever the page is left (navigation, tab switch, app switch). */
  function viewAutosave(key, read) {
    const save = () => {
      try {
        viewSave(key, read());
      } catch (err) {
        console.warn(err);
      }
    };
    global.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") save();
    });
    return save;
  }

  /** Scroll offsets for the page and the given scroll containers. */
  function readScroll(els) {
    return {
      y: Math.round(global.scrollY || 0),
      els: (els || []).map((el) => (el ? Math.round(el.scrollTop || 0) : 0)),
    };
  }

  function applyScroll(saved, els) {
    if (!saved) return;
    requestAnimationFrame(() => {
      (els || []).forEach((el, i) => {
        if (el && saved.els && saved.els[i]) el.scrollTop = saved.els[i];
      });
      if (saved.y) global.scrollTo(0, saved.y);
    });
  }

  // —— Boot ————————————————————————————————————————————————————————————————
  syncTrail();
  if (!framed && overlayDepth() > 0) {
    // Reloaded (or returned) on a sheet's entry: the sheet is gone, so drop the entry.
    quietBack();
  }
  global.addEventListener("pageshow", (ev) => {
    if (ev.persisted) syncTrail();
  });

  global.SFNav = {
    isPhone,
    go,
    back,
    wireBack,
    homePath,
    cameFromShopFloor,
    replaceUrl,
    item: { init: itemInit, set: itemSet, clear: itemClear, close: itemClose, params: itemParams },
    overlay: { open: overlayOpen, close: overlayClose },
    view: { load: viewLoad, save: viewSave, autosave: viewAutosave, readScroll, applyScroll },
  };
})(window);
