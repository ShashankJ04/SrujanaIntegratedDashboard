/* Speed log for testing on a real (older) phone. Off unless switched on on that device:
 *   open any page with ?perf=1 to switch it on, ?perf=0 to switch it off.
 * The inline check in _pwa_head.html fetches this file only when it is on (localStorage ops_perf).
 *
 * Per page it records: first paint, DOM ready and load; long tasks (main thread busy > 50 ms);
 * the slowest tap (input to next paint); and janky frames (a gap > 50 ms while the page is open).
 * The last 30 pages are kept on the device, so a tester can walk every page, then open the panel
 * (the "Speed" chip, top right) and read or screenshot the table.
 *
 * Written without ?. ?? or class fields so it runs on older WebViews. */
(function () {
  "use strict";
  var KEY = "ops_perf";
  var LOG = "ops_perf_log";
  var KEEP = 30;
  if (window.__opsPerf) return;
  window.__opsPerf = true;

  var rec = {
    path: location.pathname + location.search.replace(/[?&]perf=[01]/, ""),
    at: new Date().toISOString().slice(5, 16).replace("T", " "),
    fcp: null, dcl: null, load: null,
    longN: 0, longMs: 0, longMax: 0,
    tapMax: 0, tapOn: "",
    jankN: 0, jankMax: 0
  };

  function observe(type, fn) {
    try {
      var po = new PerformanceObserver(function (list) { list.getEntries().forEach(fn); });
      var opts = { type: type, buffered: true };
      if (type === "event") opts.durationThreshold = 40;
      po.observe(opts);
    } catch (e) { /* not supported on this WebView: the column stays empty */ }
  }

  observe("paint", function (e) {
    if (e.name === "first-contentful-paint") rec.fcp = Math.round(e.startTime);
  });
  observe("longtask", function (e) {
    rec.longN += 1;
    rec.longMs += Math.round(e.duration);
    if (e.duration > rec.longMax) rec.longMax = Math.round(e.duration);
  });
  observe("event", function (e) {
    if (!/^(click|pointerup|pointerdown|keydown|touchend)$/.test(e.name)) return;
    if (e.duration > rec.tapMax) {
      rec.tapMax = Math.round(e.duration);
      var t = e.target;
      rec.tapOn = t ? (t.id ? "#" + t.id : (t.className && typeof t.className === "string" ? "." + t.className.split(" ")[0] : t.tagName)) : e.name;
    }
  });

  function navTimes() {
    var nav = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
    if (nav) {
      rec.dcl = Math.round(nav.domContentLoadedEventEnd);
      rec.load = Math.round(nav.loadEventEnd) || null;
    } else if (performance.timing) {
      var t = performance.timing;
      rec.dcl = t.domContentLoadedEventEnd - t.navigationStart;
      rec.load = t.loadEventEnd ? t.loadEventEnd - t.navigationStart : null;
    }
    if (rec.fcp === null) {
      var p = performance.getEntriesByName && performance.getEntriesByName("first-contentful-paint")[0];
      if (p) rec.fcp = Math.round(p.startTime);
    }
  }

  // Janky frames: a gap of more than 50 ms between two frames while the page is visible.
  var last = 0;
  function frame(now) {
    if (last && !document.hidden) {
      var gap = now - last;
      if (gap > 50) {
        rec.jankN += 1;
        if (gap > rec.jankMax) rec.jankMax = Math.round(gap);
      }
    }
    last = document.hidden ? 0 : now;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  function readLog() {
    try { return JSON.parse(localStorage.getItem(LOG) || "[]"); } catch (e) { return []; }
  }

  function save() {
    navTimes();
    var log = readLog();
    log.push(rec);
    while (log.length > KEEP) log.shift();
    try { localStorage.setItem(LOG, JSON.stringify(log)); } catch (e) { /* storage full */ }
  }
  window.addEventListener("pagehide", save);

  function cell(v, bad) {
    var s = v === null || v === undefined || v === "" ? "–" : String(v);
    return "<td" + (bad ? ' style="color:#b42318;font-weight:600"' : "") + ">" + s + "</td>";
  }

  function row(r, now) {
    return "<tr" + (now ? ' style="background:#efeae1"' : "") + ">" +
      '<td style="text-align:left;max-width:120px;overflow:hidden;text-overflow:ellipsis">' + r.path.replace(/</g, "&lt;") + "</td>" +
      cell(r.fcp, r.fcp > 1000) + cell(r.dcl, r.dcl > 1500) + cell(r.load, r.load > 3000) +
      cell(r.longN ? r.longN + "/" + r.longMax : 0, r.longMax > 200) +
      cell(r.tapMax ? r.tapMax : "", r.tapMax > 200) +
      cell(r.jankN ? r.jankN + "/" + r.jankMax : 0, r.jankMax > 100) + "</tr>";
  }

  var panel = null;
  function render() {
    navTimes();
    var log = readLog().slice(-12);
    var html = '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">' +
      '<b style="flex:1">Speed log (ms)</b>' +
      '<button type="button" data-p="clear">Clear</button>' +
      '<button type="button" data-p="off">Switch off</button>' +
      '<button type="button" data-p="close">Close</button></div>' +
      '<table style="border-collapse:collapse;width:100%;font:12px/1.4 ui-monospace,monospace;text-align:right">' +
      '<tr style="color:#5f584f"><td style="text-align:left">Page</td><td>Paint</td><td>Ready</td><td>Load</td>' +
      "<td>Long</td><td>Tap</td><td>Jank</td></tr>";
    log.forEach(function (r) { html += row(r, false); });
    html += row(rec, true) + "</table>" +
      '<p style="margin:8px 0 0;color:#5f584f">Long and Jank: count/worst. Red: slow. Slowest tap here: ' +
      (rec.tapOn || "–").replace(/</g, "&lt;") + "</p>";
    panel.innerHTML = html;
  }

  function open() {
    if (!panel) {
      panel = document.createElement("div");
      panel.style.cssText = "position:fixed;left:8px;right:8px;top:8px;z-index:2147483647;max-height:70vh;overflow:auto;" +
        "background:#f6f3ec;color:#1c1914;border:1px solid #d4cbbd;border-radius:14px;padding:12px;" +
        "font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.18)";
      panel.addEventListener("click", function (ev) {
        var b = ev.target.closest ? ev.target.closest("[data-p]") : null;
        if (!b) return;
        var what = b.getAttribute("data-p");
        if (what === "clear") { localStorage.removeItem(LOG); render(); }
        if (what === "off") { localStorage.removeItem(KEY); localStorage.removeItem(LOG); location.reload(); }
        if (what === "close") { panel.remove(); panel = null; }
      });
      document.body.appendChild(panel);
    }
    render();
  }

  function chip() {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = "Speed";
    b.setAttribute("aria-label", "Open the speed log");
    b.style.cssText = "position:fixed;right:8px;top:calc(8px + env(safe-area-inset-top, 0px));z-index:2147483646;" +
      "min-height:32px;padding:0 10px;border:1px solid #d4cbbd;border-radius:16px;background:#1c1914;color:#f6f3ec;" +
      "font:600 12px/1 system-ui,sans-serif;opacity:.85";
    b.addEventListener("click", open);
    document.body.appendChild(b);
  }

  if (document.body) chip();
  else document.addEventListener("DOMContentLoaded", chip);
})();
