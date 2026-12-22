/** Shop-floor laser welding (/lw). Same layout as Weighing / Outward / Inward.
 *  Scan badge opens the running task straight away. With nothing running, scan the bin's
 *  QA tag (or a bin tag printed here) → Start. Sub-Assembly and Laser Welding then scan
 *  every required OK bin on the Start sheet. One task at a time: end it, then scan the next tag.
 *  Finish posts to /api/lw-floor/activity/<id>/finish, which calls the same submit the
 *  Laser Welding hub uses. Nothing here writes stock directly. */
(() => {
  const API = "/api/lw-floor";
  const ui = window.SFUI;
  const perms = window.SF_PERMS || {};
  const statusEl = document.getElementById("lwf-status");
  const scanForm = document.getElementById("lwf-scan");
  const queryEl = document.getElementById("lwf-query");
  const camBtn = document.getElementById("lwf-cam");
  const barEl = document.getElementById("lwf-bar");
  const panels = { running: document.getElementById("lwf-running"), done: document.getElementById("lwf-done") };
  const tabs = { running: document.getElementById("lwf-tab-running"), done: document.getElementById("lwf-tab-done") };
  const counts = { running: document.getElementById("lwf-running-count"), done: document.getElementById("lwf-done-count") };
  const dateEl = document.getElementById("lwf-date");
  const sheet = ui.sheetCreate("lwf-sheet");
  const detailEl = document.getElementById("lwf-detail");
  /** Desktop shows each step in the right-hand panel (like Dispatch / Inward); phones use the bottom sheet. */
  const desk = window.matchMedia("(min-width: 861px)");
  let selectedId = null;

  /** { id, label, badge } of the badge on the device right now. */
  let operator = null;
  /** Open activities of that operator (newest first). */
  let openList = [];
  let busy = false;
  let tickTimer = null;
  let statusTimer = null;
  let toastTimer = null;
  let sheetKind = null;
  /** A tag scanned before the badge (phone camera opens each QR as a new page). */
  let pendingTag = null;
  let listName = "running";
  let range = "day";
  let rows = [];

  // Phone camera apps open every QR as a fresh page, so the badge is kept on this device
  // for a few minutes. "Not you?" and closing the operator sheet forget it.
  const OP_KEY = "lwf-operator";
  const OP_TTL_MS = 10 * 60 * 1000;
  function rememberBadge(code) {
    try { sessionStorage.setItem(OP_KEY, JSON.stringify({ code, at: Date.now() })); } catch (err) { /* ignore */ }
  }
  function forgetBadge() {
    try { sessionStorage.removeItem(OP_KEY); } catch (err) { /* ignore */ }
  }
  function recalledBadge() {
    try {
      const v = JSON.parse(sessionStorage.getItem(OP_KEY) || "null");
      return v && v.code && Date.now() - v.at < OP_TTL_MS ? v.code : null;
    } catch (err) {
      return null;
    }
  }

  const TASKS = {
    inspection: { icon: "eye", tone: "insp" },
    sub_assembly: { icon: "layers", tone: "sa" },
    sa_inspection: { icon: "eye", tone: "sa" },
    sa_rework: { icon: "refresh", tone: "rework" },
    laser_welding: { icon: "zap", tone: "weld" },
    lw_cleaning: { icon: "sun", tone: "clean" },
    lw_inspection: { icon: "eye", tone: "weld" },
    lw_rework: { icon: "refresh", tone: "rework" },
    qa_disposition: { icon: "alert-circle", tone: "qa" },
    packing: { icon: "boxes", tone: "pack" },
  };
  const CONSUME_TASKS = { sub_assembly: 1, sa_rework: 1, laser_welding: 1, lw_rework: 1 };
  const INSPECT_TASKS = { sa_inspection: 1, lw_inspection: 1 };

  // ── helpers ────────────────────────────────────────────────────────────────
  const esc = ui.esc;

  /** One sprite icon, drawn by SFUI.icon. */
  function icon(name, size = 20, cls = "") {
    return ui.icon(name, { size, cls });
  }

  async function call(path, opts) {
    const o = opts || {};
    const res = await fetch(API + path, {
      method: o.method || "GET",
      credentials: "same-origin",
      headers: o.body ? { "Content-Type": "application/json" } : undefined,
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (err) { data = null; }
    if (!res.ok) {
      throw new Error((data && (data.error || data.message)) || `Request failed (${res.status})`);
    }
    return data || {};
  }

  function pad(n) { return String(n).padStart(2, "0"); }
  function isoDay(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

  function minutesSince(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return 1;
    return Math.max(1, Math.ceil((Date.now() - t) / 60000));
  }

  function fmtDuration(mins) {
    const m = Math.max(0, Number(mins) || 0);
    const h = Math.floor(m / 60);
    return h ? `${h} h ${m % 60} min` : `${m} min`;
  }

  function fmtClock(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "";
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** dd-mm-yyyy like the other lists. */
  function fmtDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
    return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
  }

  function fmtWhen(iso) {
    const day = String(iso || "").slice(0, 10);
    return day === isoDay(new Date()) ? fmtClock(iso) : `${fmtDate(iso)} ${fmtClock(iso)}`;
  }

  function num(id) {
    const el = document.getElementById(id);
    const n = parseInt(el && el.value, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function val(id) {
    const el = document.getElementById(id);
    return el ? String(el.value || "").trim() : "";
  }

  function buzz(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (err) { /* ignore */ }
  }

  function qtyLine(q, task) {
    if (!q) return "";
    const bits = [];
    if (q.in) bits.push(`${q.in} in`);
    if (q.ok) bits.push(`${q.ok} ${task === "packing" ? "packed" : task === "qa_disposition" ? "passed" : "OK"}`);
    if (q.qa) bits.push(`${q.qa} QA`);
    if (q.scrap) bits.push(`${q.scrap} scrap`);
    if (q.rework) bits.push(`${q.rework} rework`);
    return bits.join(" · ");
  }

  // ── feedback: toast, and a shake + caption on the field that failed ────────
  function hideToast() {
    clearTimeout(toastTimer);
    const el = document.getElementById("lwf-toast");
    if (el) el.classList.remove("is-in");
  }

  function toast(msg, tone) {
    let el = document.getElementById("lwf-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "lwf-toast";
      el.setAttribute("role", "alert");
      el.setAttribute("aria-live", "assertive");
      document.body.appendChild(el);
    }
    const glyph = tone === "ok" ? "check-circle" : tone === "err" ? "alert-circle" : "info";
    el.className = `lwf-toast lwf-toast--${tone || "info"}`;
    el.innerHTML = `${icon(glyph, 20)}<span>${esc(msg)}</span>`;
    void el.offsetWidth;
    el.classList.add("is-in");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-in"), tone === "err" ? 4200 : 2600);
  }

  function clearFieldError(id) {
    const input = id ? document.getElementById(id) : null;
    const field = input && input.closest(".lwf-field");
    if (!field) return;
    field.classList.remove("is-invalid", "lwf-shake");
    input.removeAttribute("aria-invalid");
    const hint = field.querySelector(".lwf-field__err");
    if (hint) hint.remove();
  }

  function clearFieldErrors() {
    const root = viewOpen() ? viewHost() : document;
    root.querySelectorAll(".lwf-field.is-invalid input, .lwf-field.is-invalid select").forEach((input) => {
      clearFieldError(input.id);
    });
  }

  /** Red caption under the input, one shake. Returns false when that input is not on screen. */
  function showFieldError(id, msg, opts) {
    const input = id ? document.getElementById(id) : null;
    const field = input && input.closest(".lwf-field");
    if (!field) return false;
    const o = opts || {};
    field.classList.add("is-invalid");
    input.setAttribute("aria-invalid", "true");
    let hint = field.querySelector(".lwf-field__err");
    if (!hint) {
      hint = document.createElement("small");
      hint.className = "lwf-field__err";
      field.appendChild(hint);
    }
    hint.textContent = msg;
    if (o.shake !== false) {
      field.classList.remove("lwf-shake");
      void field.offsetWidth;
      field.classList.add("lwf-shake");
    }
    if (o.focus !== false) {
      input.focus({ preventScroll: true });
      field.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    return true;
  }

  function fieldForError(msg) {
    const m = String(msg || "").toLowerCase();
    if (m.includes("minute")) return "lwf-mins";
    if (m.includes("time taken")) return "lwf-hours";
    if (m.includes("scrap remark") || m.includes("rework remark") || m.includes("qa remark")) {
      const step = finishCtx && finishCtx.lot ? currentStep() : null;
      if (step && step.id === "child") {
        const kind = m.includes("qa remark") ? "qa" : "scrap";
        const i = step.i;
        const lineInputs = [...viewHost().querySelectorAll(`[id^="lwf-c-${i}-${kind}-"][id$="-remark"]`)];
        const missing = lineInputs.find((el) => {
          const qty = document.getElementById(el.id.replace(/-remark$/, ""));
          return qty && Number(qty.value) > 0 && !String(el.value || "").trim();
        });
        if (missing) return missing.id;
        if (document.getElementById(`lwf-c-${i}-${kind}-remark`)) return `lwf-c-${i}-${kind}-remark`;
      }
      if (m.includes("scrap remark")) return "lwf-scrap-remark";
      if (m.includes("rework remark")) return "lwf-rework-remark";
      return "lwf-qa-remark";
    }
    if (m.includes("tray")) return "lwf-tray-item";
    if (m.includes("carton")) return "lwf-carton-item";
    if (m.includes("passed") || m.includes("must equal") || m.includes("add up")) return "lwf-passed";
    if (m.includes("qa +") || m.includes("qa and scrap")) {
      const step = finishCtx ? currentStep() : null;
      return step && step.id === "child" ? `lwf-c-${step.i}-qa` : "lwf-qa";
    }
    if (m.includes("good pieces") || m.includes("used quantity") || m.includes("okay")) {
      const step = finishCtx ? currentStep() : null;
      if (step && step.id === "child") return `lwf-c-${step.i}-used`;
    }
    if (m.includes("bought-out lot") || m.includes("pick the")) {
      const step = finishCtx ? currentStep() : null;
      if (step && step.id === "child") {
        const empty = viewHost().querySelector(`[id^="lwf-c-${step.i}-lot-"]`);
        const selects = [...viewHost().querySelectorAll(`select[id^="lwf-c-${step.i}-lot-"]`)];
        const missing = selects.find((el) => !el.value);
        if (missing) return missing.id;
        if (empty) return selects.length ? selects[selects.length - 1].id : `lwf-c-${step.i}-lot`;
        return `lwf-c-${step.i}-lot`;
      }
    }
    if (m.includes("inspect") || m.includes("consum") || m.includes("quantity") || m.includes("stock") || m.includes("left on") || m.includes("available")) return "lwf-insp";
    return "";
  }

  function setStatus(msg, kind) {
    clearTimeout(statusTimer);
    if (statusEl) statusEl.textContent = "";
    const sheetMsg = viewOpen() ? viewHost().querySelector(".lwf-sheet-msg") : null;
    if (sheetMsg) sheetMsg.textContent = "";
    if (!msg) {
      clearFieldErrors();
      hideToast();
      return;
    }
    if (kind === "error") {
      buzz([30, 50, 30]);
      if (!showFieldError(fieldForError(msg), msg)) toast(msg, "err");
      return;
    }
    clearFieldErrors();
    toast(msg, kind === "ok" ? "ok" : "info");
  }

  // ── sheet (shared m-sheet) ────────────────────────────────────────────────
  function viewOpen() {
    return desk.matches ? detailEl.classList.contains("has-view") : sheet.classList.contains("is-open");
  }

  function viewHost() {
    return desk.matches ? detailEl : sheet;
  }

  function headHtml(h) {
    const meta = (h.meta || []).filter((m) => m && m[1]);
    return `<div class="m-sheet__grab" aria-hidden="true"></div>
      <header class="lwf-head">
        <div class="lwf-head__copy">
          ${h.chip ? `<span class="lwf-head__kicker">${h.chip}</span>` : ""}
          <h2 id="lwf-sheet-title" class="lwf-head__title">${esc(h.title)}</h2>
          ${h.sub ? `<p class="lwf-head__name">${esc(h.sub)}</p>` : ""}
          ${meta.length ? `<p class="lwf-head__meta">${meta.map(([ic, t]) => {
            const fit = ic === "factory";
            return `<span class="lwf-head__chip${fit ? " lwf-head__chip--fit" : ""}"${fit ? ` title="${esc(t)}"` : ""}>${icon(ic, 16)}<span>${esc(t)}</span></span>`;
          }).join("")}</p>` : ""}
          ${h.mono ? `<p class="lwf-head__lot lwf-mono">${esc(h.mono)}</p>` : ""}
        </div>
        <button type="button" class="m-sheet__x" data-sf-sheet-close aria-label="Close">${icon("x")}</button>
      </header>`;
  }

  /** One step view. head: { chip, title, sub, meta: [[icon, text]], mono }. */
  function openSheet(kind, head, body, acts, tone) {
    stopTick();
    sheetKind = kind;
    const inner = `
        ${headHtml(head)}
        <p class="sf-status lwf-sheet-msg" role="status" aria-live="polite"></p>
        <div class="lwf-sheet__body">${body}</div>
        ${acts ? `<div class="lwf-sheet__acts">${acts}</div>` : ""}`;
    if (desk.matches) {
      if (!sheet.hidden) ui.sheetHide(sheet);
      detailEl.dataset.tone = tone || "";
      detailEl.classList.add("has-view");
      detailEl.innerHTML = `<div class="lwf-view lwf-sheet" role="region" aria-labelledby="lwf-sheet-title">${inner}</div>`;
      detailEl.scrollTop = 0;
    } else {
      sheet.dataset.tone = tone || "";
      const panel = sheet.classList.contains("is-open") && sheet.querySelector(".m-sheet__panel");
      if (panel) {
        // Already up: the next step swaps in place. A new panel would replay the slide-in.
        panel.innerHTML = inner;
        panel.scrollTop = 0;
      } else {
        sheet.innerHTML = `<button type="button" class="m-sheet__backdrop" aria-label="Close"></button>
          <div class="m-sheet__panel lwf-sheet" role="dialog" aria-modal="true" aria-labelledby="lwf-sheet-title">${inner}</div>`;
        // A sheet still closing is shown again, not left to its close timer.
        ui.sheetShow(sheet);
      }
    }
    const focus = viewHost().querySelector("[data-autofocus]");
    if (focus) setTimeout(() => focus.focus({ preventScroll: true }), 80);
    applyKeyboardInset();
  }

  // Phone keyboard: /lw does not load PhoneUI, so the sheet has to follow visualViewport itself.
  const phoneSheet = window.matchMedia("(max-width: 768px)");
  function kbInsetPx() {
    const vv = window.visualViewport;
    if (!vv) return 0;
    return Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  }
  function sheetTyping() {
    const el = document.activeElement;
    return !!(phoneSheet.matches && sheet.classList.contains("is-open") && el && el.closest("#lwf-sheet")
      && el.matches("input:not([type=checkbox]):not([type=radio]), textarea, select"));
  }
  function scrollFocusedInSheet() {
    const el = document.activeElement;
    if (!el || !el.closest("#lwf-sheet") || !el.matches("input, textarea, select")) return;
    const body = sheet.querySelector(".lwf-sheet__body") || sheet.querySelector(".m-sheet__panel");
    if (!body) return;
    const er = el.getBoundingClientRect();
    const br = body.getBoundingClientRect();
    if (er.bottom > br.bottom - 10) body.scrollTop += er.bottom - br.bottom + 16;
    else if (er.top < br.top + 8) body.scrollTop -= br.top - er.top + 12;
  }
  function applyKeyboardInset() {
    const open = phoneSheet.matches && sheet.classList.contains("is-open");
    const inset = open ? kbInsetPx() : 0;
    document.documentElement.style.setProperty("--m-kb-inset", inset + "px");
    const vvH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    // Focus alone is not enough: a phone can keep a field focused after the keyboard closes.
    const kbOpen = open && (inset > 72 || (sheetTyping() && vvH < 560));
    document.body.classList.toggle("m-kb-open", kbOpen);
    if (kbOpen) requestAnimationFrame(scrollFocusedInSheet);
  }
  function bindKeyboardInset() {
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener("resize", applyKeyboardInset);
      vv.addEventListener("scroll", applyKeyboardInset);
    }
    window.addEventListener("resize", applyKeyboardInset);
    document.addEventListener("focusin", applyKeyboardInset);
    document.addEventListener("focusout", () => setTimeout(applyKeyboardInset, 80));
  }
  bindKeyboardInset();

  /** X, backdrop, Escape or Back. Idle badge sheet closes and forgets the badge.
   *  Start / done with nothing running returns to "scan a QA tag". A running task just closes. */
  function release(kind) {
    stopTick();
    if (kind === "start") startCtx = null;
    if (kind === "finish") finishCtx = null;
    sheetKind = null;
    selectedId = null;
    rememberView(null);
    markSelected();
    if (operator && !openList.length && (kind === "start" || kind === "done" || kind === "info")) {
      openOperatorHome();
      return;
    }
    ui.sheetHide(sheet);
    renderPlaceholder();
    if (kind === "home") clearOperator();
  }

  function closeSheet() {
    release(sheetKind);
  }

  function dismissView() {
    release(sheetKind);
  }

  /** The right-hand panel when nothing is open: scan a badge. */
  function renderPlaceholder() {
    detailEl.classList.remove("has-view");
    detailEl.dataset.tone = "";
    detailEl.innerHTML = `<div class="sf-desk-empty lwf-placeholder">
        ${icon("user", 40)}
        <strong>Scan your badge</strong>
        <span>A running task opens as soon as the badge is scanned.</span>
        <button type="button" class="sf-btn sf-btn--primary" data-scan="badge">${icon("user")}Scan badge</button>
      </div>`;
  }

  function markSelected() {
    document.querySelectorAll(".lwf-pick").forEach((el) => {
      el.classList.toggle("is-on", Number(el.dataset.activity) === selectedId);
    });
  }

  new MutationObserver(() => {
    // Phone Back hides the sheet without going through dismissView.
    // release() nulls sheetKind before it hides, so this only sees a back gesture.
    if (!sheet.hidden || desk.matches || !sheetKind) return;
    release(sheetKind);
  }).observe(sheet, { attributes: true, attributeFilter: ["hidden"] });

  /** Bordered grid of label / value cells (Weighing's posted view). items: [label, html] or null. */
  function facts(items, acts) {
    const list = items.filter((x) => x && x[1] !== "" && x[1] != null);
    return `<section class="lwf-section">
        <div class="lwf-facts">${list.map(([k, v, cls]) =>
          `<div class="lwf-fact${cls ? " " + cls : ""}"><span>${esc(k)}</span><strong>${v}</strong></div>`).join("")}</div>
        ${acts ? `<div class="lwf-section__acts">${acts}</div>` : ""}
      </section>`;
  }

  function section(title, inner, aside) {
    return `<section class="lwf-section lwf-section--pad">
        <div class="lwf-section__head"><h3>${esc(title)}</h3>${aside ? `<span>${aside}</span>` : ""}</div>
        ${inner}
      </section>`;
  }

  function chip(kind, label) {
    return ui.statusChip(kind, label);
  }

  function taskBadge(task, label) {
    const t = TASKS[task] || {};
    return `<span class="lwf-task lwf-task--${t.tone || "insp"}">${icon(t.icon || "check-circle", 16)}${esc(label)}</span>`;
  }

  // ── operator + action bar ──────────────────────────────────────────────────
  function clearOperator() {
    operator = null;
    openList = [];
    startCtx = null;
    finishCtx = null;
    forgetBadge();
    renderBar();
  }

  function renderBar() {
    barEl.innerHTML = `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-scan="badge">${icon("user")}Scan badge</button>`;
    document.body.classList.add("has-actionbar");
  }

  /** Badge with nothing running: who is on the device, and a prompt to scan the bin. */
  function openOperatorHome() {
    if (!operator) return;
    if (openList.length) {
      openActive().catch((err) => setStatus(err.message || "Could not open the task", "error"));
      return;
    }
    selectedId = null;
    openSheet("home", { title: operator.label }, `
      <p class="lwf-muted">Nothing running. Scan the bin's QA tag to start.</p>`,
      `<button type="button" class="sf-btn sf-btn--ghost" id="lwf-operator-clear">Not you?</button>
       <button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-scan="tag" data-autofocus>${icon("qr-finder")}Scan QA tag</button>`);
    markSelected();
  }

  /** The operator's newest open task. One task at a time, so the badge skips the list. */
  async function openActive() {
    const a = openList[0];
    if (!a) {
      openOperatorHome();
      return;
    }
    selectedId = a.activityId;
    markSelected();
    await openFinish(a.activityId);
  }

  async function onBadge(code) {
    const data = await call(`/badge/${encodeURIComponent(code)}`);
    operator = { ...data.operator, badge: code };
    openList = data.open || [];
    rememberBadge(code);
    renderBar();
    buzz(30);
    const queued = pendingTag;
    pendingTag = null;
    if (queued && !openList.length) {
      await onTag(queued);
      return;
    }
    await openActive();
    if (queued) setStatus("End this task before scanning the next tag.", "error");
  }

  // ── QA tag history ─────────────────────────────────────────────────────────
  function tagBlock(tag, opts) {
    if (!tag) return "";
    const o = opts || {};
    const pct = tag.qty ? Math.min(100, Math.round((tag.inspected / tag.qty) * 100)) : 0;
    const events = (tag.events || []).slice().reverse();
    const list = o.hideEvents ? "" : events.length ? `<ul class="lwf-events">${events.map((e) => `
        <li class="lwf-event">
          <span class="lwf-event__dot lwf-event__dot--${(TASKS[e.task] || {}).tone || "insp"}${e.status === "open" ? " is-live" : ""}" aria-hidden="true"></span>
          <span class="lwf-event__body">
            <b>${esc(e.taskLabel)}${e.fromBin ? " <small>from bin</small>" : ""}</b>
            <small>${esc(e.operatorName)} · ${esc(fmtWhen(e.endedAt || e.startedAt))}${e.minutes ? " · " + esc(fmtDuration(e.minutes)) : ""}</small>
          </span>
          <span class="lwf-event__qty">${esc(e.status === "open" ? "running" : qtyLine(e, e.task))}</span>
        </li>`).join("")}</ul>` : `<p class="lwf-muted">Nothing done on this tag in laser welding yet.</p>`;
    const track = o.trackHref
      ? `<a class="lwf-history__track" href="${esc(o.trackHref)}" title="Open the tracking page for QA tag #${esc(tag.qdId)}">${icon("route", 14)}Open tracking</a>`
      : "";
    return `<div class="lwf-history">${section(o.title || `QA tag #${tag.qdId} history`, `
        <span class="lwf-bar" aria-hidden="true"><span style="width:${pct}%"></span></span>
        ${list}`, `${track}<span class="lwf-history__left"><b>${esc(tag.remaining)}</b> of ${esc(tag.qty)} left</span>`)}</div>`;
  }

  // ── start ──────────────────────────────────────────────────────────────────
  let startCtx = null;

  async function onTag(code) {
    if (!operator) {
      pendingTag = code;
      setStatus("Got the tag. Now scan your badge.");
      return;
    }
    if (openList.length) {
      if (sheetKind !== "finish") await openFinish(openList[0].activityId);
      setStatus("End this task before scanning the next tag.", "error");
      return;
    }
    const data = await call(`/tasks?code=${encodeURIComponent(code)}`);
    buzz(30);
    selectedId = null;
    markSelected();
    const first = (data.tasks || [])[0];
    const onlyMachine = first && (first.machines || []).length === 1 ? first.machines[0].id : null;
    startCtx = {
      code, data, choice: 0, machineId: onlyMachine, scans: {},
      supplierId: first && first.task === "inspection" ? first.defaultSupplierId : null,
      taskType: null, bomPicked: false, stage: null,
    };
    initStartStages();
    renderStart();
  }

  /** Start asks one thing at a time: process, then sub-assembly / BOM, then machine, then parts. */
  const START_STAGE_LABEL = { task: "Task", bom: "BOM", machine: "Machine", stock: "Stock", parts: "Parts", start: "Start" };

  function startTasks() {
    const tasks = (startCtx && startCtx.data && startCtx.data.tasks) || [];
    const seen = new Set();
    return tasks.filter((t) => {
      // Same BOM number can belong to different customers, so keep each BOM record.
      const key = t.bomId
        ? JSON.stringify([t.task, t.bomId, t.subAssemblyPartNo || "", t.targetLotId])
        : JSON.stringify([t.task, t.bomNo || "", t.subAssemblyPartNo || "", t.targetLotId, t.productName || ""]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function taskTypes() {
    const seen = [];
    startTasks().forEach((t) => {
      if (!seen.some((x) => x.task === t.task)) seen.push({ task: t.task, label: t.label });
    });
    return seen;
  }

  function bomOptions() {
    return startTasks()
      .map((t, i) => ({ t, i }))
      .filter((x) => !startCtx.taskType || x.t.task === startCtx.taskType);
  }

  function bomName(t) {
    const bits = [];
    if (t.subAssemblyPartNo) bits.push(t.subAssemblyPartNo);
    if (t.bomNo) bits.push(t.bomNo);
    if (!bits.length) bits.push(t.label);
    return bits.join(" · ");
  }

  function initStartStages() {
    const types = taskTypes();
    if (types.length === 1) startCtx.taskType = types[0].task;
    const opts = bomOptions();
    if (startCtx.taskType && opts.length === 1) {
      startCtx.choice = opts[0].i;
      startCtx.bomPicked = true;
    }
    const stages = startStages();
    startCtx.stage = stages[0] || "start";
  }

  /** Stages the operator still has to see. A stage with a single option is chosen for them and left out. */
  function startStages() {
    const stages = [];
    if (taskTypes().length > 1) stages.push("task");
    if (startCtx.taskType == null || bomOptions().length > 1) stages.push("bom");
    const t = startCtx.bomPicked ? chosenTask() : null;
    if (t && t.needsMachine && (t.machines || []).length > 1) stages.push("machine");
    if (t && t.task === "inspection" && (t.pools || []).length > 1) stages.push("stock");
    if (t && consumeChoice(t) && kitKids(t).length) stages.push("parts");
    const last = stages[stages.length - 1];
    if (!["machine", "stock", "parts"].includes(last)) stages.push("start");
    return stages;
  }

  function startStageReady(stage) {
    const t = chosenTask();
    if (stage === "task") return !!startCtx.taskType;
    if (stage === "bom") return !!startCtx.bomPicked;
    if (stage === "machine") return !!startCtx.machineId;
    if (stage === "parts") return kitReady(t);
    return true;
  }

  function goStartStage(delta) {
    const stages = startStages();
    const i = Math.max(0, stages.indexOf(startCtx.stage));
    const next = stages[i + delta];
    if (!next) return;
    startCtx.stage = next;
    renderStart();
  }

  function pickTaskType(task) {
    if (startCtx.taskType !== task) {
      startCtx.taskType = task;
      startCtx.bomPicked = false;
      startCtx.scans = {};
      const opts = bomOptions();
      if (opts.length === 1) {
        startCtx.choice = opts[0].i;
        startCtx.bomPicked = true;
      }
      const next = chosenTask();
      startCtx.machineId = next && (next.machines || []).length === 1 ? next.machines[0].id : null;
    }
    goStartStage(1);
  }

  function pickBom(i) {
    if (startCtx.choice !== i || !startCtx.bomPicked) {
      startCtx.choice = i;
      startCtx.bomPicked = true;
      startCtx.scans = {};
      const next = chosenTask();
      startCtx.machineId = next && (next.machines || []).length === 1 ? next.machines[0].id : null;
      if (next && next.task === "inspection") startCtx.supplierId = next.defaultSupplierId;
    }
    goStartStage(1);
  }

  function consumeChoice(t) {
    return !!(t && CONSUME_TASKS[t.task]);
  }

  function kitKids(t) {
    return (t && t.children) || [];
  }

  function scanKids(t) {
    return kitKids(t).filter((ch) => !ch.isBo);
  }

  /** How many parent pieces the scanned bins, and any bought-out stock, can make. */
  function kitCanMake(t) {
    let cap = isReworkChoice(t) ? (Number(t.qty) || 0) : null;
    kitKids(t).forEach((ch) => {
      const bom = Math.max(1, parseInt(ch.bomQty, 10) || 1);
      let left;
      if (ch.isBo) {
        if (ch.availableQty == null || ch.availableQty === "") return;
        left = Number(ch.availableQty) || 0;
      } else {
        const hit = startCtx && startCtx.scans && startCtx.scans[ch.partNo];
        if (!hit || hit.binRemaining == null || hit.binRemaining === "") return;
        left = Number(hit.binRemaining) || 0;
      }
      const made = Math.floor(left / bom);
      cap = cap == null ? made : Math.min(cap, made);
    });
    return cap == null ? 0 : Math.max(0, cap);
  }

  function startQtyHtml(t, d) {
    if (consumeChoice(t)) {
      const waiting = scanKids(t).some((ch) => !(startCtx.scans && startCtx.scans[ch.partNo]));
      const help = waiting ? "From the bins scanned so far" : "From the scanned part bins";
      return `<div class="lwf-ask"><p class="lwf-ask__kicker">Can produce</p><p class="lwf-ask__q">${esc(kitCanMake(t))} nos</p>
        <p class="lwf-ask__help">${esc(help)}</p></div>`;
    }
    const kicker = t.task === "inspection" ? "Pcs to inspect" : t.task === "packing" ? "Ready to pack" : t.task === "qa_disposition" ? "Waiting for QA" : "From this bin";
    return `<div class="lwf-ask"><p class="lwf-ask__kicker">${esc(kicker)}</p><p class="lwf-ask__q">${esc(t.qty)} nos</p>
      ${d.kind === "bin" ? `<p class="lwf-ask__help">${esc(d.binLabel)} bin · ${esc(d.binRemaining)} of ${esc(d.binQty)} in this bin${d.qdId ? ` · QA tag #${esc(d.qdId)}` : ""}</p>` : d.qdId ? `<p class="lwf-ask__help">QA tag #${esc(d.qdId)}${d.tag ? ` · ${esc(d.tag.remaining)} of ${esc(d.tag.qty)} left` : ""}</p>` : ""}</div>`;
  }

  function isReworkChoice(t) {
    return t && (t.task === "sa_rework" || t.task === "lw_rework");
  }

  function seedStartKit() {
    const t = chosenTask();
    if (!startCtx) return;
    startCtx.scans = startCtx.scans || {};
    if (!consumeChoice(t)) return;
    const allowed = new Set(scanKids(t).map((ch) => ch.partNo));
    Object.keys(startCtx.scans).forEach((pn) => {
      if (!allowed.has(pn)) delete startCtx.scans[pn];
    });
    const d = startCtx.data || {};
    if (isReworkChoice(t) || d.kind !== "bin" || (d.binKind && d.binKind !== "ok")) return;
    const part = String(d.partNo || "");
    if (part && allowed.has(part) && !startCtx.scans[part]) {
      startCtx.scans[part] = {
        scanCode: d.code || startCtx.code,
        lotId: d.lotId,
        lotNo: d.lotNo,
        binRemaining: d.binRemaining,
        locked: true,
      };
    }
  }

  function kitReady(t) {
    if (!consumeChoice(t)) return true;
    return scanKids(t).every((ch) => startCtx.scans && startCtx.scans[ch.partNo]);
  }

  function kitSection(t) {
    if (!consumeChoice(t)) return "";
    const kids = kitKids(t);
    if (!kids.length) return section("Parts", `<p class="lwf-muted">This BOM has no child lines.</p>`);
    const left = scanKids(t).filter((ch) => !(startCtx.scans && startCtx.scans[ch.partNo])).length;
    const hint = left ? `${left} still to scan` : "All required bins scanned";
    const rows = kids.map((ch) => {
      if (ch.isBo) {
        return `<div class="lwf-child lwf-child--bo" data-kit-part="${esc(ch.partNo)}" data-bo="1">
            <div class="lwf-child__top"><b>${esc(ch.partNo)}</b><span>${esc(ch.partName || "")}</span><small>×${esc(ch.bomQty)}</small></div>
            <p class="lwf-child__bin">Bought-out — pick lot at Finish</p>
          </div>`;
      }
      const hit = startCtx.scans && startCtx.scans[ch.partNo];
      const bin = hit
        ? `${hit.lotNo || "OK bin"} · ${hit.binRemaining == null ? "" : hit.binRemaining + " left"}`
        : "Scan this part's OK bin";
      const cls = hit ? " lwf-child--got" : " lwf-child--need";
      const action = hit
        ? `<span class="lwf-child__state">${icon("check-circle", 18)}Scanned</span>`
        : `<button type="button" class="sf-btn sf-btn--primary lwf-child__scan" data-part-scan="${esc(ch.partNo)}" aria-label="Scan OK bin for ${esc(ch.partNo)}">${icon("qr-finder", 18)}Scan</button>`;
      return `<div class="lwf-child${cls}" data-kit-part="${esc(ch.partNo)}">
          <div class="lwf-child__row">
            <div class="lwf-child__info">
              <div class="lwf-child__top"><b>${esc(ch.partNo)}</b>${ch.partName ? "" : `<small>×${esc(ch.bomQty)}</small>`}</div>
              ${ch.partName ? `<p class="lwf-child__name">${esc(ch.partName)} ×${esc(ch.bomQty)}</p>` : ""}
              <p class="lwf-child__bin">${esc(bin)}</p>
            </div>
            ${action}
          </div>
        </div>`;
    }).join("");
    return section("Parts to scan", rows, hint);
  }

  async function fillStartBin(code) {
    const t = chosenTask();
    if (!consumeChoice(t)) throw new Error("This task does not take part bins.");
    const info = await call(`/consume-bin?code=${encodeURIComponent(code)}`);
    const part = String(info.partNo || "");
    const ch = scanKids(t).find((row) => row.partNo === part);
    if (!ch) throw new Error(`${part} is not a child on this BOM`);
    const expected = startCtx.scanPart;
    startCtx.scanPart = null;
    if (expected && expected !== part) throw new Error(`That bin is ${part}. Scan the OK bin for ${expected}.`);
    const path = info.code || code;
    const taken = Object.entries(startCtx.scans || {}).find(([pn, hit]) =>
      pn !== part && (hit.scanCode === path || Number(hit.lotId) === Number(info.lotId)));
    if (taken) throw new Error("That bin is already scanned for another part");
    const d = startCtx.data || {};
    if (!isReworkChoice(t) && part === String(d.partNo || "") && path !== startCtx.code
        && Number(info.lotId) !== Number(d.lotId)) {
      throw new Error(`${part} must use the bin this task started from`);
    }
    startCtx.scans[part] = {
      scanCode: path,
      lotId: info.lotId,
      lotNo: info.lotNo,
      binRemaining: info.binRemaining,
      locked: !isReworkChoice(t) && part === String(d.partNo || ""),
    };
    buzz(30);
    setStatus(`Got ${part}`);
    renderStart();
  }

  function choiceLabel(t) {
    return [t.label, t.bomNo, t.subAssemblyPartNo].filter(Boolean).join(" · ");
  }

  function chosenTask() {
    const tasks = startTasks();
    return tasks[startCtx.choice || 0] || tasks[0] || null;
  }

  function sourceHead(d, chipHtml) {
    return {
      chip: chipHtml,
      title: d.partNo || "",
      sub: d.partName || "",
      meta: [
        d.kind === "bin" ? ["package", `${d.binLabel} bin`] : d.qdId ? ["tag", `QA tag #${d.qdId}`] : null,
        ["factory", d.supplierName || ""],
        ["user", operator ? operator.label : ""],
      ],
      mono: d.lotNo,
    };
  }

  /** Start header for Sub-Assembly / Laser Welding: the sub-assembly or BOM being made. */
  function assemblyHead(t, chipHtml, d) {
    const assembly = t && (consumeChoice(t) || t.subAssemblyPartNo || t.bomNo);
    if (!assembly) return sourceHead(d, chipHtml);
    const title = t.subAssemblyPartNo || t.bomNo || t.label;
    const sub = t.subAssemblyPartName && t.subAssemblyPartNo ? t.subAssemblyPartName : t.productName || "";
    return {
      chip: chipHtml,
      title,
      sub,
      meta: [
        t.bomNo && t.bomNo !== title ? ["layers", `BOM ${t.bomNo}`] : null,
        t.customerName ? ["factory", t.customerName] : null,
      ],
      mono: "",
    };
  }

  function sourceFacts(d, extra) {
    return facts([
      ...(extra || []),
      d.qdId ? ["QA tag", `#${esc(d.qdId)}`] : null,
      d.kind === "bin" ? ["Bin", esc(d.binLabel)] : null,
      d.kind === "bin" ? ["In this bin", `${esc(d.binRemaining)} of ${esc(d.binQty)}`] : null,
      d.tagQty != null ? ["Tag qty", esc(d.tagQty)] : null,
      d.tag ? ["Left on tag", esc(d.tag.remaining)] : null,
      ["Supplier", esc(d.supplierName || "")],
    ]);
  }

  function renderStart() {
    const d = startCtx.data;
    const tasks = startTasks();
    if (!tasks.length) {
      const emptyBin = d.kind === "bin" && Number(d.binRemaining) <= 0;
      const title = emptyBin ? "This bin is empty" : "Nothing to start";
      const note = d.note || "Nothing is pending on this tag.";
      const left = emptyBin
        ? `<p class="lwf-empty__left"><b>0</b> of ${esc(d.binQty)} left in this bin</p>`
        : "";
      openSheet("info", sourceHead(d, chip(emptyBin ? "danger" : "draft", emptyBin ? "Bin empty" : "Nothing to start")),
        `<div class="lwf-empty${emptyBin ? " lwf-empty--warn" : ""}">
           <span class="lwf-empty__icon" aria-hidden="true">${icon(emptyBin ? "alert-triangle" : "info", 32)}</span>
           <h3>${esc(title)}</h3>
           ${emptyBin ? "" : `<p>${esc(note)}</p>`}
           ${emptyBin ? `<p>Everything in it has been processed.</p>` : ""}
           ${left}
           <p class="lwf-empty__hint">Scan another bin to start a task.</p>
         </div>`,
        `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-sf-sheet-close data-autofocus>OK</button>`, "info");
      return;
    }
    const stages = startStages();
    if (!stages.includes(startCtx.stage)) startCtx.stage = stages[0];
    const stage = startCtx.stage;
    const t = startCtx.bomPicked ? chosenTask() : null;
    if (t) seedStartKit();
    const meta = (t && TASKS[t.task]) || {};
    const stageIdx = stages.indexOf(stage);
    const chain = stages.length > 1 ? `<div class="lwf-chain" aria-label="Start progress"><div class="lwf-chain__track">${stages.map((s, i) =>
      `${i ? `<span class="lwf-chain__line${i <= stageIdx ? " is-done" : ""}" aria-hidden="true"></span>` : ""}<span class="lwf-chain__step${i < stageIdx ? " is-done" : i === stageIdx ? " is-now" : ""}"><span class="lwf-chain__dot">${i < stageIdx ? icon("check", 14) : i + 1}</span>${esc(START_STAGE_LABEL[s] || s)}</span>`).join("")}</div><div class="lwf-chain__bar" aria-hidden="true"><span style="width:${Math.round(((stageIdx + 1) / stages.length) * 100)}%"></span></div><p class="lwf-chain__cap">Step ${stageIdx + 1} of ${stages.length}</p></div>` : "";

    const chosen = [];
    if (t && t.needsMachine && startCtx.machineId && stage !== "machine") {
      const m = (t.machines || []).find((x) => String(x.id) === String(startCtx.machineId));
      if (m) chosen.push(["Machine", m.name || m.label || m.code || `Machine ${m.id}`]);
    }
    const chosenHtml = chosen.length ? `<div class="lwf-memory">${chosen.map(([k, v]) =>
      `<div class="lwf-memory__row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("")}</div>` : "";

    const qtyLine = t ? startQtyHtml(t, d) : "";

    let body = "";
    if (stage === "task") {
      body = `<div class="lwf-ask"><p class="lwf-ask__q">Which task?</p></div>
        <fieldset class="lwf-choice"><legend class="lwf-sr">Task</legend>
        ${taskTypes().map((row) => `<button type="button" class="lwf-lot${row.task === startCtx.taskType ? " is-on" : ""}" data-start-type="${esc(row.task)}">
          <span>${esc(row.label)}</span><span class="lwf-lot__radio" aria-hidden="true"></span></button>`).join("")}
        </fieldset>`;
    } else if (stage === "bom") {
      const opts = bomOptions();
      const label = startCtx.taskType === "laser_welding" || startCtx.taskType === "lw_rework" ? "Which BOM?" : "Which sub-assembly?";
      body = `<div class="lwf-ask"><p class="lwf-ask__q">${label}</p></div>
        <fieldset class="lwf-choice"><legend class="lwf-sr">${label}</legend>
        ${opts.map(({ t: row, i }) => `<button type="button" class="lwf-lot${startCtx.bomPicked && i === startCtx.choice ? " is-on" : ""}" data-start-bom="${i}">
          <span>${esc(bomName(row))}${row.customerName ? `<small>${esc(row.customerName)}</small>` : ""}${row.productName ? `<small>${esc(row.productName)}</small>` : ""}</span>
          <b class="lwf-mono">${esc(row.qty)}</b></button>`).join("")}
        </fieldset>`;
    } else if (stage === "machine") {
      body = `<div class="lwf-ask"><p class="lwf-ask__q">Which machine?</p></div>
        <fieldset class="lwf-choice"><legend class="lwf-sr">Machine</legend>
        ${(t.machines || []).map((m) => `<button type="button" class="lwf-lot${String(m.id) === String(startCtx.machineId) ? " is-on" : ""}" data-start-machine="${esc(m.id)}">
          <span>${esc(m.name || m.label || m.code || ("Machine " + m.id))}</span><span class="lwf-lot__radio" aria-hidden="true"></span></button>`).join("")}
        </fieldset>`;
    } else if (stage === "stock") {
      body = `<div class="lwf-ask"><p class="lwf-ask__q">Stock from which supplier?</p></div>
        <fieldset class="lwf-choice"><legend class="lwf-sr">Stock from</legend>
        ${(t.pools || []).map((p) => `<button type="button" class="lwf-lot${p.supplierId === startCtx.supplierId ? " is-on" : ""}" data-start-supplier="${esc(p.supplierId)}">
          <span>${esc(p.supplierName)}</span><b class="lwf-mono">${esc(p.availableQty)}</b></button>`).join("")}
        </fieldset>`;
    } else if (stage === "parts") {
      body = `${qtyLine}${kitSection(t)}`;
    } else {
      body = qtyLine;
    }

    const last = stageIdx === stages.length - 1;
    const ready = startStageReady(stage) && (!last || ((!t || !t.needsMachine || !!startCtx.machineId) && (!t || kitReady(t))));
    const back = stageIdx > 0
      ? `<button type="button" class="sf-btn sf-btn--ghost" id="lwf-start-back">Back</button>`
      : `<button type="button" class="sf-btn sf-btn--ghost" data-sf-sheet-close>Cancel</button>`;
    const forward = last
      ? `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" id="lwf-start"${ready ? " data-autofocus" : " disabled"}>${icon("play")}Start ${esc((t && t.label) || "task")}</button>`
      : `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" id="lwf-start-next"${ready ? "" : " disabled"}>Next</button>`;
    const headLabel = t ? `Ready · ${t.label}` : "Ready";
    const headTask = t || (startCtx.taskType && bomOptions().length === 1 ? bomOptions()[0].t : null);
    const head = headTask && (headTask.subAssemblyPartNo || headTask.bomNo)
      ? assemblyHead(headTask, chip("pending", headLabel), d)
      : {
          chip: chip("pending", headLabel),
          title: startCtx.taskType ? ((taskTypes().find((x) => x.task === startCtx.taskType) || {}).label || "Start") : "Choose task",
          sub: "",
          meta: [],
          mono: "",
        };
    openSheet("start", consumeChoice(headTask) || (headTask && (headTask.subAssemblyPartNo || headTask.bomNo)) || taskTypes().some((x) => x.task === "sub_assembly" || x.task === "laser_welding") ? head : sourceHead(d, chip("pending", headLabel)),
      `${chain}${chosenHtml}${body}`,
      `<div class="lwf-sheet__btns">${back}${forward}</div>`,
      meta.tone || "");

    const host = viewHost();
    host.querySelectorAll("[data-start-type]").forEach((el) => el.addEventListener("click", () => pickTaskType(el.dataset.startType)));
    host.querySelectorAll("[data-start-bom]").forEach((el) => el.addEventListener("click", () => pickBom(Number(el.dataset.startBom))));
    host.querySelectorAll("[data-start-machine]").forEach((el) => el.addEventListener("click", () => {
      startCtx.machineId = el.dataset.startMachine;
      renderStart();
    }));
    host.querySelectorAll("[data-start-supplier]").forEach((el) => el.addEventListener("click", () => {
      startCtx.supplierId = Number(el.dataset.startSupplier);
      renderStart();
    }));
  }

  async function doStart() {
    const t = chosenTask();
    if (!t || !operator) return;
    if (openList.length) {
      await openFinish(openList[0].activityId);
      setStatus("End this task before scanning the next tag.", "error");
      return;
    }
    if (t.needsMachine && !startCtx.machineId) {
      setStatus("Pick the machine.", "error");
      return;
    }
    if (consumeChoice(t) && !kitReady(t)) {
      setStatus("Scan every required part before Start.", "error");
      return;
    }
    const partName = startCtx.data.partName || "";
    const body = { badge: operator.badge, code: startCtx.code, task: t.task };
    if (t.task === "inspection") {
      body.supplierId = startCtx.supplierId != null ? startCtx.supplierId : t.defaultSupplierId;
    } else {
      body.targetLotId = t.targetLotId;
      if (t.bomId) body.bomId = t.bomId;
      if (t.subAssemblyPartNo) body.subAssemblyPartNo = t.subAssemblyPartNo;
      if (startCtx.machineId) body.machineId = Number(startCtx.machineId);
      if (consumeChoice(t)) {
        body.scans = scanKids(t).map((ch) => ({
          partNo: ch.partNo,
          scanCode: startCtx.scans[ch.partNo].scanCode,
        }));
      }
    }
    const data = await call("/start", { method: "POST", body });
    const a = { ...data.activity, partName: (data.activity && data.activity.partName) || partName };
    startCtx = null;
    openList = [a];
    buzz([40, 30, 40]);
    setList("running");
    loadList();
    await openFinish(a.activityId);
  }

  // ── finish ─────────────────────────────────────────────────────────────────
  let finishCtx = null;

  let finishDraft = null;
  let finishStep = 0;

  async function openFinish(activityId) {
    finishCtx = await call(`/activity/${activityId}`);
    finishDraft = null;
    finishStep = 0;
    renderFinish();
  }

  function qtyField(id, label, tone, max) {
    return `<label class="lwf-field lwf-field--qty${tone ? " lwf-field--" + tone : ""}" for="${id}">
        <span>${label}</span>
        <input id="${id}" type="number" inputmode="numeric" pattern="[0-9]*" min="0" ${max ? `max="${max}"` : ""} step="1" placeholder="0" />
      </label>`;
  }

  function remarkField(id, label) {
    return `<label class="lwf-field" id="${id}-wrap" for="${id}" hidden><span>${label}</span><input id="${id}" type="text" maxlength="250" placeholder="Required" /></label>`;
  }

  function packStockError(itemCode, qty, kind) {
    if (!(qty > 0) || !itemCode) return;
    const pm = (finishCtx && finishCtx.packMaterials) || {};
    const list = kind === "tray" ? (pm.trays || []) : (pm.cartons || []);
    const hit = list.find((it) => String(it.itemCode || "").trim() === String(itemCode).trim());
    const avail = hit ? Number(hit.availableQty) || 0 : 0;
    if (qty > avail) throw new Error(`Only ${avail} of ${itemCode} available`);
  }

  function packSelect(kind, items, mappedCode) {
    const list = items || [];
    if (!list.length && !mappedCode) return "";
    const opts = [`<option value="">None</option>`].concat(list.map((it) => {
      const code = String(it.itemCode || "").trim();
      const sel = code && code === mappedCode ? " selected" : "";
      return `<option value="${esc(code)}"${sel}>${esc(it.label || code)} (avail ${esc(it.availableQty || 0)})</option>`;
    }));
    const label = kind === "tray" ? "Tray" : "Carton";
    return `<div class="lwf-grid lwf-grid--pack">
        <label class="lwf-field" for="lwf-${kind}-item"><span>${label}</span><select id="lwf-${kind}-item"${mappedCode ? " disabled" : ""}>${opts.join("")}</select></label>
        ${qtyField(`lwf-${kind}-qty`, "Qty")}
      </div>`;
  }

  function boLotSelect(ch, i, selected, line, taken) {
    const lots = ch.lots || [];
    const id = line == null ? `lwf-c-${i}-lot` : `lwf-c-${i}-lot-${line}`;
    const usedElsewhere = taken || new Set();
    const opts = [`<option value="">Pick lot…</option>`].concat(lots
      .filter((lot) => String(lot.lotId || "") === String(selected || "") || !usedElsewhere.has(String(lot.lotId || "")))
      .map((lot) => {
        const lotId = String(lot.lotId || "");
        const sel = lotId && lotId === String(selected || "") ? " selected" : "";
        return `<option value="${esc(lotId)}"${sel}>${esc(lot.newLotNo || lotId)} · ${esc(lot.totalOkayed || 0)} OK</option>`;
      }));
    return `<label class="lwf-field" for="${id}"><span>Bought-out lot${line == null ? "" : ` ${line + 1}`}</span>
        <select id="${id}" data-bo-lot="${line == null ? 0 : line}">${opts.join("")}</select></label>`;
  }

  function emptyBoLine(used) {
    return { lotId: "", used: used || 0, scrap: 0, scrapRemark: "", usedTouched: false };
  }

  function boLinesOf(d) {
    if (!d.boLines || !d.boLines.length) {
      d.boLines = [{ lotId: d.lotId || "", used: d.used || 0, scrap: d.scrap || 0, scrapRemark: d.scrapRemark || "", usedTouched: !!d.usedTouched }];
    }
    return d.boLines;
  }

  function boLineUsed(line) {
    return !!(line.lotId || Number(line.used) > 0 || Number(line.scrap) > 0 || String(line.scrapRemark || "").trim());
  }

  function childBlock(ch, i) {
    const bin = ch.isBo ? ""
      : (ch.locked || ch.scanCode) ? `${ch.lotNo || "OK bin"} · ${ch.binRemaining == null ? "" : ch.binRemaining + " left"}`
        : "Scan this part's OK bin";
    return `<div class="lwf-child${ch.locked || ch.scanCode ? " lwf-child--got" : ""}${ch.isBo ? " lwf-child--bo" : ""}" data-child data-part="${esc(ch.partNo)}" data-bo="${ch.isBo ? 1 : 0}" data-locked="${ch.locked ? 1 : 0}" data-bom="${esc(ch.bomQty)}" data-scan="${esc(ch.scanCode || "")}" data-lot="${esc(ch.childLotId || "")}" data-left="${esc(ch.binRemaining == null ? "" : ch.binRemaining)}">
        <div class="lwf-child__top"><b>${esc(ch.partNo)}</b><span>${esc(ch.partName || "")}</span><small>×${esc(ch.bomQty)}</small></div>
        ${ch.isBo ? boLotSelect(ch, i) : `<p class="lwf-child__bin">${esc(bin)}</p>`}
        <div class="lwf-grid">${qtyField(`lwf-c-${i}-used`, "Used")}${ch.isBo ? "" : qtyField(`lwf-c-${i}-qa`, "QA", "qa")}${qtyField(`lwf-c-${i}-scrap`, "Scrap", "bad")}</div>
        <div class="lwf-remarks">${ch.isBo ? "" : remarkField(`lwf-c-${i}-qa-remark`, "QA remark")}${remarkField(`lwf-c-${i}-scrap-remark`, "Scrap remark")}</div>
      </div>`;
  }

  function finishCap() {
    const a = finishCtx.activity;
    const lot = finishCtx.lot || {};
    if (a.task === "packing") return Number(lot.totalOkayed) || 0;
    if (a.task === "qa_disposition") return Number(lot.totalQa) || 0;
    return Number(lot.availableQty) || 0;
  }

  function qtyWord() {
    const task = finishCtx.activity.task;
    if (task === "packing") return "consumed";
    if (task === "lw_cleaning") return "cleaned";
    if (task === "laser_welding" || task === "lw_rework") return "welded";
    if (task === "sa_rework") return "reworked";
    if (CONSUME_TASKS[task]) return "assembled";
    return "inspected";
  }

  function qtyQuestion() {
    const task = finishCtx.activity.task;
    if (task === "sa_rework") return "How many did you rework?";
    if (task === "laser_welding" || task === "lw_rework") return "How many did you weld?";
    if (CONSUME_TASKS[task]) return "How many did you assemble?";
    if (task === "packing") return "How many are you packing?";
    if (task === "lw_cleaning") return "How many did you clean?";
    return "How many did you inspect?";
  }

  function initFinishDraft() {
    const a = finishCtx.activity;
    const lot = finishCtx.lot;
    const mins = minutesSince(a.startedAt);
    const cap = lot ? finishCap() : 0;
    finishDraft = {
      qty: cap,
      qa: 0,
      scrap: 0,
      passed: cap,
      rework: 0,
      qaRemark: "",
      scrapRemark: "",
      reworkRemark: "",
      hours: Math.floor(mins / 60),
      mins: mins % 60,
      ot: false,
      qualityOpen: false,
      trayItem: "",
      cartonItem: "",
      trayQty: 0,
      cartonQty: 0,
      children: (finishCtx.children || []).map((ch) => ({
        used: Math.max(0, (Number(ch.bomQty) || 0) * cap),
        usedTouched: false,
        qa: 0,
        scrap: 0,
        qaRemark: "",
        scrapRemark: "",
        issuesOpen: false,
        lotId: ch.childLotId || "",
        scan: ch.scanCode || "",
        lotNo: ch.lotNo || "",
        left: ch.binRemaining,
        boLines: ch.isBo ? [{
          lotId: ch.childLotId || "",
          used: Math.max(0, (Number(ch.bomQty) || 0) * cap),
          scrap: 0,
          scrapRemark: "",
          usedTouched: false,
        }] : null,
      })),
    };
    const pm = finishCtx.packMaterials || {};
    const map = pm.mapping || {};
    if (pm.hasMapping) {
      finishDraft.trayItem = String(map.trayItemCode || "").trim();
      finishDraft.cartonItem = String(map.cartonItemCode || "").trim();
    }
  }

  function finishSteps() {
    const a = finishCtx.activity;
    if (!finishCtx.lot) return [];
    const steps = [];
    if (a.task === "qa_disposition") steps.push({ id: "decide", group: "Decide", label: "Decide" });
    else {
      steps.push({ id: "qty", group: CONSUME_TASKS[a.task] ? "Assembly" : "Qty", label: CONSUME_TASKS[a.task] ? "Assembly" : "Qty" });
      if (CONSUME_TASKS[a.task]) {
        (finishCtx.children || []).forEach((ch, i) => {
          steps.push({ id: "child", i, group: "Parts", label: `Part ${i + 1}` });
        });
      }
      if (a.task === "packing") steps.push({ id: "pack", group: "Pack", label: "Pack" });
    }
    steps.push({ id: "review", group: "Save", label: "Save" });
    return steps;
  }

  function chainGroups() {
    const seen = [];
    finishSteps().forEach((s) => { if (!seen.includes(s.group)) seen.push(s.group); });
    return seen;
  }

  function currentStep() {
    return finishSteps()[finishStep] || { id: "review", group: "Save" };
  }

  function snapshotFinish() {
    if (!finishDraft) return;
    const step = currentStep();
    if (document.getElementById("lwf-weld") || document.getElementById("lwf-insp")) {
      finishDraft.qty = num(document.getElementById("lwf-weld") ? "lwf-weld" : "lwf-insp");
    }
    if (document.getElementById("lwf-qa")) finishDraft.qa = num("lwf-qa");
    if (document.getElementById("lwf-scrap") && step.id !== "decide") finishDraft.scrap = num("lwf-scrap");
    if (document.getElementById("lwf-passed")) finishDraft.passed = num("lwf-passed");
    if (document.getElementById("lwf-rework")) finishDraft.rework = num("lwf-rework");
    if (document.getElementById("lwf-scrap") && step.id === "decide") finishDraft.scrap = num("lwf-scrap");
    if (document.getElementById("lwf-qa-remark")) finishDraft.qaRemark = val("lwf-qa-remark");
    if (document.getElementById("lwf-scrap-remark")) finishDraft.scrapRemark = val("lwf-scrap-remark");
    if (document.getElementById("lwf-rework-remark")) finishDraft.reworkRemark = val("lwf-rework-remark");
    if (document.getElementById("lwf-hours")) finishDraft.hours = parseInt(val("lwf-hours"), 10) || 0;
    if (document.getElementById("lwf-mins")) finishDraft.mins = parseInt(val("lwf-mins"), 10) || 0;
    const ot = document.getElementById("lwf-ot");
    if (ot) finishDraft.ot = !!ot.checked;
    const trayItem = document.getElementById("lwf-tray-item");
    const cartonItem = document.getElementById("lwf-carton-item");
    if (trayItem) finishDraft.trayItem = String(trayItem.value || "").trim();
    if (cartonItem) finishDraft.cartonItem = String(cartonItem.value || "").trim();
    if (document.getElementById("lwf-tray-qty")) finishDraft.trayQty = num("lwf-tray-qty");
    if (document.getElementById("lwf-carton-qty")) finishDraft.cartonQty = num("lwf-carton-qty");
    if (step.id === "child") {
      const i = step.i;
      const d = finishDraft.children[i];
      if (!d) return;
      if (document.getElementById(`lwf-c-${i}-used`)) d.used = num(`lwf-c-${i}-used`);
      if (document.getElementById(`lwf-c-${i}-qa`)) d.qa = num(`lwf-c-${i}-qa`);
      if (document.getElementById(`lwf-c-${i}-scrap`)) d.scrap = num(`lwf-c-${i}-scrap`);
      if (document.getElementById(`lwf-c-${i}-qa-remark`)) d.qaRemark = val(`lwf-c-${i}-qa-remark`);
      if (document.getElementById(`lwf-c-${i}-scrap-remark`)) d.scrapRemark = val(`lwf-c-${i}-scrap-remark`);
      const lotSel = document.getElementById(`lwf-c-${i}-lot`);
      if (lotSel) d.lotId = String(lotSel.value || "");
      const ch = finishCtx.children[i];
      if (ch && ch.isBo && d.boLines) {
        d.boLines.forEach((line, j) => {
          const sel = document.getElementById(`lwf-c-${i}-lot-${j}`);
          if (sel) line.lotId = String(sel.value || "");
          if (document.getElementById(`lwf-c-${i}-used-${j}`)) line.used = num(`lwf-c-${i}-used-${j}`);
          if (document.getElementById(`lwf-c-${i}-scrap-${j}`)) line.scrap = num(`lwf-c-${i}-scrap-${j}`);
          if (document.getElementById(`lwf-c-${i}-scrap-${j}-remark`)) line.scrapRemark = val(`lwf-c-${i}-scrap-${j}-remark`);
        });
        syncBoTotals(d);
      }
    }
  }

  function syncBoTotals(d) {
    const lines = boLinesOf(d).filter(boLineUsed);
    d.used = lines.reduce((sum, line) => sum + (Number(line.used) || 0), 0);
    d.scrap = lines.reduce((sum, line) => sum + (Number(line.scrap) || 0), 0);
    d.lotId = (lines[0] && lines[0].lotId) || "";
    d.scrapRemark = lines.map((line) => line.scrapRemark || "").filter(Boolean).join("; ");
  }

  function refillChildUsed() {
    (finishDraft.children || []).forEach((d, i) => {
      const bom = Number((finishCtx.children[i] || {}).bomQty) || 0;
      if ((finishCtx.children[i] || {}).isBo && d.boLines) {
        if (d.boLines.length === 1 && !d.boLines[0].usedTouched) {
          d.boLines[0].used = bom && finishDraft.qty ? bom * finishDraft.qty : 0;
        }
        syncBoTotals(d);
        return;
      }
      if (d.usedTouched) return;
      d.used = bom && finishDraft.qty ? bom * finishDraft.qty : 0;
    });
  }

  function stepperField(id, value, max) {
    return `<div class="lwf-stepper">
        <button type="button" data-step="-1" data-for="${id}" aria-label="Decrease">−</button>
        <input id="${id}" type="number" inputmode="numeric" pattern="[0-9]*" min="0" ${max ? `max="${max}"` : ""} step="1" value="${esc(value || 0)}" />
        <button type="button" data-step="1" data-for="${id}" aria-label="Increase">+</button>
      </div>`;
  }

  function chainHtml() {
    const groups = chainGroups();
    const now = currentStep().group;
    const nowIdx = Math.max(0, groups.indexOf(now));
    const bits = [];
    groups.forEach((g, i) => {
      if (i) bits.push(`<span class="lwf-chain__line${i <= nowIdx ? " is-done" : ""}" aria-hidden="true"></span>`);
      const state = i < nowIdx ? " is-done" : i === nowIdx ? " is-now" : "";
      bits.push(`<span class="lwf-chain__step${state}"><span class="lwf-chain__dot">${i < nowIdx ? icon("check", 14) : i + 1}</span>${esc(g)}</span>`);
    });
    const steps = finishSteps();
    const step = currentStep();
    let cap = `Step ${nowIdx + 1} of ${groups.length}`;
    if (step.id === "child") {
      const kids = finishCtx.children || [];
      cap += ` · Part ${step.i + 1} of ${kids.length}`;
    }
    if (step.id === "review") cap += " · Check and save";
    return `<div class="lwf-chain" aria-label="Finish progress">${`<div class="lwf-chain__track">${bits.join("")}</div>`}<div class="lwf-chain__bar" aria-hidden="true"><span style="width:${Math.round(((nowIdx + 1) / groups.length) * 100)}%"></span></div><p class="lwf-chain__cap">${esc(cap)}</p></div>`;
  }

  function memoryHtml() {
    const step = currentStep();
    if (step.id === "qty" || step.id === "decide" || step.id === "review") return "";
    const rows = [];
    const steps = finishSteps();
    steps.forEach((s, idx) => {
      if (idx >= finishStep || s.id === "review") return;
      if (s.id === "child" && step.id === "child" && s.i === step.i) return;
      rows.push({ idx, line: memoryLine(s) });
    });
    if (!rows.length) return "";
    const last = rows[rows.length - 1];
    const earlier = rows.length - 1;
    const line = earlier ? `${earlier} earlier · ${last.line}` : last.line;
    return `<div class="lwf-memory"><button type="button" class="lwf-memory__row" data-goto="${last.idx}"><span>${esc(line)}</span><b>Edit</b></button></div>`;
  }

  function memoryLine(step) {
    const d = finishDraft;
    if (step.id === "qty") {
      const word = CONSUME_TASKS[finishCtx.activity.task] ? "assembled" : qtyWord();
      return `${d.qty} ${word} · ${d.qa || 0} QA · ${d.scrap || 0} scrap`;
    }
    if (step.id === "child") {
      const ch = finishCtx.children[step.i];
      const c = d.children[step.i];
      if (ch.isBo) {
        const names = boLinesOf(c).filter(boLineUsed).map((line) => {
          const lot = (ch.lots || []).find((l) => String(l.lotId) === String(line.lotId));
          return lot ? (lot.newLotNo || line.lotId) : line.lotId;
        }).filter(Boolean);
        const lotBit = names.length ? ` · ${names.join(", ")}` : "";
        return `${ch.partNo}${lotBit} · used ${c.used} · ${c.scrap || 0} scrap`;
      }
      const qaBit = ` · ${c.qa || 0} QA`;
      return `${ch.partNo} · used ${c.used}${qaBit} · ${c.scrap || 0} scrap`;
    }
    if (step.id === "quality") {
      const ok = Math.max(0, d.qty - d.qa - d.scrap);
      return `${ok} OK · ${d.qa} QA · ${d.scrap} scrap`;
    }
    if (step.id === "pack") return `Tray ${d.trayQty || 0} · carton ${d.cartonQty || 0}`;
    if (step.id === "decide") return `${d.passed} passed · ${d.scrap} scrap · ${d.rework} rework`;
    if (step.id === "time") return `${fmtDuration((d.hours || 0) * 60 + (d.mins || 0))}${d.ot ? " · overtime" : ""}`;
    return step.label;
  }

  function issuesFields(prefix, qa, scrap, qaRemark, scrapRemark, showQa) {
    return `<div class="lwf-grid lwf-grid--2">${showQa ? qtyField(`${prefix}qa`, "QA", "qa") : ""}${qtyField(`${prefix}scrap`, "Scrap", "bad")}</div>
      <div class="lwf-remarks">${showQa ? remarkField(`${prefix}qa-remark`, "QA remark") : ""}${remarkField(`${prefix}scrap-remark`, "Scrap remark")}</div>`;
  }

  /** Sub-Assembly jobs are identified by the sub-assembly being built, not the child bin that started them. */
  function isSaJob(a) {
    return !!a && ["sub_assembly", "sa_rework", "sa_inspection"].includes(a.task) && !!a.subAssemblyPartNo;
  }

  /** Laser welding jobs are identified by the BOM being built, not the child bin that started them. */
  function isLwJob(a) {
    return !!a && ["laser_welding", "lw_rework"].includes(a.task) && !!a.bomNo;
  }

  function isAssemblyJob(a) {
    return isSaJob(a) || isLwJob(a);
  }

  function shownPartNo(a) {
    if (isSaJob(a)) return a.subAssemblyPartNo;
    if (isLwJob(a)) return a.bomNo;
    return a.partNo || "";
  }

  function shownPartName(a) {
    if (isSaJob(a)) return a.subAssemblyPartName || "";
    if (isLwJob(a)) return a.productName || "";
    return a.partName || "";
  }

  /** How much of the part's OK bin is still left, as a bar like the QA tag history. */
  function partBinProgress(ch) {
    if (ch.isBo || ch.binRemaining == null || ch.binRemaining === "" || !Number(ch.binQty)) return "";
    const qty = Number(ch.binQty);
    const left = Math.max(0, Math.min(qty, Number(ch.binRemaining)));
    const pct = Math.min(100, Math.round(((qty - left) / qty) * 100));
    return `<div class="lwf-part__progress">
              <span class="lwf-bar" role="progressbar" aria-label="Pieces taken out of this part's bin" aria-valuemin="0" aria-valuemax="${qty}" aria-valuenow="${qty - left}"><span style="width:${pct}%"></span></span>
              <span class="lwf-part__left"><b>${esc(left)}</b> of ${esc(qty)} left</span>
            </div>`;
  }

  /** Every BOM part used by a Sub-Assembly or Laser Welding job, with the lot it was taken from. */
  function partsBlock(children) {
    const kids = children || [];
    if (!kids.length) return section("Parts", `<p class="lwf-muted">This BOM has no child parts.</p>`);
    const rows = kids.map((ch) => {
      const name = String(ch.partName || "").replace(/\s+/g, " ").trim();
      let source;
      if (ch.isBo) {
        source = `Bought-out${ch.availableQty == null || ch.availableQty === "" ? "" : ` · ${esc(ch.availableQty)} available`}`;
      } else if (ch.lotNo || ch.scanCode) {
        source = `${esc(ch.lotNo || "OK bin")}${ch.binRemaining == null || ch.binRemaining === "" ? "" : ` · ${esc(ch.binRemaining)} left`}`;
      } else {
        source = "No bin scanned";
      }
      const binCode = String(ch.scanCode || "").replace(/^.*\/lwbin\//i, "").replace(/[/?#].*$/, "");
      const tagPage = binCode ? `/lw/bins?codes=${encodeURIComponent(binCode)}` : "";
      const qr = binCode && !ch.isBo && ui
        ? ui.qrButton({
            img: `${API}/bin-qr/${encodeURIComponent(binCode)}.png`,
            code: ch.lotNo || binCode,
            title: `${ch.partNo} · OK bin`,
            sub: [name, ch.lotNo].filter(Boolean).join(" · "),
            printHref: `${tagPage}&print=1`,
            pageHref: tagPage,
            trackHref: `/lwbin/${encodeURIComponent(binCode)}`,
          })
        : "";
      return `<div class="lwf-child lwf-part${ch.isBo ? " lwf-child--bo" : ""}">
          <div class="lwf-part__info">
            <div class="lwf-child__top"><b>${esc(ch.partNo)}</b>${ch.isBo ? `<span>Bought-out</span>` : ""}<small>×${esc(ch.bomQty)}</small></div>
            ${name ? `<p class="lwf-child__name">${esc(name)}</p>` : ""}
            <p class="lwf-child__bin lwf-mono">${source}</p>
            ${partBinProgress(ch)}
          </div>
          ${qr}
        </div>`;
    }).join("");
    return section(`Parts (${kids.length})`, `<div class="lwf-parts">${rows}</div>`);
  }

  function renderQtyCard() {
    const a = finishCtx.activity;
    const cap = finishCap();
    const id = CONSUME_TASKS[a.task] ? "lwf-weld" : "lwf-insp";
    const showIssues = a.task !== "lw_cleaning";
    const partLine = [shownPartNo(a), shownPartName(a)].filter(Boolean).join(" · ");
    const bomLine = isSaJob(a) && (finishCtx.bomNo || a.bomNo)
      ? `<p class="lwf-ask__help lwf-ask__dup">BOM ${esc(finishCtx.bomNo || a.bomNo)}${a.productName ? ` · ${esc(a.productName)}` : ""}</p>`
      : "";
    return `<section class="lwf-ask">
        <p class="lwf-ask__kicker">${esc(a.taskLabel || "Assembly")}</p>
        <h3 class="lwf-ask__q">${esc(qtyQuestion())}</h3>
        <p class="lwf-ask__help lwf-ask__dup">${esc(partLine)}</p>
        ${bomLine}
        ${stepperField(id, finishDraft.qty, cap)}
        ${showIssues ? `<div class="lwf-grid lwf-grid--2">${qtyField("lwf-qa", "QA", "qa")}${qtyField("lwf-scrap", "Scrap", "bad")}</div>
        <div class="lwf-remarks">${remarkField("lwf-qa-remark", "QA remark")}${remarkField("lwf-scrap-remark", "Scrap remark")}</div>` : ""}
      </section>`;
  }

  function childNeed(i) {
    const bom = Number((finishCtx.children[i] || {}).bomQty) || 0;
    return bom * (Number(finishDraft.qty) || 0);
  }

  function childGood(d, isBo) {
    return (Number(d.used) || 0) - (isBo ? 0 : (Number(d.qa) || 0)) - (Number(d.scrap) || 0);
  }

  function childNeedHtml(i, d, isBo) {
    const need = childNeed(i);
    const good = childGood(d, isBo);
    const ok = good === need;
    return `<p class="lwf-need${ok ? " is-ok" : " is-bad"}" id="lwf-c-${i}-need">Need <b>${esc(need)}</b> good · now <b>${esc(good)}</b></p>`;
  }

  function renderChildCard(i) {
    const ch = finishCtx.children[i];
    const d = finishDraft.children[i];
    const kids = finishCtx.children.length;
    const scanned = ch.isBo || d.scan || ch.locked || ch.scanCode;
    const bin = ch.isBo ? ""
      : scanned ? `<p class="lwf-ask__help lwf-mono">${esc(d.lotNo || ch.lotNo || "OK bin")}${d.left != null && d.left !== "" ? ` · ${esc(d.left)} left` : ""} · scanned</p>`
        : `<p class="lwf-callout lwf-callout--warn">${icon("alert-triangle")}<span>Scan this part's OK bin, then continue.</span></p>`;
    const qtyLabel = ch.isBo ? "Qty taken" : "Used";
    return `<section class="lwf-ask" data-child data-part="${esc(ch.partNo)}" data-bo="${ch.isBo ? 1 : 0}" data-locked="${ch.locked ? 1 : 0}" data-bom="${esc(ch.bomQty)}" data-scan="${esc(d.scan || ch.scanCode || "")}" data-lot="${esc(d.lotId || ch.childLotId || "")}" data-left="${esc(d.left == null ? "" : d.left)}">
        <p class="lwf-ask__kicker">Part ${i + 1} of ${kids}${ch.isBo ? " · bought-out" : ""}</p>
        <h3 class="lwf-ask__q">${esc(ch.partNo)}</h3>
        <p class="lwf-ask__help">${esc(ch.partName || "")} ×${esc(ch.bomQty)}</p>
        ${ch.isBo ? boLinesHtml(ch, i, d) : `${bin}
        <p class="lwf-ask__help">${qtyLabel}</p>
        ${stepperField(`lwf-c-${i}-used`, d.used)}
        ${issuesFields(`lwf-c-${i}-`, d.qa, d.scrap, d.qaRemark, d.scrapRemark, true)}`}
      </section>`;
  }

  function boLinesHtml(ch, i, d) {
    const lines = boLinesOf(d);
    const lots = ch.lots || [];
    const chosen = new Set(lines.map((line) => String(line.lotId || "")).filter(Boolean));
    const blocks = lines.map((line, j) => {
      const taken = new Set([...chosen].filter((id) => id !== String(line.lotId || "")));
      const remove = lines.length > 1
        ? `<button type="button" class="lwf-bo-line__remove" data-bo-remove="${j}" data-bo-child="${i}">${icon("x", 16)}Remove</button>`
        : "";
      return `<div class="lwf-bo-line" data-bo-line="${j}">
          <div class="lwf-bo-line__head">${lines.length > 1 ? `<span>Lot ${j + 1}</span>` : "<span></span>"}${remove}</div>
          ${boLotSelect(ch, i, line.lotId, j, taken)}
          <p class="lwf-ask__help">Qty taken</p>
          ${stepperField(`lwf-c-${i}-used-${j}`, line.used)}
          ${qtyField(`lwf-c-${i}-scrap-${j}`, "Scrap", "bad")}
          ${remarkField(`lwf-c-${i}-scrap-${j}-remark`, "Scrap remark")}
        </div>`;
    }).join("");
    const canAdd = lines.length < lots.length && lots.some((lot) => !chosen.has(String(lot.lotId || "")));
    const add = canAdd
      ? `<button type="button" class="sf-btn sf-btn--ghost lwf-bo-add" data-bo-add="${i}">${icon("plus", 16)}Add another LBO lot</button>`
      : "";
    return `${blocks}${add}`;
  }

  function renderQualityCard() {
    const d = finishDraft;
    const ok = Math.max(0, d.qty - d.qa - d.scrap);
    const packing = finishCtx.activity.task === "packing";
    return `<section class="lwf-ask">
        <p class="lwf-ask__kicker">${packing ? "Packed pieces" : "Finished pieces"}</p>
        <h3 class="lwf-ask__q">Of the ${esc(d.qty)} you ${esc(qtyWord())}, how many need QA or scrap?</h3>
        <div class="lwf-tiles lwf-tiles--stack">
          <button type="button" class="lwf-tile${!d.qualityOpen ? " is-on" : ""}" data-quality="0">${icon("check-circle", 18)} All ${esc(d.qty)} OK</button>
          <button type="button" class="lwf-tile is-warn${d.qualityOpen ? " is-on" : ""}" data-quality="1">Some need QA or scrap</button>
        </div>
        ${d.qualityOpen ? `${issuesFields("lwf-", d.qa, d.scrap, d.qaRemark, d.scrapRemark, true)}<p class="lwf-split" id="lwf-split"></p>` : `<p class="lwf-ask__help">Split · <b>${esc(ok)}</b> OK · 0 QA · 0 scrap</p>`}
      </section>`;
  }

  function renderDecideCard() {
    const total = finishCap();
    return `<section class="lwf-ask">
        <p class="lwf-ask__kicker">QA decision</p>
        <h3 class="lwf-ask__q">How should these ${esc(total)} pieces be decided?</h3>
        <p class="lwf-ask__help">Passed, scrap and rework must add up to ${esc(total)}.</p>
        <div class="lwf-grid">${qtyField("lwf-passed", "Passed", "ok", total)}${qtyField("lwf-scrap", "Scrap", "bad")}${qtyField("lwf-rework", "Rework", "qa")}</div>
        <div class="lwf-meter" id="lwf-meter" data-total="${esc(total)}"><span class="lwf-bar"><span></span></span><span class="lwf-meter__txt"></span></div>
        <div class="lwf-remarks">${remarkField("lwf-scrap-remark", "Scrap remark")}${remarkField("lwf-rework-remark", "Rework remark")}</div>
      </section>`;
  }

  function renderPackCard() {
    const pm = finishCtx.packMaterials || {};
    const map = pm.mapping || {};
    const trayCode = pm.hasMapping ? String(map.trayItemCode || "").trim() : "";
    const cartonCode = pm.hasMapping ? String(map.cartonItemCode || "").trim() : "";
    const showCarton = !(pm.hasMapping && !cartonCode);
    return `<section class="lwf-ask">
        <p class="lwf-ask__kicker">Packing material</p>
        <h3 class="lwf-ask__q">Which tray and carton did you use?</h3>
        ${packSelect("tray", pm.trays, trayCode || finishDraft.trayItem)}${showCarton ? packSelect("carton", pm.cartons, cartonCode || finishDraft.cartonItem) : ""}
      </section>`;
  }

  function otFlagHtml() {
    const a = finishCtx.activity;
    const on = !!finishDraft.ot;
    return `<section class="lwf-otflag" aria-label="Overtime">
        <div class="lwf-otflag__meta">
          <span>Time on this job</span>
          <b id="lwf-elapsed">${esc(fmtDuration(minutesSince(a.startedAt)))}</b>
        </div>
        <label class="lwf-ot"><span>Overtime</span><input id="lwf-ot" type="checkbox"${on ? " checked" : ""} /></label>
      </section>`;
  }

  function reviewFacts(step) {
    const d = finishDraft;
    if (step.id === "qty") {
      const word = qtyWord();
      return [[word.charAt(0).toUpperCase() + word.slice(1), d.qty], ["QA", d.qa || 0], ["Scrap", d.scrap || 0]];
    }
    if (step.id === "decide") return [["Passed", d.passed || 0], ["Scrap", d.scrap || 0], ["Rework", d.rework || 0]];
    return null;
  }

  function renderTimeCard() {
    const a = finishCtx.activity;
    return `<section class="lwf-ask">
        <p class="lwf-ask__kicker">Time taken</p>
        <h3 class="lwf-ask__q">How long did this take?</h3>
        <p class="lwf-ask__help">Started ${esc(fmtClock(a.startedAt))}</p>
        <div class="lwf-grid lwf-grid--2">${qtyField("lwf-hours", "Hours")}${qtyField("lwf-mins", "Minutes", "", 59)}</div>
        ${otFlagHtml()}
        <p class="lwf-ask__help">You can change this if the clock is wrong.</p>
      </section>`;
  }

  function renderReviewCard() {
    const steps = finishSteps();
    return `<div class="lwf-review">${steps.filter((s) => s.id !== "review").map((s) => {
      const idx = steps.indexOf(s);
      const facts = reviewFacts(s);
      const body = facts
        ? `<span class="lwf-review__facts">${facts.map(([k, v]) => `<span><small>${esc(k)}</small><b>${esc(v)}</b></span>`).join("")}</span>`
        : `<span><small>${esc(s.label)}</small>${esc(memoryLine(s))}</span>`;
      return `<button type="button" class="lwf-review__card${facts ? " lwf-review__card--facts" : ""}" data-goto="${idx}">${body}<b>Edit</b></button>`;
    }).join("")}</div>
      ${otFlagHtml()}
      <button type="button" class="lwf-cancel-quiet" id="lwf-cancel-task">Cancel task</button>`;
  }

  function fillVisibleDraft() {
    const step = currentStep();
    const set = (id, value) => { const el = document.getElementById(id); if (el && value != null && value !== "") el.value = String(value); };
    if (step.id === "qty") {
      set(CONSUME_TASKS[finishCtx.activity.task] ? "lwf-weld" : "lwf-insp", finishDraft.qty);
      set("lwf-qa", finishDraft.qa);
      set("lwf-scrap", finishDraft.scrap);
      set("lwf-qa-remark", finishDraft.qaRemark);
      set("lwf-scrap-remark", finishDraft.scrapRemark);
    }
    if (step.id === "child") {
      const i = step.i;
      const d = finishDraft.children[i];
      set(`lwf-c-${i}-used`, d.used);
      set(`lwf-c-${i}-qa`, d.qa);
      set(`lwf-c-${i}-scrap`, d.scrap);
      set(`lwf-c-${i}-qa-remark`, d.qaRemark);
      set(`lwf-c-${i}-scrap-remark`, d.scrapRemark);
      const lotSel = document.getElementById(`lwf-c-${i}-lot`);
      if (lotSel) lotSel.value = String(d.lotId || "");
      if ((finishCtx.children[i] || {}).isBo) {
        boLinesOf(d).forEach((line, j) => {
          const sel = document.getElementById(`lwf-c-${i}-lot-${j}`);
          if (sel) sel.value = String(line.lotId || "");
          set(`lwf-c-${i}-used-${j}`, line.used);
          set(`lwf-c-${i}-scrap-${j}`, line.scrap);
          set(`lwf-c-${i}-scrap-${j}-remark`, line.scrapRemark);
        });
      }
    }
    if (step.id === "decide") {
      set("lwf-passed", finishDraft.passed);
      set("lwf-scrap", finishDraft.scrap);
      set("lwf-rework", finishDraft.rework);
      set("lwf-scrap-remark", finishDraft.scrapRemark);
      set("lwf-rework-remark", finishDraft.reworkRemark);
    }
    if (step.id === "pack") {
      set("lwf-tray-qty", finishDraft.trayQty);
      set("lwf-carton-qty", finishDraft.cartonQty);
    }
    if (step.id === "time") {
      set("lwf-hours", finishDraft.hours);
      set("lwf-mins", finishDraft.mins);
    }
  }

  function renderFinish() {
    const a = finishCtx.activity;
    const lot = finishCtx.lot;
    const meta = TASKS[a.task] || {};
    if (lot && !finishDraft) initFinishDraft();
    let body = "";
    if (!lot) {
      const note = finishCtx.note || `This lot has nothing left for ${esc(a.taskLabel)}. Someone may have finished it from the hub. Cancel this task to close it.`;
      body = `<p class="lwf-callout lwf-callout--warn">${icon("alert-triangle")}<span>${esc(note)}</span></p>`;
    } else {
      const step = currentStep();
      if (step.id === "qty") body = renderQtyCard();
      else if (step.id === "child") body = renderChildCard(step.i);
      else if (step.id === "quality") body = renderQualityCard();
      else if (step.id === "decide") body = renderDecideCard();
      else if (step.id === "pack") body = renderPackCard();
      else if (step.id === "time") body = renderTimeCard();
      else body = renderReviewCard();
      body = `${chainHtml()}${memoryHtml()}${body}`;
    }
    const step = lot ? currentStep() : null;
    const first = finishStep <= 0;
    const last = step && step.id === "review";
    const buttons = !lot
      ? `<button type="button" class="sf-btn sf-btn--ghost lwf-danger" id="lwf-cancel-task">${icon("x")}Cancel task</button>`
      : `${first
          ? `<button type="button" class="sf-btn sf-btn--ghost lwf-danger" id="lwf-cancel-task">${icon("x")}Cancel task</button>`
          : `<button type="button" class="sf-btn sf-btn--ghost" id="lwf-back">Back</button>`}
         ${last
          ? `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" id="lwf-save">${icon("check")}Save</button>`
          : `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" id="lwf-next">Next</button>`}`;
    // The required quantity stays in the pinned action bar, above Back and Next, so it is visible while the part is filled in.
    const needBar = lot && step && step.id === "child" && finishDraft && finishCtx.children[step.i]
      ? `<div class="lwf-need-bar">${childNeedHtml(step.i, finishDraft.children[step.i], !!finishCtx.children[step.i].isBo)}</div>`
      : "";
    const acts = `${needBar}<div class="lwf-sheet__btns">${buttons}</div>`;
    const saJob = isSaJob(a);
    const assemblyJob = isAssemblyJob(a);
    openSheet("finish", {
      chip: chip("waiting", `Running · ${a.taskLabel}`),
      title: shownPartNo(a),
      sub: lot && finishStep ? "" : shownPartName(a),
      meta: lot && finishStep ? [] : [
        assemblyJob ? ["layers", saJob && (finishCtx.bomNo || a.bomNo) ? `BOM ${finishCtx.bomNo || a.bomNo}` : ""] : ["tag", a.qdId ? `QA tag #${a.qdId}` : ""],
        a.task === "inspection" && a.supplierName ? ["factory", a.supplierName] : null,
        ["user", String(a.operatorName || (operator && operator.label) || "").split(" (")[0]],
      ],
      mono: lot && finishStep ? "" : assemblyJob ? "" : a.lotNo,
    }, body, acts, meta.tone);
    if (!lot) return;
    fillVisibleDraft();
    viewHost().querySelectorAll(".lwf-field input, .lwf-field select, .lwf-stepper input").forEach((el) => {
      const clear = () => { if (el.id !== "lwf-insp") clearFieldError(el.id); };
      el.addEventListener("input", clear);
      if (el.tagName === "SELECT") el.addEventListener("change", clear);
    });
    wireRemarks();
    wireSplit();
    wireMeter();
    wireCaps();
    viewHost().querySelectorAll("[id$='-used'], [id*='-used-']").forEach((usedEl) => {
      usedEl.addEventListener("input", () => {
        const step = currentStep();
        if (step.id !== "child" || !finishDraft.children[step.i]) return;
        finishDraft.children[step.i].usedTouched = true;
        const match = /-used-(\d+)$/.exec(usedEl.id);
        const lines = finishDraft.children[step.i].boLines;
        if (match && lines && lines[Number(match[1])]) lines[Number(match[1])].usedTouched = true;
      });
    });
    viewHost().querySelectorAll("[data-bo-lot]").forEach((sel) => {
      sel.addEventListener("change", () => {
        snapshotFinish();
        renderFinish();
      });
    });
    wireChildNeed();
    const firstQty = viewHost().querySelector(".lwf-stepper input, .lwf-grid input");
    // Phones: focusing the qty field opens the keyboard over the form.
    if (firstQty && desk.matches) setTimeout(() => firstQty.focus({ preventScroll: true }), 120);
    if (currentStep().id === "review" || document.getElementById("lwf-elapsed")) startTick(finishCtx.activity.startedAt);
  }

  function validateStep() {
    snapshotFinish();
    const step = currentStep();
    const a = finishCtx.activity;
    if (step.id === "qty") {
      const cap = finishCap();
      if (finishDraft.qty <= 0) throw new Error("Enter the quantity");
      if (finishDraft.qty > cap) throw new Error(`Only ${cap} can be processed from this bin`);
      if (a.task !== "lw_cleaning" && a.task !== "qa_disposition") {
        if (finishDraft.qa + finishDraft.scrap > finishDraft.qty) throw new Error("QA and scrap are more than the quantity");
        if (finishDraft.qa > 0 && !finishDraft.qaRemark) throw new Error("QA remark is required when QA > 0");
        if (finishDraft.scrap > 0 && !finishDraft.scrapRemark) throw new Error("Scrap remark is required when scrap > 0");
      }
      refillChildUsed();
    }
    if (step.id === "child") {
      const ch = finishCtx.children[step.i];
      const d = finishDraft.children[step.i];
      if (!ch.isBo && !(d.scan || ch.scanCode || ch.locked)) throw new Error(`Scan the OK bin for ${ch.partNo}`);
      if (ch.isBo) {
        validateBoLines(ch, step.i, d);
      } else {
        if (!(d.scan || ch.scanCode || ch.locked)) throw new Error(`Scan the OK bin for ${ch.partNo}`);
        if (d.used <= 0) throw new Error(`Enter the used quantity for ${ch.partNo}`);
        if (d.qa + d.scrap > d.used) throw new Error(`${ch.partNo}: QA + scrap cannot exceed used`);
        const need = childNeed(step.i);
        const good = childGood(d, ch.isBo);
        if (good !== need) throw new Error(`${ch.partNo}: need ${need} good pieces for this quantity`);
        if (d.left != null && d.left !== "" && d.used > Number(d.left)) throw new Error(`Only ${d.left} left in the bin of ${ch.partNo}`);
        if (d.qa > 0 && !d.qaRemark) throw new Error(`QA remark is required for ${ch.partNo}`);
        if (d.scrap > 0 && !d.scrapRemark) throw new Error(`Scrap remark is required for ${ch.partNo}`);
      }
    }
    if (step.id === "decide") {
      const sum = finishDraft.passed + finishDraft.scrap + finishDraft.rework;
      if (sum !== finishCap()) throw new Error(`Passed + Scrap + Rework must equal ${finishCap()} (now ${sum})`);
      if (finishDraft.scrap > 0 && !finishDraft.scrapRemark) throw new Error("Scrap remark is required when scrap > 0");
      if (finishDraft.rework > 0 && !finishDraft.reworkRemark) throw new Error("Rework remark is required when rework > 0");
    }
    if (step.id === "pack") {
      if (finishDraft.trayQty > 0 && !finishDraft.trayItem) throw new Error("Select a tray item");
      if (finishDraft.cartonQty > 0 && !finishDraft.cartonItem) throw new Error("Select a carton item");
      packStockError(finishDraft.trayItem, finishDraft.trayQty, "tray");
      packStockError(finishDraft.cartonItem, finishDraft.cartonQty, "carton");
    }
  }

  function validateBoLines(ch, i, d) {
    const lines = boLinesOf(d);
    const active = lines.map((line, j) => ({ line, j })).filter(({ line, j }) => boLineUsed(line) || (j === 0 && lines.length === 1));
    if (!active.length) throw new Error(`Pick the bought-out lot for ${ch.partNo}`);
    const seen = new Set();
    active.forEach(({ line, j }) => {
      if (!line.lotId) throw new Error(`Pick the bought-out lot for ${ch.partNo}`);
      if (seen.has(String(line.lotId))) throw new Error(`Duplicate bought-out lot for ${ch.partNo}`);
      seen.add(String(line.lotId));
      if (Number(line.used) <= 0) throw new Error(`Enter the used quantity for ${ch.partNo}`);
      if (Number(line.scrap) > Number(line.used)) throw new Error(`${ch.partNo}: scrap cannot exceed qty taken`);
      if (Number(line.scrap) > 0 && !String(line.scrapRemark || "").trim()) throw new Error(`Scrap remark is required for ${ch.partNo}`);
      const lot = (ch.lots || []).find((l) => String(l.lotId) === String(line.lotId));
      if (!lot) throw new Error(`That lot is not a bought-out lot for ${ch.partNo}`);
      const okayed = Number(lot.totalOkayed) || 0;
      if (Number(line.used) > okayed) throw new Error(`Only ${okayed} okayed in that lot of ${ch.partNo}`);
    });
    syncBoTotals(d);
    const need = childNeed(i);
    const good = childGood(d, true);
    if (good !== need) throw new Error(`${ch.partNo}: need ${need} good pieces for this quantity`);
  }

  function goFinish(delta) {
    if (delta > 0) validateStep();
    else snapshotFinish();
    const next = finishStep + delta;
    if (next < 0 || next >= finishSteps().length) return;
    finishStep = next;
    renderFinish();
  }

  function jumpFinish(idx) {
    snapshotFinish();
    finishStep = idx;
    renderFinish();
  }

  function onFinishUi(e) {
    const stepBtn = e.target.closest("[data-step]");
    if (stepBtn) {
      const input = document.getElementById(stepBtn.dataset.for);
      if (!input) return;
      const max = Number(input.max) || 999999;
      const next = Math.max(0, Math.min(max, (parseInt(input.value, 10) || 0) + Number(stepBtn.dataset.step)));
      input.value = String(next);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    const setBtn = e.target.closest("[data-qty-set]");
    if (setBtn) {
      const input = document.getElementById(setBtn.dataset.for);
      if (!input) return;
      input.value = String(setBtn.dataset.qtySet);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    const addBo = e.target.closest("[data-bo-add]");
    if (addBo && finishDraft) {
      snapshotFinish();
      const i = Number(addBo.dataset.boAdd);
      const d = finishDraft.children[i];
      const lines = boLinesOf(d);
      const good = lines.reduce((sum, line) => sum + Math.max(0, (Number(line.used) || 0) - (Number(line.scrap) || 0)), 0);
      lines.push(emptyBoLine(Math.max(0, childNeed(i) - good)));
      syncBoTotals(d);
      renderFinish();
      return;
    }
    const removeBo = e.target.closest("[data-bo-remove]");
    if (removeBo && finishDraft) {
      snapshotFinish();
      const d = finishDraft.children[Number(removeBo.dataset.boChild)];
      const lines = boLinesOf(d);
      if (lines.length > 1) lines.splice(Number(removeBo.dataset.boRemove), 1);
      syncBoTotals(d);
      renderFinish();
      return;
    }
    const lotBtn = e.target.closest("[data-lot]");
    if (lotBtn && finishDraft) {
      snapshotFinish();
      const child = finishDraft.children[Number(lotBtn.dataset.child)];
      child.lotId = String(child.lotId || "") === String(lotBtn.dataset.lot) ? "" : lotBtn.dataset.lot;
      renderFinish();
      return;
    }
    const issueBtn = e.target.closest("[data-issues]");
    if (issueBtn && finishDraft) {
      snapshotFinish();
      const d = finishDraft.children[Number(issueBtn.dataset.child)];
      d.issuesOpen = issueBtn.dataset.issues === "1";
      if (!d.issuesOpen) { d.qa = 0; d.scrap = 0; }
      renderFinish();
      return;
    }
    const qBtn = e.target.closest("[data-quality]");
    if (qBtn && finishDraft) {
      snapshotFinish();
      finishDraft.qualityOpen = qBtn.dataset.quality === "1";
      if (!finishDraft.qualityOpen) { finishDraft.qa = 0; finishDraft.scrap = 0; }
      renderFinish();
      return;
    }
    const jump = e.target.closest("[data-goto]");
    if (jump) jumpFinish(Number(jump.dataset.goto));
  }

  /** As they type past the available quantity, the field itself says so. */
  function wireCaps() {
    const a = finishCtx && finishCtx.activity;
    const lot = finishCtx && finishCtx.lot;
    if (!a || !lot || a.task === "qa_disposition") return;
    if (CONSUME_TASKS[a.task] && document.getElementById("lwf-weld")) {
      watchCap("lwf-weld", Number(lot.availableQty), `Only ${lot.availableQty} can be processed`);
      return;
    }
    if (!document.getElementById("lwf-insp")) return;
    const cap = Number(a.task === "packing" ? lot.totalOkayed : lot.availableQty);
    const word = a.task === "packing" ? "consumed" : a.task === "lw_cleaning" ? "cleaned" : "inspected";
    watchCap("lwf-insp", cap, `Only ${cap} can be ${word}`);
  }

  function watchCap(id, cap, msg) {
    const el = document.getElementById(id);
    if (!el || !Number.isFinite(cap)) return;
    let over = false;
    el.addEventListener("input", () => {
      const n = parseInt(el.value, 10);
      if (Number.isFinite(n) && n > cap) {
        if (!over) buzz([30, 50, 30]);
        showFieldError(id, msg, { shake: !over, focus: false });
        over = true;
      } else if (over) {
        clearFieldError(id);
        over = false;
      }
    });
  }

  function wireChildNeed() {
    const step = currentStep();
    if (step.id !== "child" || !finishDraft) return;
    const i = step.i;
    const ch = finishCtx.children[i];
    const out = document.getElementById(`lwf-c-${i}-need`);
    if (!out || !ch) return;
    const sync = () => {
      snapshotFinish();
      const d = finishDraft.children[i];
      const need = childNeed(i);
      const good = childGood(d, ch.isBo);
      out.classList.toggle("is-ok", good === need);
      out.classList.toggle("is-bad", good !== need);
      out.innerHTML = `Need <b>${esc(need)}</b> good · now <b>${esc(good)}</b>`;
    };
    [`lwf-c-${i}-used`, `lwf-c-${i}-qa`, `lwf-c-${i}-scrap`].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("input", sync);
    });
    viewHost().querySelectorAll(`[id^="lwf-c-${i}-used-"], [id^="lwf-c-${i}-scrap-"]`).forEach((el) => {
      if (el.id.includes("remark")) return;
      el.addEventListener("input", sync);
    });
  }

  function wireRemarks() {
    viewHost().querySelectorAll(".lwf-field--qa input, .lwf-field--bad input, #lwf-rework").forEach((qEl) => {
      const wrap = document.getElementById(`${qEl.id}-remark-wrap`);
      if (!wrap) return;
      const sync = () => { wrap.hidden = !(parseInt(qEl.value, 10) > 0); };
      qEl.addEventListener("input", sync);
      sync();
    });
  }

  function wireWeldFill() {}

  function childConsumptions() {
    const out = [];
    (finishCtx.children || []).forEach((ch, i) => {
      const d = finishDraft.children[i];
      if (ch.isBo) {
        boLinesOf(d).filter(boLineUsed).forEach((line) => {
          out.push({
            partNo: ch.partNo,
            consumedQty: line.used,
            qaQty: 0,
            scrapQty: line.scrap || 0,
            qaRemark: "",
            scrapRemark: line.scrapRemark || "",
            scanCode: "",
            childLotId: Number(line.lotId || 0) || null,
          });
        });
        return;
      }
      out.push({
        partNo: ch.partNo,
        consumedQty: d.used,
        qaQty: d.qa || 0,
        scrapQty: d.scrap || 0,
        qaRemark: d.qaRemark || "",
        scrapRemark: d.scrapRemark || "",
        scanCode: d.scan || ch.scanCode || "",
        childLotId: d.lotId || ch.childLotId || null,
      });
    });
    return out;
  }

  async function fillChildBin(code) {
    const info = await call(`/consume-bin?code=${encodeURIComponent(code)}`);
    snapshotFinish();
    const kids = finishCtx.children || [];
    const i = kids.findIndex((ch) => ch.partNo === info.partNo && !ch.isBo);
    if (i < 0) throw new Error(`${info.partNo} is not a child on this BOM`);
    const ch = kids[i];
    if (ch.locked) throw new Error(`${info.partNo} was already scanned at Start`);
    ch.scanCode = info.code;
    ch.childLotId = info.lotId;
    ch.lotNo = info.lotNo;
    ch.binRemaining = info.binRemaining;
    if (finishDraft && finishDraft.children[i]) {
      finishDraft.children[i].scan = info.code;
      finishDraft.children[i].lotId = info.lotId;
      finishDraft.children[i].lotNo = info.lotNo;
      finishDraft.children[i].left = info.binRemaining;
    }
    const idx = finishSteps().findIndex((s) => s.id === "child" && s.i === i);
    if (idx >= 0) finishStep = idx;
    buzz(30);
    setStatus(`Got ${info.partNo}`);
    renderFinish();
  }

  function wireSplit() {
    const out = document.getElementById("lwf-split");
    if (!out) return;
    const packing = finishCtx.activity.task === "packing";
    const sync = () => {
      const total = finishDraft ? finishDraft.qty : 0;
      const qa = num("lwf-qa");
      const scrap = num("lwf-scrap");
      const ok = total - qa - scrap;
      if (!total) { out.innerHTML = ""; return; }
      if (ok < 0) { out.innerHTML = `<span class="lwf-pill lwf-pill--bad">QA + Scrap is more than ${total}</span>`; return; }
      out.innerHTML = [
        `<span class="lwf-pill lwf-pill--ok">${ok} ${packing ? "packed" : "OK"}</span>`,
        qa ? `<span class="lwf-pill lwf-pill--qa">${qa} QA</span>` : "",
        scrap ? `<span class="lwf-pill lwf-pill--bad">${scrap} scrap</span>` : "",
      ].join("");
    };
    ["lwf-qa", "lwf-scrap"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("input", sync);
    });
    sync();
  }

  function wireMeter() {
    const box = document.getElementById("lwf-meter");
    if (!box) return;
    const total = Number(box.dataset.total) || 0;
    const bar = box.querySelector(".lwf-bar span");
    const txt = box.querySelector(".lwf-meter__txt");
    const sync = () => {
      const sum = num("lwf-passed") + num("lwf-scrap") + num("lwf-rework");
      bar.style.width = `${total ? Math.min(100, Math.round((sum / total) * 100)) : 0}%`;
      box.classList.toggle("is-ok", sum === total);
      box.classList.toggle("is-over", sum > total);
      txt.textContent = sum === total ? `All ${total} decided` : sum > total ? `${sum - total} too many` : `${total - sum} of ${total} still to decide`;
    };
    ["lwf-passed", "lwf-scrap", "lwf-rework"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("input", sync);
    });
    sync();
  }

  let timeEdited = false;
  function startTick(startedAt) {
    stopTick();
    const elapsed = minutesSince(startedAt);
    timeEdited = finishDraft ? ((finishDraft.hours || 0) * 60 + (finishDraft.mins || 0)) !== elapsed : false;
    ["lwf-hours", "lwf-mins"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("input", () => { timeEdited = true; });
    });
    tickTimer = setInterval(() => {
      const mins = minutesSince(startedAt);
      const el = document.getElementById("lwf-elapsed");
      if (el) el.textContent = fmtDuration(mins);
      if (!timeEdited) {
        const h = document.getElementById("lwf-hours");
        const m = document.getElementById("lwf-mins");
        if (h) h.value = String(Math.floor(mins / 60));
        if (m) m.value = String(mins % 60);
      }
    }, 30000);
  }

  function stopTick() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
  }

  function collectFinish() {
    snapshotFinish();
    const a = finishCtx.activity;
    const total = Math.max(1, minutesSince(a.startedAt));
    const body = { timeTakenMinutes: total, otFlag: finishDraft.ot ? "Y" : "N" };
    const scrap = finishDraft.scrap || 0;
    if (scrap > 0 && !finishDraft.scrapRemark) throw new Error("Scrap remark is required when scrap > 0");
    body.scrapQty = scrap;
    body.scrapRemark = finishDraft.scrapRemark || "";
    if (a.task === "qa_disposition") {
      body.qaPassed = finishDraft.passed || 0;
      body.reworkQty = finishDraft.rework || 0;
      body.reworkRemark = finishDraft.reworkRemark || "";
      if (body.reworkQty > 0 && !body.reworkRemark) throw new Error("Rework remark is required when rework > 0");
      const sum = body.qaPassed + scrap + body.reworkQty;
      if (sum !== Number(finishCtx.lot.totalQa)) throw new Error(`Passed + Scrap + Rework must equal ${finishCtx.lot.totalQa} (now ${sum})`);
      return body;
    }
    if (CONSUME_TASKS[a.task]) {
      const qty = finishDraft.qty || 0;
      const cap = Number(finishCtx.lot.availableQty);
      if (qty <= 0) throw new Error("Enter the quantity");
      if (qty > cap) throw new Error(`Only ${cap} can be processed from this bin`);
      body.qaQty = finishDraft.qa || 0;
      body.qaRemark = finishDraft.qaRemark || "";
      if (body.qaQty + scrap > qty) throw new Error("QA and scrap are more than the quantity");
      if (body.qaQty > 0 && !body.qaRemark) throw new Error("QA remark is required when QA > 0");
      if (a.task === "sa_rework" || a.task === "lw_rework") body.reworkQty = qty;
      else body.weldQty = qty;
      body.inspectedQty = qty;
      body.consumptions = childConsumptions();
      body.consumptions.forEach((row) => {
        if (!row.consumedQty) throw new Error(`Enter the used quantity for ${row.partNo}`);
        const ch = (finishCtx.children || []).find((c) => c.partNo === row.partNo) || {};
        if (!ch.isBo && !row.scanCode) throw new Error(`Scan the OK bin for ${row.partNo}`);
        if (ch.isBo && !row.childLotId) throw new Error(`Pick the bought-out lot for ${row.partNo}`);
      });
      (finishCtx.children || []).forEach((ch, i) => {
        const d = finishDraft.children[i];
        if (ch.isBo) {
          validateBoLines(ch, i, d);
          return;
        }
        const need = childNeed(i);
        const good = childGood(d, ch.isBo);
        if (good !== need) throw new Error(`${ch.partNo}: need ${need} good pieces for this quantity`);
      });
      return body;
    }
    body.inspectedQty = finishDraft.qty || 0;
    body.qaQty = finishDraft.qa || 0;
    body.qaRemark = finishDraft.qaRemark || "";
    const label = a.task === "packing" ? "Consumed" : a.task === "lw_cleaning" ? "Cleaned" : "Inspected";
    const cap = a.task === "packing" ? finishCtx.lot.totalOkayed : finishCtx.lot.availableQty;
    if (body.inspectedQty <= 0) throw new Error(`Enter the ${label.toLowerCase()} quantity`);
    if (body.inspectedQty > Number(cap)) throw new Error(`Only ${cap} can be ${label.toLowerCase()}`);
    if (a.task === "lw_cleaning") {
      body.qaQty = 0;
      body.scrapQty = 0;
      return body;
    }
    if (body.qaQty + scrap > body.inspectedQty) throw new Error(`QA and scrap are more than ${label.toLowerCase()}`);
    if (body.qaQty > 0 && !body.qaRemark) throw new Error("QA remark is required when QA > 0");
    if (a.task === "packing") {
      body.trayItemCode = finishDraft.trayItem || "";
      body.cartonItemCode = finishDraft.cartonItem || "";
      body.trayQty = finishDraft.trayQty || 0;
      body.cartonQty = finishDraft.cartonQty || 0;
      if (body.trayQty > 0 && !body.trayItemCode) throw new Error("Select a tray item");
      if (body.cartonQty > 0 && !body.cartonItemCode) throw new Error("Select a carton item");
      packStockError(body.trayItemCode, body.trayQty, "tray");
      packStockError(body.cartonItemCode, body.cartonQty, "carton");
    }
    return body;
  }

  async function doSave() {
    const a = finishCtx.activity;
    const body = collectFinish();
    const btn = document.getElementById("lwf-save");
    if (btn) btn.disabled = true;
    try {
      const data = await call(`/activity/${a.activityId}/finish`, { method: "POST", body });
      buzz([40, 40, 120]);
      openList = openList.filter((x) => x.activityId !== a.activityId);
      finishCtx = null;
      const qd = a.task === "qa_disposition";
      const qty = data.qty || {
        in: qd ? undefined : body.inspectedQty,
        ok: qd ? body.qaPassed : body.inspectedQty - body.qaQty - body.scrapQty,
        qa: qd ? undefined : body.qaQty,
        scrap: body.scrapQty,
        rework: body.reworkQty || 0,
      };
      renderDone({ ...a, ...(data.activity || {}), partName: a.partName, qty }, data.bins || [], data.resultRef, body.timeTakenMinutes, data);
      loadList();
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  async function doCancelTask() {
    const a = finishCtx.activity;
    // guarded() marks the page busy, which disables every .sf-btn — including this dialog.
    busy = false;
    document.body.classList.remove("lwf-busy");
    const ok = await ui.confirm({
      title: `Cancel ${a.taskLabel}?`,
      message: `${a.lotNo}. Nothing is saved for this task.`,
      okLabel: "Cancel task",
      cancelLabel: "Keep it",
      danger: true,
    });
    if (!ok) return;
    busy = true;
    document.body.classList.add("lwf-busy");
    await call(`/activity/${a.activityId}/cancel`, { method: "POST", body: {} });
    openList = openList.filter((x) => x.activityId !== a.activityId);
    finishCtx = null;
    loadList();
    if (operator) openOperatorHome();
    else release("detail");
    setStatus(`Cancelled ${a.taskLabel} on ${a.lotNo}.`);
  }

  // ── done / bin tags ────────────────────────────────────────────────────────
  function binsTable(bins) {
    if (!bins.length) return "";
    return section(bins.length === 1 ? "Bin" : `Bins (${bins.length})`, `<div class="lwf-bins">${bins.map((b) => `
        <div class="lwf-bin lwf-bin--${esc(b.kind)}">
          <a class="lwf-bin__kind" href="${esc(b.path)}" title="Open this bin's tracking card">${icon("package", 16)}${esc(b.kindLabel)}${icon("chevron-right", 16, "lwf-bin__go")}</a>
          <span class="lwf-bin__qty">${esc(b.qty)} <small>nos</small></span>
          <span class="lwf-bin__next">Next: ${esc(b.next)}${b.tagId ? ` · from QA tag #${esc(b.tagId)}` : ""}</span>
          ${ui.qrButton({
            img: `${API}/bin-qr/${b.code}.png`,
            code: b.lotNo,
            title: `${b.kindLabel} bin · ${b.qty} nos`,
            sub: `${b.partNo} · ${b.lotNo}`,
            printHref: `/lw/bins?codes=${encodeURIComponent(b.code)}&print=1`,
            pageHref: `/lw/bins?codes=${encodeURIComponent(b.code)}`,
            trackHref: b.path,
          })}
        </div>`).join("")}</div>`);
  }

  function resultLotLabel(task) {
    if (task === "packing") return "Packed lot";
    if (task === "laser_welding" || task === "lw_rework") return "Welding lot";
    if (task === "sub_assembly" || task === "sa_rework") return "SA lot";
    return "Lot";
  }

  function resultFacts(a, extra) {
    const q = a.qty || {};
    const okLabel = a.task === "packing" ? "Packed" : a.task === "qa_disposition" ? "Passed" : "OK";
    const inLabel = {
      packing: "Consumed (nos)",
      sub_assembly: "Assembled (nos)",
      laser_welding: "Welded (nos)",
      lw_cleaning: "Cleaned (nos)",
      sa_rework: "Reworked (nos)",
      lw_rework: "Reworked (nos)",
    }[a.task] || "Inspected (nos)";
    return [
      ["Task", esc(a.taskLabel)],
      a.task === "qa_disposition" ? null : [inLabel, esc(q.in != null ? q.in : "")],
      [`${okLabel} (nos)`, esc(q.ok != null ? q.ok : "")],
      a.task === "qa_disposition" ? null : ["QA (nos)", esc(q.qa != null ? q.qa : "")],
      ["Scrap (nos)", esc(q.scrap != null ? q.scrap : "")],
      q.rework ? ["Rework (nos)", esc(q.rework)] : null,
      ...(extra || []),
    ];
  }

  function postedActs(a, bins) {
    const first = bins[0];
    // Bin actions appear once the step has made bin tags; until then only Track applies.
    const track = first ? `<a class="sf-btn sf-btn--ghost" href="${esc(first.path)}">${icon("route")}Track</a>`
      : a.qdId ? `<a class="sf-btn sf-btn--ghost" href="/return/${esc(a.qdId)}">${icon("route")}Track</a>`
        : "";
    // With no bin tags, Track belongs with the QA tag history below instead of a full-width row.
    if (!bins.length) return "";
    return [
      first ? ui.qrButton({
        img: `${API}/bin-qr/${first.code}.png`,
        code: first.lotNo,
        title: `${first.kindLabel} bin · ${first.qty} nos`,
        sub: `${first.partNo} · ${first.lotNo}`,
        printHref: `/lw/bins?codes=${encodeURIComponent(first.code)}&print=1`,
        pageHref: `/lw/bins?codes=${encodeURIComponent(first.code)}`,
        trackHref: first.path,
      }) : "",
      `<button type="button" class="sf-btn sf-btn--ghost" data-print="${a.activityId}">${icon("printer")}Print</button>`,
      `<a class="sf-btn sf-btn--ghost" href="/lw/bins?activity=${a.activityId}">${icon("eye")}View</a>`,
      // Track opens the bin's own card (its later steps and new bins), not the parent lot.
      track,
    ].join("");
  }

  function printTags(activityId) {
    ui.printUrl(`/lw/bins?activity=${activityId}`);
  }

  function renderDone(a, bins, ref, minutes, data) {
    const erpQa = Number((data && data.erpQa) || 0);
    const done = { ...a, qty: a.qty || (data && data.qty) };
    openSheet("done", {
      chip: chip("posted", `Saved · ${a.taskLabel}`),
      title: shownPartNo(a),
      sub: shownPartName(a),
      meta: [isAssemblyJob(a) ? ["layers", isSaJob(a) && a.bomNo ? `BOM ${a.bomNo}` : ""] : ["tag", a.qdId ? `QA tag #${a.qdId}` : ""], ["user", a.operatorName || ""]],
      mono: isAssemblyJob(a) ? "" : (ref || a.lotNo),
    }, `
        ${facts(resultFacts(done, [["Time taken", esc(fmtDuration(minutes || a.durationMinutes))]]), postedActs(a, bins))}
        ${bins.length ? `<p class="lwf-callout lwf-callout--ok">${icon("check-circle")}<span>Print ${bins.length === 1 ? "the bin tag" : `the ${bins.length} bin tags`} and stick ${bins.length === 1 ? "it" : "each"} on its bin.</span></p>` : ""}
        ${binsTable(bins)}
        ${erpQa ? `<p class="lwf-callout lwf-callout--warn">${icon("clock")}<span>${erpQa} pcs go back to QA in the ERP. They get no laser welding tag.</span></p>` : ""}
        ${CONSUME_TASKS[a.task] ? partsBlock(data && data.children) : data && data.tag ? tagBlock(data.tag, { trackHref: !bins.length && a.qdId ? `/return/${a.qdId}` : "" }) : ""}`,
      bins.length
        ? `<button type="button" class="sf-btn sf-btn--ghost" data-sf-sheet-close>Done</button>
           <button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-print="${a.activityId}" data-autofocus>${icon("printer")}Print ${bins.length === 1 ? "bin tag" : `${bins.length} bin tags`}</button>`
        : `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-sf-sheet-close data-autofocus>Done</button>`,
      "ok");
  }

  /** A card tapped in the list: Weighing-style posted view with its bins and its QA tag's history. */
  async function openDetail(id) {
    const a = rows.find((r) => r.activityId === id) || openList.find((r) => r.activityId === id);
    if (!a) return;
    selectedId = id;
    markSelected();
    rememberView(id);
    if (a.status === "open" && operator && operator.id === a.operatorId) {
      await openFinish(id);
      return;
    }
    const [form, binsData] = await Promise.all([
      call(`/activity/${id}`),
      a.hasBins ? call(`/activity/${id}/bins`) : Promise.resolve({ bins: [] }),
    ]);
    const bins = binsData.bins || [];
    const meta = TASKS[a.task] || {};
    const full = { ...a, ...(form.activity || {}), partName: (form.activity && form.activity.partName) || "" };
    const statusChip = a.status === "open" ? chip("waiting", `Running · ${a.taskLabel}`)
      : a.status === "done" ? chip("posted", `Done · ${a.taskLabel}`) : chip("draft", `Cancelled · ${a.taskLabel}`);
    const when = [
      ["Started", esc(fmtWhen(a.startedAt))],
      a.status === "done" ? ["Finished", esc(fmtWhen(a.endedAt))] : null,
      a.status === "done" ? ["Time taken", esc(fmtDuration(a.durationMinutes))] : a.status === "open" ? ["Running for", esc(fmtDuration(minutesSince(a.startedAt)))] : null,
      ["Work date", esc(fmtDate(a.workDate))],
      a.resultRef && a.resultRef !== a.lotNo ? [resultLotLabel(a.task), esc(a.resultRef)] : null,
    ];
    const grid = a.status === "done" ? facts(resultFacts(a, when), postedActs(a, bins)) : facts([["Task", esc(a.taskLabel)], ...when], postedActs(a, bins));
    const acts = a.status === "open"
      ? `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-complete="${a.activityId}" data-autofocus>${icon("check")}Complete</button>`
      : "";
    openSheet("detail", {
      chip: statusChip,
      title: shownPartNo(full),
      sub: shownPartName(full),
      meta: [
        isAssemblyJob(full) ? ["layers", isSaJob(full) && full.bomNo ? `BOM ${full.bomNo}` : ""] : ["tag", a.qdId ? `QA tag #${a.qdId}` : ""],
        a.task === "inspection" && a.supplierName ? ["factory", a.supplierName] : null,
        ["user", a.operatorName],
      ],
      mono: isAssemblyJob(full) ? "" : a.lotNo,
    }, `${grid}${binsTable(bins)}${CONSUME_TASKS[a.task] ? partsBlock(form.children) : form.tag ? tagBlock(form.tag, { trackHref: !bins.length && a.qdId ? `/return/${a.qdId}` : "" }) : ""}`, acts, meta.tone);
  }

  // ── list: Running / Done like Waiting / Posted on Weighing ────────────────
  /** List card, laid out like Weighing's: part no + status, name, then lot / tag / operator / qty. */
  function card(a) {
    const t = TASKS[a.task] || {};
    const right = a.status === "open"
      ? `<span class="lwf-pick__time"><span class="lwf-dot" aria-hidden="true"></span>${esc(fmtDuration(minutesSince(a.startedAt)))}</span>`
      : `<span class="lwf-pick__date">${esc(fmtDate(a.workDate))}</span>`;
    const badge = a.status === "open" ? `<span class="lwf-pick__badge lwf-pick__badge--wait">Running</span>`
      : a.status === "cancelled" ? `<span class="lwf-pick__badge lwf-pick__badge--off">Cancelled</span>`
        : a.hasBins ? `<span class="lwf-pick__badge lwf-pick__badge--ok">Tag ready</span>` : "";
    const qty = a.status === "done" && a.qty ? `<span class="lwf-pick__qty">${esc(qtyLine(a.qty, a.task))}</span>` : "";
    return `<button type="button" class="lwf-pick lwf-pick--${esc(a.status)}" data-activity="${a.activityId}">
        <span class="lwf-pick__body">
          <span class="lwf-pick__top">
            <strong class="lwf-pick__title">${icon(t.icon || "check-circle", 16, `lwf-pick__ico lwf-pick__ico--${t.tone || "insp"}`)}<span>${esc(shownPartNo(a))}</span></strong>
            ${badge}
            ${right}
          </span>
          ${shownPartName(a) || qty ? `<span class="lwf-pick__sub">
            ${shownPartName(a) ? `<span class="lwf-pick__name">${esc(shownPartName(a))}</span>` : ""}
            ${qty}
          </span>` : ""}
          <span class="lwf-pick__meta">
            ${isAssemblyJob(a)
              ? (isSaJob(a) && a.bomNo ? `<span class="lwf-pick__pill">BOM ${esc(a.bomNo)}</span>` : "")
              : `<span class="lwf-pick__pill"># ${esc(a.lotNo)}</span>
            ${a.qdId ? `<span class="lwf-pick__pill">${icon("tag", 16)}${esc(a.qdId)}</span>` : ""}`}
            ${a.task === "inspection" && a.supplierName ? `<span class="lwf-pick__sup" title="${esc(a.supplierName)}">${esc(a.supplierName)}</span>` : ""}
            <span class="lwf-pick__op">${icon("user", 16)}${esc(String(a.operatorName || "").split(" (")[0])}</span>
          </span>
        </span>
        <span class="lwf-pick__chev" aria-hidden="true">${icon("chevron-right")}</span>
      </button>`;
  }

  function groupHtml(list, hint) {
    const order = ["inspection", "sub_assembly", "sa_inspection", "sa_rework", "laser_welding", "lw_cleaning", "lw_inspection", "lw_rework", "qa_disposition", "packing"];
    const extra = [];
    list.forEach((a) => { if (!order.includes(a.task) && !extra.includes(a.task)) extra.push(a.task); });
    return order.concat(extra).map((task) => {
      const items = list.filter((a) => a.task === task);
      if (!items.length) return "";
      const t = TASKS[task] || { icon: "check-circle", tone: "insp" };
      return `<div class="lwf-group">
          <div class="lwf-group__head">
            <span class="lwf-group__name">${icon(t.icon, 16, `lwf-group__ico lwf-group__ico--${t.tone}`)}<h3>${esc(items[0].taskLabel)}</h3></span>
            ${hint ? `<span class="lwf-group__hint">${icon(hint.icon, 16)}${esc(hint.text)}</span>` : `<span class="lwf-group__hint">${items.length}</span>`}
          </div>
          ${items.map(card).join("")}
        </div>`;
    }).join("");
  }

  function renderLists() {
    const running = rows.filter((a) => a.status === "open");
    const done = rows.filter((a) => a.status !== "open");
    counts.running.textContent = String(running.length);
    counts.done.textContent = String(done.length);
    panels.running.innerHTML = running.length
      ? groupHtml(running)
      : ui.stateHtml("empty", "Nothing running", "Scan your badge, then the bin's QA tag to start.");
    panels.done.innerHTML = done.length
      ? groupHtml(done)
      : ui.stateHtml("empty", "Nothing done", range === "month" ? "No laser welding finished this month." : "No laser welding finished on this day.");
    markSelected();
  }

  async function loadList() {
    try {
      const data = await call(`/recent?date=${encodeURIComponent(dateEl.value)}&range=${range}`);
      rows = data.activities || [];
      renderLists();
    } catch (err) {
      panels[listName].innerHTML = ui.stateHtml("error", "Could not load", err.message);
    }
  }

  // The open card and the list filters, so coming back from a bin, QR page or Track shows the same card.
  const VIEW_KEY = "lwFloorView";
  function rememberView(id) {
    try {
      if (!id) {
        const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) || "null");
        if (saved) sessionStorage.setItem(VIEW_KEY, JSON.stringify({ ...saved, activityId: null }));
        return;
      }
      sessionStorage.setItem(VIEW_KEY, JSON.stringify({
        activityId: id,
        list: listName,
        range,
        date: dateEl.value,
      }));
    } catch (err) { /* storage unavailable */ }
  }

  window.addEventListener("pagehide", () => {
    if (selectedId && sheetKind === "detail") rememberView(selectedId);
  });

  function readView() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) || "null");
      return saved && typeof saved === "object" ? saved : null;
    } catch (err) {
      return null;
    }
  }

  async function restoreView() {
    const saved = readView();
    if (!saved) return;
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(saved.date || ""))) dateEl.value = saved.date;
    if (saved.range === "day" || saved.range === "month") {
      range = saved.range;
      document.querySelectorAll(".lwf-range__btn").forEach((x) => {
        const on = x.dataset.range === range;
        x.classList.toggle("is-on", on);
        x.setAttribute("aria-pressed", on ? "true" : "false");
      });
    }
    if (saved.list === "running" || saved.list === "done") setList(saved.list);
    await loadList();
    const id = Number(saved.activityId || 0);
    if (!id || sheetKind) return;
    if (rows.some((r) => r.activityId === id) || openList.some((r) => r.activityId === id)) await openDetail(id);
  }

  function setList(name) {
    listName = name;
    Object.keys(panels).forEach((k) => {
      const on = k === name;
      panels[k].hidden = !on;
      tabs[k].classList.toggle("is-on", on);
      tabs[k].setAttribute("aria-selected", on ? "true" : "false");
    });
  }

  // ── scan entry ─────────────────────────────────────────────────────────────
  async function handleCode(raw) {
    const text = String(raw || "").trim();
    if (!text || busy) return;
    busy = true;
    document.body.classList.add("lwf-busy");
    setStatus("");
    try {
      const parsed = window.ShopFloorScan ? window.ShopFloorScan.parse(text) : null;
      if (parsed && parsed.kind === "badge") await onBadge(parsed.code);
      else if (parsed && parsed.kind === "lwbin" && startCtx && sheetKind === "start" && startCtx.stage === "parts" && consumeChoice(chosenTask())) await fillStartBin(`/lwbin/${parsed.code}`);
      else if (parsed && parsed.kind === "lwbin" && finishCtx && sheetKind === "finish" && CONSUME_TASKS[finishCtx.activity.task]) await fillChildBin(`/lwbin/${parsed.code}`);
      else if (parsed && parsed.kind === "lwbin") await onTag(`/lwbin/${parsed.code}`);
      else if (parsed && parsed.kind === "return") await onTag(`/return/${parsed.qdId}`);
      else if (parsed && parsed.kind === "lot") setStatus("Lot numbers are not used here. Scan the QA tag on the bin.", "error");
      else if (parsed) setStatus("That is not a badge or a QA tag.", "error");
      else await onTag(text); // a typed QA tag number; the server says what it is
    } catch (err) {
      setStatus(err.message || "Something went wrong", "error");
    } finally {
      busy = false;
      document.body.classList.remove("lwf-busy");
    }
  }

  async function guarded(fn) {
    if (busy) return;
    busy = true;
    document.body.classList.add("lwf-busy");
    try {
      await fn();
    } catch (err) {
      setStatus(err.message || "Something went wrong", "error");
    } finally {
      busy = false;
      document.body.classList.remove("lwf-busy");
    }
  }

  async function openCamera(mode, part) {
    if (!window.ShopFloorScan) return;
    try {
      const hint = mode === "part"
        ? `Scan the OK bin for ${part}`
        : mode === "tag"
          ? "Hold the bin's QA tag inside the frame"
          : "Hold your badge inside the frame";
      const text = await window.ShopFloorScan.capture({ hint });
      if (text) await handleCode(text);
      else if (startCtx) startCtx.scanPart = null;
    } catch (err) {
      setStatus(err.message || "Could not scan.", "error");
    }
  }

  scanForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const v = queryEl.value;
    queryEl.value = "";
    handleCode(v);
  });
  camBtn.addEventListener("click", () => {
    const kitOpen = startCtx && sheetKind === "start" && consumeChoice(chosenTask());
    const finishKit = finishCtx && sheetKind === "finish" && CONSUME_TASKS[finishCtx.activity.task];
    openCamera(kitOpen || finishKit ? "tag" : "badge");
  });
  sheet.addEventListener("click", (e) => {
    const closer = e.target.closest(".m-sheet__backdrop, [data-sf-sheet-close]");
    if (!closer || !sheet.contains(closer) || desk.matches) return;
    e.preventDefault();
    e.stopPropagation();
    dismissView();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const confirmOpen = document.getElementById("sf-confirm-sheet");
    const qrOpen = document.getElementById("sf-qr-sheet");
    if ((confirmOpen && confirmOpen.classList.contains("is-open")) || (qrOpen && qrOpen.classList.contains("is-open"))) return;
    const open = desk.matches ? detailEl.classList.contains("has-view") : sheet.classList.contains("is-open");
    if (!open) return;
    e.preventDefault();
    e.stopPropagation();
    dismissView();
  }, true);

  function onAction(e) {
    const t = e.target.closest("button, a");
    if (!t || t.hasAttribute("data-sf-sheet-close")) return;
    if (t.id === "lwf-operator-clear") {
      clearOperator();
      closeSheet();
      setStatus("");
    } else if (t.hasAttribute("data-part-scan")) {
      if (startCtx) startCtx.scanPart = t.dataset.partScan;
      openCamera("part", t.dataset.partScan);
    } else if (t.hasAttribute("data-scan")) openCamera(t.dataset.scan === "tag" ? "tag" : "badge");
    else if (t.id === "lwf-start") guarded(doStart);
    else if (t.id === "lwf-save") guarded(doSave);
    else if (t.id === "lwf-next") guarded(() => goFinish(1));
    else if (t.id === "lwf-back") goFinish(-1);
    else if (t.id === "lwf-start-next") goStartStage(1);
    else if (t.id === "lwf-start-back") goStartStage(-1);
    else if (t.dataset.complete) guarded(() => openFinish(Number(t.dataset.complete)));
    else if (t.id === "lwf-cancel-task") guarded(doCancelTask);
    else if (t.dataset.print) printTags(Number(t.dataset.print));
    else if (t.dataset.activity) guarded(() => openDetail(Number(t.dataset.activity)));
    else onFinishUi(e);
  }
  barEl.addEventListener("click", onAction);
  sheet.addEventListener("click", onAction);
  detailEl.addEventListener("click", (e) => {
    if (e.target.closest("[data-sf-sheet-close]")) dismissView();
    else onAction(e);
  });
  Object.values(panels).forEach((p) => p.addEventListener("click", onAction));

  [sheet, detailEl].forEach((el) => el.addEventListener("change", (e) => {
    if (e.target && e.target.name === "lwf-supplier" && startCtx) startCtx.supplierId = Number(e.target.value);
  }));

  Object.entries(tabs).forEach(([name, el]) => el.addEventListener("click", () => setList(name)));
  document.querySelectorAll(".lwf-range__btn").forEach((b) => {
    b.addEventListener("click", () => {
      range = b.dataset.range;
      document.querySelectorAll(".lwf-range__btn").forEach((x) => {
        x.classList.toggle("is-on", x === b);
        x.setAttribute("aria-pressed", x === b ? "true" : "false");
      });
      loadList();
    });
  });
  dateEl.addEventListener("change", loadList);

  // ── boot ───────────────────────────────────────────────────────────────────
  dateEl.value = isoDay(new Date());
  renderBar();
  if (readView()) restoreView();
  else loadList();
  setInterval(() => { if (!viewOpen()) loadList(); }, 60000);
  renderPlaceholder();
  // Moving between phone and desktop width: put an open step where that layout shows it.
  desk.addEventListener("change", () => {
    if (!sheetKind) { ui.sheetHide(sheet); renderPlaceholder(); return; }
    if (sheetKind === "finish" && finishCtx) { renderFinish(); return; }
    const from = desk.matches ? sheet : detailEl;
    const view = from.querySelector(".lwf-sheet");
    if (!view) return;
    const tone = from.dataset.tone;
    const html = view.innerHTML;
    if (desk.matches) {
      ui.sheetHide(sheet);
      detailEl.classList.add("has-view");
      detailEl.dataset.tone = tone || "";
      detailEl.innerHTML = `<div class="lwf-view lwf-sheet" role="region" aria-labelledby="lwf-sheet-title">${html}</div>`;
    } else {
      renderPlaceholder();
      sheet.dataset.tone = tone || "";
      sheet.innerHTML = `<button type="button" class="m-sheet__backdrop" aria-label="Close"></button>
        <div class="m-sheet__panel lwf-sheet" role="dialog" aria-modal="true" aria-labelledby="lwf-sheet-title">${html}</div>`;
      ui.sheetShow(sheet);
    }
  });
  const params = new URLSearchParams(location.search);
  const badgeParam = params.get("badge");
  const binParam = params.get("bin");
  const tagParam = params.get("tag");
  if (binParam && /^(ok|qa|pk|ip|cl|rw)-[0-9]+-[A-Za-z2-7]{10}$/i.test(binParam)) pendingTag = `/lwbin/${binParam}`;
  else if (tagParam && /^[0-9]+$/.test(tagParam)) pendingTag = `/return/${tagParam}`;
  const bootBadge = badgeParam && /^[0-9]+(-[A-Za-z2-7]{10})?$/.test(badgeParam) ? badgeParam : recalledBadge();
  if (bootBadge) handleCode(`/badge/${bootBadge}`);
  else if (pendingTag) setStatus("Got the tag. Now scan your badge.");
  try { if (location.search) history.replaceState(null, "", "/lw"); } catch (err) { /* ignore */ }
})();
