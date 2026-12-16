/** Shop-floor laser welding (/lw). Same layout as Weighing / Outward / Inward.
 *  Badge → scan the bin's QA tag (or a bin tag printed here) → the server says which task
 *  that tag leads to → Start (sheet). Badge again → Finish sheet → Save → the bins the step
 *  filled get tags linked back to the QA tag. Lot numbers are not scanned here.
 *  Finish posts to /api/lw-floor/activity/<id>/finish, which calls the same submit the
 *  Laser Welding hub uses. Nothing here writes stock directly. */
(() => {
  const API = "/api/lw-floor";
  const ui = window.SFUI;
  const perms = window.SF_PERMS || {};
  const statusEl = document.getElementById("lwf-status");
  const opBar = document.getElementById("lwf-operator");
  const opName = document.getElementById("lwf-operator-name");
  const opInitials = document.getElementById("lwf-operator-initials");
  const opClear = document.getElementById("lwf-operator-clear");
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
  let sheetKind = null;
  /** A tag scanned before the badge (phone camera opens each QR as a new page). */
  let pendingTag = null;
  let listName = "running";
  let range = "day";
  let rows = [];

  // Phone camera apps open every QR as a fresh page, so the badge is kept on this device
  // for a few minutes; Start, Save and "Not you?" forget it.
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
    qa_disposition: { icon: "alert-circle", tone: "qa" },
    packing: { icon: "boxes", tone: "pack" },
  };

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

  function initials(label) {
    const words = String(label || "").replace(/\(.*\)/, "").trim().split(/\s+/).filter(Boolean);
    return (words.slice(0, 2).map((w) => w[0]).join("") || "?").toUpperCase();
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

  // ── status line (inside the open sheet when there is one) ──────────────────
  function setStatus(msg, kind) {
    clearTimeout(statusTimer);
    const inSheet = viewOpen() ? viewHost().querySelector(".lwf-sheet-msg") : null;
    const el = inSheet || statusEl;
    if (inSheet) statusEl.textContent = "";
    el.textContent = msg || "";
    el.classList.toggle("is-error", kind === "error");
    el.classList.toggle("is-ok", kind === "ok");
    if (kind === "error") buzz([60, 40, 60]);
    if (msg && kind !== "error") statusTimer = setTimeout(() => { el.textContent = ""; }, 5000);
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
          ${meta.length ? `<p class="lwf-head__meta">${meta.map(([ic, t]) => `<span class="lwf-head__chip">${icon(ic, 16)}${esc(t)}</span>`).join("")}</p>` : ""}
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
  }

  function closeSheet() {
    stopTick();
    if (sheetKind === "start") startCtx = null;
    sheetKind = null;
    selectedId = null;
    markSelected();
    ui.sheetHide(sheet);
    renderPlaceholder();
  }

  /** The right-hand panel when nothing is open: what to scan next. */
  function renderPlaceholder() {
    detailEl.classList.remove("has-view");
    detailEl.dataset.tone = "";
    const who = operator ? operator.label.split(" (")[0] : "";
    detailEl.innerHTML = `<div class="sf-desk-empty lwf-placeholder">
        ${icon(operator ? "qr-finder" : "user", 40)}
        <strong>${operator ? `${esc(who)}, scan the bin's QA tag` : "Scan your badge"}</strong>
        <span>${operator
          ? "The task is picked from the tag: Inspection, QA or Packing."
          : "Then scan the QA tag on the bin to start, or pick a task from the list."}</span>
        <button type="button" class="sf-btn sf-btn--primary" data-scan>${icon(operator ? "qr-finder" : "user")}${operator ? "Scan QA tag" : "Scan badge"}</button>
      </div>`;
  }

  function markSelected() {
    document.querySelectorAll(".lwf-pick").forEach((el) => {
      el.classList.toggle("is-on", Number(el.dataset.activity) === selectedId);
    });
  }

  new MutationObserver(() => {
    if (sheet.hidden && !desk.matches) {
      stopTick();
      if (sheetKind === "start") startCtx = null;
      sheetKind = null;
    }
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
  function showOperator() {
    opBar.hidden = !operator;
    opName.textContent = operator ? operator.label : "";
    opInitials.textContent = operator ? initials(operator.label) : "";
    renderBar();
    if (!detailEl.classList.contains("has-view")) renderPlaceholder();
  }

  function clearOperator() {
    operator = null;
    openList = [];
    startCtx = null;
    finishCtx = null;
    forgetBadge();
    showOperator();
  }

  function renderBar() {
    const label = operator ? "Scan QA tag" : "Scan badge";
    const ico = operator ? "qr-finder" : "user";
    barEl.innerHTML = `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-scan>${icon(ico)}${label}</button>`;
    document.body.classList.add("has-actionbar");
  }

  async function onBadge(code) {
    const data = await call(`/badge/${encodeURIComponent(code)}`);
    operator = { ...data.operator, badge: code };
    openList = data.open || [];
    rememberBadge(code);
    showOperator();
    buzz(30);
    if (pendingTag) {
      const tag = pendingTag;
      pendingTag = null;
      await onTag(tag);
    } else if (openList.length) {
      await openFinish(openList[0].activityId);
    } else {
      closeSheet();
      setStatus(`${operator.label.split(" (")[0]}: scan the bin's QA tag.`, "ok");
    }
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
    return section(o.title || `QA tag #${tag.qdId}`, `
        <span class="lwf-bar" aria-hidden="true"><span style="width:${pct}%"></span></span>
        ${list}`, `<b>${esc(tag.remaining)}</b> of ${esc(tag.qty)} left`);
  }

  // ── start ──────────────────────────────────────────────────────────────────
  let startCtx = null;

  async function onTag(code) {
    if (!operator) {
      pendingTag = code;
      setStatus("Got the tag. Now scan your badge.");
      return;
    }
    const data = await call(`/tasks?code=${encodeURIComponent(code)}`);
    buzz(30);
    selectedId = null;
    markSelected();
    const first = (data.tasks || [])[0];
    startCtx = { code, data, supplierId: first && first.task === "inspection" ? first.defaultSupplierId : null };
    renderStart();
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
    const tasks = d.tasks || [];
    const tagHtml = d.tag ? tagBlock(d.tag, d.kind === "bin" ? { title: `From QA tag #${d.tag.qdId}` } : {}) : "";
    if (!tasks.length) {
      openSheet("info", sourceHead(d, chip("draft", "Nothing to start")),
        `<p class="lwf-callout">${icon("info")}<span>${esc(d.note || "Nothing is pending on this tag.")}</span></p>
         ${sourceFacts(d)}${tagHtml}`,
        `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-sf-sheet-close data-autofocus>OK</button>`, "info");
      return;
    }
    const t = tasks[0];
    const meta = TASKS[t.task] || {};
    const unit = t.task === "inspection" ? "Pcs to inspect" : t.task === "packing" ? "Ready to pack" : "Waiting for QA";
    const pools = t.task === "inspection" && (t.pools || []).length > 1 ? section("Stock from", `
      <fieldset class="lwf-choice">
        <legend class="lwf-sr">Stock from</legend>
        ${t.pools.map((p) => `
          <label class="lwf-choice__opt">
            <input type="radio" name="lwf-supplier" value="${p.supplierId}"${p.supplierId === startCtx.supplierId ? " checked" : ""} />
            <span>${esc(p.supplierName)}</span><b class="lwf-mono">${esc(p.availableQty)}</b>
          </label>`).join("")}
      </fieldset>`) : "";
    openSheet("start", sourceHead(d, chip("pending", `Ready · ${t.label}`)),
      `${sourceFacts(d, [["Task", esc(t.label)], [unit, `<span class="lwf-big">${esc(t.qty)}</span>`]])}${pools}${tagHtml}`,
      `<button type="button" class="sf-btn sf-btn--ghost" data-sf-sheet-close>Cancel</button>
       <button type="button" class="sf-btn sf-btn--primary sf-btn--block" id="lwf-start" data-autofocus>${icon("play")}Start ${esc(t.label)}</button>`,
      meta.tone);
  }

  async function doStart() {
    const t = startCtx && (startCtx.data.tasks || [])[0];
    if (!t || !operator) return;
    const body = { badge: operator.badge, code: startCtx.code, task: t.task };
    if (t.task === "inspection") {
      body.supplierId = startCtx.supplierId != null ? startCtx.supplierId : t.defaultSupplierId;
    } else {
      body.targetLotId = t.targetLotId;
    }
    const data = await call("/start", { method: "POST", body });
    const a = data.activity;
    closeSheet();
    buzz([40, 30, 40]);
    clearOperator();
    setList("running");
    loadList();
    setStatus(`${a.taskLabel} started at ${fmtClock(a.startedAt)}. Scan the badge again to finish.`, "ok");
  }

  // ── finish ─────────────────────────────────────────────────────────────────
  let finishCtx = null;

  async function openFinish(activityId) {
    finishCtx = await call(`/activity/${activityId}`);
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

  function renderFinish() {
    const a = finishCtx.activity;
    const lot = finishCtx.lot;
    const meta = TASKS[a.task] || {};
    const mins = minutesSince(a.startedAt);
    let body = "";
    if (!lot) {
      body = `<p class="lwf-callout lwf-callout--warn">${icon("alert-triangle")}<span>This lot has nothing left for ${esc(a.taskLabel)}. Someone may have finished it from the hub. Cancel this task to close it.</span></p>`;
    } else if (a.task === "inspection") {
      body = `
        <div class="lwf-grid">${qtyField("lwf-insp", "Inspected", "", lot.availableQty)}${qtyField("lwf-qa", "QA", "qa")}${qtyField("lwf-scrap", "Scrap", "bad")}</div>
        <p class="lwf-split" id="lwf-split"></p>
        ${remarkField("lwf-qa-remark", "QA remark")}${remarkField("lwf-scrap-remark", "Scrap remark")}
        <p class="lwf-muted">QA pieces go back to QA in the ERP.</p>`;
    } else if (a.task === "qa_disposition") {
      body = `
        <div class="lwf-grid">${qtyField("lwf-passed", "Passed", "ok", lot.totalQa)}${qtyField("lwf-scrap", "Scrap", "bad")}${qtyField("lwf-rework", "Rework", "qa")}</div>
        <div class="lwf-meter" id="lwf-meter" data-total="${esc(lot.totalQa)}"><span class="lwf-bar"><span></span></span><span class="lwf-meter__txt"></span></div>
        ${remarkField("lwf-scrap-remark", "Scrap remark")}${remarkField("lwf-rework-remark", "Rework remark")}`;
    } else if (a.task === "packing") {
      const pm = finishCtx.packMaterials || {};
      const map = pm.mapping || {};
      const trayCode = pm.hasMapping ? String(map.trayItemCode || "").trim() : "";
      const cartonCode = pm.hasMapping ? String(map.cartonItemCode || "").trim() : "";
      const showCarton = !(pm.hasMapping && !cartonCode);
      body = `
        <div class="lwf-grid">${qtyField("lwf-insp", "Consumed", "", lot.totalOkayed)}${qtyField("lwf-qa", "QA", "qa")}${qtyField("lwf-scrap", "Scrap", "bad")}</div>
        <p class="lwf-split" id="lwf-split"></p>
        ${remarkField("lwf-qa-remark", "QA remark")}${remarkField("lwf-scrap-remark", "Scrap remark")}
        ${packSelect("tray", pm.trays, trayCode)}${showCarton ? packSelect("carton", pm.cartons, cartonCode) : ""}`;
    }
    const others = openList.filter((x) => x.activityId !== a.activityId);
    const avail = !lot ? null
      : a.task === "inspection" ? ["Available to inspect", esc(lot.availableQty)]
        : a.task === "packing" ? ["Ready to pack", esc(lot.totalOkayed)]
          : ["QA qty (decide all)", esc(lot.totalQa)];
    openSheet("finish", {
      chip: chip("waiting", `Running · ${a.taskLabel}`),
      title: a.partNo,
      sub: a.partName,
      meta: [["tag", a.qdId ? `QA tag #${a.qdId}` : ""], ["user", a.operatorName || (operator && operator.label) || ""]],
      mono: a.lotNo,
    }, `
        ${facts([
          ["Task", esc(a.taskLabel)],
          ["Started", esc(fmtWhen(a.startedAt))],
          ["Running for", `<span id="lwf-elapsed">${esc(fmtDuration(mins))}</span>`],
          avail,
        ])}
        ${lot ? section(a.task === "qa_disposition" ? "Decision" : "Quantities", body) : body}
        ${lot ? section("Time taken", `
          <div class="lwf-grid lwf-grid--2">${qtyField("lwf-hours", "Hours")}${qtyField("lwf-mins", "Minutes", "", 59)}</div>
          <label class="lwf-check"><input id="lwf-ot" type="checkbox" /><span>Overtime</span></label>
          <p class="lwf-muted">Filled in from the start time. Correct it if it is wrong.</p>`) : ""}
        ${finishCtx.tag ? tagBlock(finishCtx.tag, { hideEvents: true }) : ""}
        ${others.length ? section("Also running for you", others.map((x) => card(x)).join("")) : ""}`,
      `<button type="button" class="sf-btn sf-btn--ghost lwf-danger" id="lwf-cancel-task">${icon("x")}Cancel task</button>
       ${lot ? `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" id="lwf-save">${icon("check")}Save</button>` : ""}`,
      meta.tone);
    const h = document.getElementById("lwf-hours");
    const m = document.getElementById("lwf-mins");
    if (h) h.value = String(Math.floor(mins / 60));
    if (m) m.value = String(mins % 60);
    wireRemarks();
    wireSplit();
    wireMeter();
    startTick(a.startedAt);
    const firstQty = viewHost().querySelector(".lwf-grid input");
    if (firstQty) setTimeout(() => firstQty.focus({ preventScroll: true }), 120);
  }

  function wireRemarks() {
    [["lwf-qa", "lwf-qa-remark"], ["lwf-scrap", "lwf-scrap-remark"], ["lwf-rework", "lwf-rework-remark"]].forEach(([q, r]) => {
      const qEl = document.getElementById(q);
      const wrap = document.getElementById(`${r}-wrap`);
      if (!qEl || !wrap) return;
      const sync = () => { wrap.hidden = !(parseInt(qEl.value, 10) > 0); };
      qEl.addEventListener("input", sync);
      sync();
    });
  }

  function wireSplit() {
    const out = document.getElementById("lwf-split");
    if (!out) return;
    const packing = finishCtx.activity.task === "packing";
    const sync = () => {
      const total = num("lwf-insp");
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
    ["lwf-insp", "lwf-qa", "lwf-scrap"].forEach((id) => {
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
    timeEdited = false;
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
    const a = finishCtx.activity;
    const hours = parseInt(val("lwf-hours"), 10) || 0;
    const mins = parseInt(val("lwf-mins"), 10) || 0;
    if (mins < 0 || mins > 59) throw new Error("Minutes must be between 0 and 59");
    const total = hours * 60 + mins;
    if (total <= 0) throw new Error("Time taken is required");
    const ot = document.getElementById("lwf-ot");
    const body = { timeTakenMinutes: total, otFlag: ot && ot.checked ? "Y" : "N" };
    const scrap = num("lwf-scrap");
    if (scrap > 0 && !val("lwf-scrap-remark")) throw new Error("Scrap remark is required when scrap > 0");
    body.scrapQty = scrap;
    body.scrapRemark = val("lwf-scrap-remark");
    if (a.task === "qa_disposition") {
      body.qaPassed = num("lwf-passed");
      body.reworkQty = num("lwf-rework");
      body.reworkRemark = val("lwf-rework-remark");
      if (body.reworkQty > 0 && !body.reworkRemark) throw new Error("Rework remark is required when rework > 0");
      const sum = body.qaPassed + scrap + body.reworkQty;
      if (sum !== Number(finishCtx.lot.totalQa)) throw new Error(`Passed + Scrap + Rework must equal ${finishCtx.lot.totalQa} (now ${sum})`);
      return body;
    }
    body.inspectedQty = num("lwf-insp");
    body.qaQty = num("lwf-qa");
    body.qaRemark = val("lwf-qa-remark");
    const label = a.task === "packing" ? "Consumed" : "Inspected";
    const cap = a.task === "packing" ? finishCtx.lot.totalOkayed : finishCtx.lot.availableQty;
    if (body.inspectedQty <= 0) throw new Error(`Enter the ${label.toLowerCase()} quantity`);
    if (body.inspectedQty > Number(cap)) throw new Error(`${label} cannot be more than ${cap}`);
    if (body.qaQty + scrap > body.inspectedQty) throw new Error(`QA + Scrap cannot exceed ${label}`);
    if (body.qaQty > 0 && !body.qaRemark) throw new Error("QA remark is required when QA > 0");
    if (a.task === "packing") {
      const trayItem = document.getElementById("lwf-tray-item");
      const cartonItem = document.getElementById("lwf-carton-item");
      body.trayItemCode = trayItem ? String(trayItem.value || "").trim() : "";
      body.cartonItemCode = cartonItem ? String(cartonItem.value || "").trim() : "";
      body.trayQty = num("lwf-tray-qty");
      body.cartonQty = num("lwf-carton-qty");
      if (body.trayQty > 0 && !body.trayItemCode) throw new Error("Select a tray item");
      if (body.cartonQty > 0 && !body.cartonItemCode) throw new Error("Select a carton item");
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
      operator = null;
      openList = [];
      finishCtx = null;
      forgetBadge();
      showOperator();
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
    const ok = await ui.confirm({
      title: `Cancel ${a.taskLabel}?`,
      message: `${a.lotNo}. Nothing is saved for this task.`,
      okLabel: "Cancel task",
      cancelLabel: "Keep it",
      danger: true,
    });
    if (!ok) return;
    await call(`/activity/${a.activityId}/cancel`, { method: "POST", body: {} });
    openList = openList.filter((x) => x.activityId !== a.activityId);
    loadList();
    if (openList.length) {
      await openFinish(openList[0].activityId);
    } else {
      closeSheet();
    }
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
          ${ui.qrButton({ img: `${API}/bin-qr/${b.code}.png`, code: b.path, title: `${b.kindLabel} bin · ${b.qty} nos`, sub: `${b.partNo} · ${b.lotNo}` })}
        </div>`).join("")}</div>`);
  }

  function resultFacts(a, extra) {
    const q = a.qty || {};
    const okLabel = a.task === "packing" ? "Packed" : a.task === "qa_disposition" ? "Passed" : "OK";
    return [
      ["Task", esc(a.taskLabel)],
      a.task === "qa_disposition" ? null : [a.task === "packing" ? "Consumed (nos)" : "Inspected (nos)", esc(q.in != null ? q.in : "")],
      [`${okLabel} (nos)`, esc(q.ok != null ? q.ok : "")],
      a.task === "qa_disposition" ? null : ["QA (nos)", esc(q.qa != null ? q.qa : "")],
      ["Scrap (nos)", esc(q.scrap != null ? q.scrap : "")],
      q.rework ? ["Rework (nos)", esc(q.rework)] : null,
      ...(extra || []),
    ];
  }

  function postedActs(a, bins) {
    const first = bins[0];
    return [
      first ? ui.qrButton({ img: `${API}/bin-qr/${first.code}.png`, code: first.path, title: `${first.kindLabel} bin · ${first.qty} nos`, sub: `${first.partNo} · ${first.lotNo}` })
        : `<button type="button" class="sf-btn sf-btn--ghost" disabled>${icon("qr")}QR</button>`,
      `<button type="button" class="sf-btn sf-btn--ghost" data-print="${a.activityId}"${bins.length ? "" : " disabled"}>${icon("printer")}Print</button>`,
      bins.length ? `<a class="sf-btn sf-btn--ghost" href="/lw/bins?activity=${a.activityId}" target="_blank" rel="noopener">${icon("eye")}View</a>`
        : `<button type="button" class="sf-btn sf-btn--ghost" disabled>${icon("eye")}View</button>`,
      // Track opens the bin's own card (its later steps and new bins), not the parent lot.
      first ? `<a class="sf-btn sf-btn--ghost" href="${esc(first.path)}">${icon("route")}Track</a>`
        : a.qdId ? `<a class="sf-btn sf-btn--ghost" href="/return/${esc(a.qdId)}">${icon("route")}Track</a>`
          : `<button type="button" class="sf-btn sf-btn--ghost" disabled>${icon("route")}Track</button>`,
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
      title: a.partNo,
      sub: a.partName,
      meta: [["tag", a.qdId ? `QA tag #${a.qdId}` : ""], ["user", a.operatorName || ""]],
      mono: ref || a.lotNo,
    }, `
        ${facts(resultFacts(done, [["Time taken", esc(fmtDuration(minutes || a.durationMinutes))]]), postedActs(a, bins))}
        ${bins.length ? `<p class="lwf-callout lwf-callout--ok">${icon("check-circle")}<span>Print ${bins.length === 1 ? "the bin tag" : `the ${bins.length} bin tags`} and stick ${bins.length === 1 ? "it" : "each"} on its bin.</span></p>` : ""}
        ${binsTable(bins)}
        ${erpQa ? `<p class="lwf-callout lwf-callout--warn">${icon("clock")}<span>${erpQa} pcs go back to QA in the ERP. They get no laser welding tag.</span></p>` : ""}
        ${data && data.tag ? tagBlock(data.tag) : ""}`,
      bins.length
        ? `<button type="button" class="sf-btn sf-btn--ghost" data-sf-sheet-close>Done</button>
           <button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-print="${a.activityId}" data-autofocus>${icon("printer")}Print ${bins.length === 1 ? "bin tag" : `${bins.length} bin tags`}</button>`
        : `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-sf-sheet-close data-autofocus>Done</button>`,
      "ok");
  }

  /** A card tapped in the list: Weighing-style posted view with its bins and its QA tag's history. */
  async function openDetail(id) {
    const a = rows.find((r) => r.activityId === id);
    if (!a) return;
    selectedId = id;
    markSelected();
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
    const full = { ...a, partName: (form.activity && form.activity.partName) || "" };
    const statusChip = a.status === "open" ? chip("waiting", `Running · ${a.taskLabel}`)
      : a.status === "done" ? chip("posted", `Done · ${a.taskLabel}`) : chip("draft", `Cancelled · ${a.taskLabel}`);
    const when = [
      ["Started", esc(fmtWhen(a.startedAt))],
      a.status === "done" ? ["Finished", esc(fmtWhen(a.endedAt))] : null,
      a.status === "done" ? ["Time taken", esc(fmtDuration(a.durationMinutes))] : a.status === "open" ? ["Running for", esc(fmtDuration(minutesSince(a.startedAt)))] : null,
      ["Work date", esc(fmtDate(a.workDate))],
      a.resultRef && a.resultRef !== a.lotNo ? ["Packed lot", esc(a.resultRef)] : null,
    ];
    const grid = a.status === "done" ? facts(resultFacts(a, when), postedActs(a, bins)) : facts([["Task", esc(a.taskLabel)], ...when], postedActs(a, bins));
    const hint = a.status === "open"
      ? `<p class="lwf-callout">${icon("user")}<span>${esc(a.operatorName.split(" (")[0])} scans their badge to finish this.</span></p>` : "";
    openSheet("detail", {
      chip: statusChip,
      title: a.partNo,
      sub: full.partName,
      meta: [["tag", a.qdId ? `QA tag #${a.qdId}` : ""], ["user", a.operatorName]],
      mono: a.lotNo,
    }, `${hint}${grid}${binsTable(bins)}${form.tag ? tagBlock(form.tag) : ""}`, "", meta.tone);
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
            <strong class="lwf-pick__title">${icon(t.icon || "check-circle", 16, `lwf-pick__ico lwf-pick__ico--${t.tone || "insp"}`)}<span>${esc(a.partNo)}</span></strong>
            ${badge}
            ${right}
          </span>
          ${a.partName ? `<span class="lwf-pick__name">${esc(a.partName)}</span>` : ""}
          <span class="lwf-pick__meta">
            <span class="lwf-pick__pill"># ${esc(a.lotNo)}</span>
            ${a.qdId ? `<span class="lwf-pick__pill">${icon("tag", 16)}${esc(a.qdId)}</span>` : ""}
            <span class="lwf-pick__op">${esc(String(a.operatorName || "").split(" (")[0])}</span>
            ${qty}
          </span>
        </span>
        <span class="lwf-pick__chev" aria-hidden="true">${icon("chevron-right")}</span>
      </button>`;
  }

  function groupHtml(list, hint) {
    const order = ["inspection", "qa_disposition", "packing"];
    return order.map((task) => {
      const items = list.filter((a) => a.task === task);
      if (!items.length) return "";
      const t = TASKS[task];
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
    counts.done.textContent = String(done.filter((a) => a.status === "done").length);
    panels.running.innerHTML = running.length
      ? groupHtml(running, { icon: "user", text: "Badge to finish" })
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

  async function openCamera() {
    if (!window.ShopFloorScan) return;
    try {
      const hint = operator ? "Hold the bin's QA tag inside the frame" : "Hold your badge inside the frame";
      const text = await window.ShopFloorScan.capture({ hint });
      if (text) handleCode(text);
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
  camBtn.addEventListener("click", openCamera);
  opClear.addEventListener("click", () => {
    clearOperator();
    closeSheet();
    setStatus("");
  });

  function onAction(e) {
    const t = e.target.closest("button, a");
    if (!t || t.hasAttribute("data-sf-sheet-close")) return;
    if (t.hasAttribute("data-scan")) openCamera();
    else if (t.id === "lwf-start") guarded(doStart);
    else if (t.id === "lwf-save") guarded(doSave);
    else if (t.id === "lwf-cancel-task") guarded(doCancelTask);
    else if (t.dataset.print) printTags(Number(t.dataset.print));
    else if (t.dataset.activity) guarded(() => openDetail(Number(t.dataset.activity)));
  }
  barEl.addEventListener("click", onAction);
  sheet.addEventListener("click", onAction);
  detailEl.addEventListener("click", (e) => {
    if (e.target.closest("[data-sf-sheet-close]")) closeSheet();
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
  loadList();
  setInterval(() => { if (!viewOpen()) loadList(); }, 60000);
  renderPlaceholder();
  // Moving between phone and desktop width: put an open step where that layout shows it.
  desk.addEventListener("change", () => {
    if (!sheetKind) { ui.sheetHide(sheet); renderPlaceholder(); return; }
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
  if (binParam && /^(ok|qa|pk)-[0-9]+-[A-Za-z2-7]{10}$/i.test(binParam)) pendingTag = `/lwbin/${binParam}`;
  else if (tagParam && /^[0-9]+$/.test(tagParam)) pendingTag = `/return/${tagParam}`;
  const bootBadge = badgeParam && /^[0-9]+(-[A-Za-z2-7]{10})?$/.test(badgeParam) ? badgeParam : recalledBadge();
  if (bootBadge) handleCode(`/badge/${bootBadge}`);
  else if (pendingTag) setStatus("Got the tag. Now scan your badge.");
  try { if (location.search) history.replaceState(null, "", "/lw"); } catch (err) { /* ignore */ }
})();
