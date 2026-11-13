/**
 * DPR — Daily Production Review (Hub)
 * Ported from Original Dashboard dpr.js: debounced auto-save,
 * /api/dpr/qr-list QR map, column drag/pin/sort, version polling.
 *
 * `window.DPR_POLL_INTERVAL_MS` is set in hub.html from server config (see `dpr_poll_interval_ms`).
 * hub_dpr.html does not set it — the Hub shell loads first. Fallback matches `DPR_POLL_INTERVAL_MS_DEFAULT` in backend/config.py.
 */
window.DprPage = (() => {
  const BASE = "/api";
  /** @see backend/config.py DPR_POLL_INTERVAL_MS_DEFAULT */
  const DPR_POLL_FALLBACK_MS = 500000;
  let machines = [];
  let operators = [];
  let parts = [];
  let pendingRows = [];
  let monthlyKpi = null;
  let deriveTimer = null;
  let deriveIdx = null;
  let snapshotSaveTimer = null;
  let dprPollTimer = null;
  let dprFullscreenMode = false;
  let dprFullscreenKeyHandlerBound = false;
  let breakdownOperators = [];
  let breakdownOperatorByLabel = new Map();
  let breakdownModalState = null;
  let breakdownSubmitting = false;
  const DPR_POLL_MS = Number(
    window.DPR_POLL_INTERVAL_MS != null ? window.DPR_POLL_INTERVAL_MS : DPR_POLL_FALLBACK_MS
  );
  const breakdownAccess = Array.isArray(window.CURRENT_PERMISSIONS?.plusAccess)
    ? window.CURRENT_PERMISSIONS.plusAccess.includes("edit_dpr")
    : false;
  let suppressRealtimeReloadUntil = 0;
  let lastVersionToken = null;
  const rowAutoSaveTimers = new WeakMap();
  const DPR_PARTS_DATALIST_ID = "dpr-parts-datalist";
  const DPR_LAYOUT_STORAGE_KEY = "dpr_layout_v2";
  let dprDragCol = null;
  /** machineId -> { machineId, machineLabel, pngUrl, scanUrl } */
  let qrByMachine = new Map();
  /** Optional client-side sort (like generic report tables). */
  let dprSortBy = null;
  let dprSortDir = "asc";
  /** Multi-select shift filter. Empty / all four ⇒ show every shift. Day KPIs stay full-day. */
  let shiftFilterCodes = new Set(["1", "2", "3", "G"]);
  let currentShiftCode = "1";
  let currentReviewDate = "";
  const SHIFT_OPTIONS = [
    { code: "1", label: "1st", window: "6am–2pm" },
    { code: "2", label: "2nd", window: "2pm–10pm" },
    { code: "3", label: "3rd", window: "10pm–6am" },
    { code: "G", label: "General", window: "9am–5:30pm" },
  ];
  const ALL_SHIFT_CODES = SHIFT_OPTIONS.map((s) => s.code);

  function shiftOf(row) {
    const code = String(row?.shiftCode || "1").trim().toUpperCase();
    return SHIFT_OPTIONS.some((s) => s.code === code) ? code : "1";
  }

  function orderedShiftCodes(codes) {
    const set = new Set((codes || []).map((c) => shiftOf({ shiftCode: c })));
    return ALL_SHIFT_CODES.filter((c) => set.has(c));
  }

  /** Toggle a shift chip. Any combination of 1/2/3/G is allowed; last chip stays on. */
  function toggleRowShiftCode(row, code) {
    const target = shiftOf({ shiftCode: code });
    const set = new Set(rowShiftCodes(row));
    if (set.has(target)) {
      if (set.size <= 1) return false;
      set.delete(target);
    } else {
      set.add(target);
    }
    row.shiftCodes = orderedShiftCodes([...set]);
    normalizeRowShifts(row);
    return true;
  }

  function shiftShortLabel(code) {
    const hit = SHIFT_OPTIONS.find((s) => s.code === code);
    if (!hit) return code;
    return hit.code === "G" ? "Gen" : hit.label;
  }

  function shiftOptionLabel(code) {
    const hit = SHIFT_OPTIONS.find((s) => s.code === code);
    return hit ? `${hit.label} · ${hit.window}` : code;
  }

  function allShiftsSelected() {
    return ALL_SHIFT_CODES.every((c) => shiftFilterCodes.has(c));
  }

  function seedShiftCode() {
    const live = shiftOf({ shiftCode: currentShiftCode });
    if (allShiftsSelected() || shiftFilterCodes.size === 0) {
      return live || "1";
    }
    if (shiftFilterCodes.has(live)) return live;
    for (const c of ALL_SHIFT_CODES) {
      if (shiftFilterCodes.has(c)) return c;
    }
    return live || "1";
  }

  function rowShiftCodes(row) {
    if (Array.isArray(row?.shiftCodes) && row.shiftCodes.length) {
      return orderedShiftCodes(row.shiftCodes);
    }
    return [shiftOf(row)];
  }

  function normalizeRowShifts(row) {
    if (!row) return row;
    const codes = orderedShiftCodes(rowShiftCodes(row));
    row.shiftCodes = codes.length ? codes : ["1"];
    row.shiftCode = row.shiftCodes[0] || "1";
    row.shiftLabel = shiftOptionLabel(row.shiftCode);
    const rawMap = row.idByShift && typeof row.idByShift === "object" ? { ...row.idByShift } : {};
    if (row.id != null) {
      const owned = Object.entries(rawMap).find(([, rid]) => Number(rid) === Number(row.id));
      if (!owned) rawMap[row.shiftCode] = row.id;
    }
    const nextMap = {};
    const seen = new Set();
    // Selected shifts first (display / primary ids).
    row.shiftCodes.forEach((c) => {
      const rid = rawMap[c];
      if (rid == null || rid === "") return;
      const n = Number(rid);
      if (!Number.isFinite(n) || seen.has(n)) return;
      nextMap[c] = rid;
      seen.add(n);
    });
    // Keep deselected shift ids until saveRow deletes them.
    Object.entries(rawMap).forEach(([code, rid]) => {
      const c = shiftOf({ shiftCode: code });
      if (row.shiftCodes.includes(c) || rid == null || rid === "") return;
      const n = Number(rid);
      if (!Number.isFinite(n) || seen.has(n)) return;
      nextMap[c] = rid;
      seen.add(n);
    });
    row.idByShift = nextMap;
    row.id = row.idByShift[row.shiftCode] || row.idByShift[row.shiftCodes[0]] || row.id || null;
    return row;
  }

  function mergeShiftSiblingRows(rows) {
    const out = [];
    const map = new Map();
    (rows || []).forEach((raw) => {
      const row = normalizeRowShifts({ ...raw, idByShift: { ...(raw.idByShift || {}) } });
      const mid = String(row.machineId || "").trim();
      const part = String(row.partNo || "").trim().toLowerCase();
      if (!mid || !part) {
        out.push(row);
        return;
      }
      const key = `${mid.toLowerCase()}|${part}`;
      if (!map.has(key)) {
        map.set(key, row);
        out.push(row);
        return;
      }
      const base = map.get(key);
      rowShiftCodes(row).forEach((code) => {
        if (!base.shiftCodes.includes(code)) base.shiftCodes.push(code);
      });
      Object.entries(row.idByShift || {}).forEach(([code, id]) => {
        if (id != null) base.idByShift[code] = id;
      });
      if (row.id != null) base.idByShift[shiftOf(row)] = row.id;
      if ((base.plannedQty == null || base.plannedQty === "") && row.plannedQty != null) {
        base.plannedQty = row.plannedQty;
      }
      if ((base.producedQty == null || base.producedQty === "") && row.producedQty != null) {
        base.producedQty = row.producedQty;
      }
      if (!base.operatorId && row.operatorId) {
        base.operatorId = row.operatorId;
        base.operatorLabel = row.operatorLabel || "";
      }
      if (!base.toolNo && row.toolNo) base.toolNo = row.toolNo;
      if (!base.remarks && row.remarks) base.remarks = row.remarks;
      normalizeRowShifts(base);
    });
    return out;
  }

  function rowInShiftFilter(row) {
    if (allShiftsSelected() || shiftFilterCodes.size === 0) return true;
    return rowShiftCodes(row).some((code) => shiftFilterCodes.has(code));
  }

  function buildShiftMultiControl(row, idx, dateVal, editable) {
    const wrap = document.createElement("div");
    wrap.className = "ti-dpr-shift-multi";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "Shifts");
    normalizeRowShifts(row);
    SHIFT_OPTIONS.forEach((s) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ti-dpr-shift-chip" + (row.shiftCodes.includes(s.code) ? " is-on" : "");
      btn.textContent = shiftShortLabel(s.code);
      btn.title = shiftOptionLabel(s.code);
      btn.setAttribute("aria-pressed", row.shiftCodes.includes(s.code) ? "true" : "false");
      if (!editable) {
        btn.disabled = true;
      } else {
        btn.addEventListener("click", async () => {
          if (row._shiftSaveLock) return;
          if (!toggleRowShiftCode(row, s.code)) return;
          row._shiftSaveLock = true;
          try {
            await autoSaveReadyRow(idx, dateVal);
          } finally {
            row._shiftSaveLock = false;
          }
          render();
        });
      }
      wrap.appendChild(btn);
    });
    return wrap;
  }

  function paintShiftFilter() {
    const root = document.getElementById("dpr-shift-filter");
    if (!root) return;
    const allOn = allShiftsSelected() || shiftFilterCodes.size === 0;
    root.querySelectorAll("[data-shift]").forEach((btn) => {
      const code = btn.getAttribute("data-shift");
      const on = code === "all" ? allOn : allOn || shiftFilterCodes.has(code);
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  /** Edit mode: one blank line per machine. Fullscreen/readonly: filled lines only. */
  function syncPendingRowsForMode() {
    const dateVal = document.getElementById("dpr-date")?.value || "";
    const editable = applyEditabilityForDate(dateVal);
    const kept = mergeShiftSiblingRows(
      (pendingRows || []).filter(
        (r) =>
          r?.id ||
          Object.values(r?.idByShift || {}).some(Boolean) ||
          String(r?.partNo || "").trim()
      )
    );
    pendingRows = editable ? buildEditorRows(kept, seedShiftCode()) : kept;
    sortPendingRowsByMachine();
  }

  /** Filter changes only affect visibility — never rebuild pendingRows. */
  function applyShiftFilterChange() {
    paintShiftFilter();
    render();
  }

  const SORTABLE_COLS = new Set([
    "machine",
    "shift",
    "operator",
    "part_no",
    "part_name",
    "planned_qty",
    "produced_qty",
    "produced_pct",
    "remarks",
    "rm_issued",
    "rm_available",
    "rm_code",
    "rm_coverage_nos",
    "rm_allocated",
    "tool_no",
    "strokes_consumed",
    "pm_due",
  ]);

  const DPR_DEFAULT_COL_ORDER = [
    "actions",
    "machine",
    "shift",
    "operator",
    "qr",
    "part_no",
    "part_name",
    "produced_qty",
    "planned_qty",
    "produced_pct",
    "remarks",
    "rm_issued",
    "rm_available",
    "rm_code",
    "rm_coverage_nos",
    "rm_allocated",
    "tool_no",
    "strokes_consumed",
    "pm_due",
  ];

  let dprLayout = { order: [...DPR_DEFAULT_COL_ORDER], pinnedLeft: [], widths: {} };
  const DPR_MIN_COL_WIDTHS = { shift: 180 };

  /** @type {{ col: string, startX: number, origW: number } | null} */
  let dprResizeDrag = null;

  function qs(o) {
    const s = new URLSearchParams();
    Object.entries(o).forEach(([k, v]) => {
      if (v != null && v !== "") s.set(k, String(v));
    });
    return s.toString();
  }

  async function apiFetch(url, opts) {
    if (typeof window.apiFetch === "function") {
      return window.apiFetch(url, opts);
    }
    const r = await fetch(url, opts);
    if (r.status === 401) {
      window.location.href = "/login";
      throw new Error("Session expired");
    }
    if (!r.ok) {
      let m = `Error ${r.status}`;
      try {
        const b = await r.json();
        if (b.error) m = b.error;
      } catch (_) {}
      throw new Error(m);
    }
    return r.json();
  }

  const Api = {
    options: () => apiFetch(`${BASE}/dpr/options`),
    derived: (partNo, plannedQty, date, toolNo) => {
      const params = { partNo, plannedQty, date };
      if (toolNo) params.toolNo = toolNo;
      return apiFetch(`${BASE}/dpr/derived?${qs(params)}`);
    },
    summary: (date) => apiFetch(`${BASE}/dpr/summary?${qs({ date })}`),
    rows: (date) => apiFetch(`${BASE}/dpr/rows?${qs({ date })}`),
    save: (payload) =>
      apiFetch(`${BASE}/dpr/rows`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    del: (id) => apiFetch(`${BASE}/dpr/rows/${encodeURIComponent(id)}`, { method: "DELETE" }),
    saveSnapshot: (payload) =>
      apiFetch(`${BASE}/dpr/snapshot`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    version: (date) => apiFetch(`${BASE}/dpr/version?${qs({ date })}`),
    qrList: () => apiFetch(`${BASE}/dpr/qr-list`),
    breakdownOperators: () => apiFetch(`${BASE}/tool-breakdowns/operators/dpr?otid=1`),
    breakdownList: (params) => apiFetch(`${BASE}/tool-breakdowns?${qs(params || {})}`),
    breakdownCreate: (payload) =>
      apiFetch(`${BASE}/tool-breakdowns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
  };

  /** Use current page origin so Open receiver matches http/https + port. */
  function receiverUrlFromScan(scanUrl) {
    try {
      const scanned = new URL(String(scanUrl || ""), window.location.href);
      if (!scanned.pathname) return String(scanUrl || "#");
      return `${window.location.origin}${scanned.pathname}${scanned.search || ""}`;
    } catch (e) {
      return String(scanUrl || "#");
    }
  }

  function openQrModal(info) {
    const modal = document.getElementById("dpr-qr-modal");
    const img = document.getElementById("dpr-qr-modal-img");
    const title = document.getElementById("dpr-qr-modal-title");
    const link = document.getElementById("dpr-qr-modal-link");
    if (!modal || !img || !title || !link) return;
    title.textContent = `${info.machineLabel || info.machineId || "Machine"} — QR`;
    img.src = info.pngUrl;
    img.alt = "Machine QR code";
    link.href = receiverUrlFromScan(info.scanUrl);
    modal.classList.remove("dpr-hidden");
  }

  function closeQrModal() {
    const modal = document.getElementById("dpr-qr-modal");
    if (modal) modal.classList.add("dpr-hidden");
  }

  function openDprWarningModal(message) {
    const modal = document.getElementById("dpr-warning-modal");
    const messageEl = document.getElementById("dpr-warning-modal-message");
    if (!modal || !messageEl) {
      notify(message || "Selection blocked", true);
      return;
    }
    messageEl.textContent = message || "Selection blocked";
    modal.classList.remove("dpr-hidden");
  }

  function closeDprWarningModal() {
    const modal = document.getElementById("dpr-warning-modal");
    if (modal) modal.classList.add("dpr-hidden");
  }

  async function refreshQrMap() {
    try {
      const res = await Api.qrList();
      qrByMachine = new Map();
      (res.items || []).forEach((it) => {
        qrByMachine.set(String(it.machineId), it);
      });
    } catch (e) {
      console.warn(e);
      qrByMachine = new Map();
    }
  }

  function isBackdated(dateValue) {
    const d = String(dateValue || "").trim();
    if (!d) return false;
    const today = todayIso();
    const live = String(currentReviewDate || today);
    const earliest = live < today ? live : today;
    return d < earliest;
  }

  function todayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function formatCellNumber(value) {
    if (value === null || value === undefined) return "—";
    const n = Number(value);
    if (Number.isNaN(n)) return String(value);
    return n.toLocaleString("en-IN", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 4,
    });
  }

  function notify(msg, isError) {
    if (typeof window.showSnackbar === "function") {
      const phoneTone = window.PhoneUI && PhoneUI.isPhone() ? (isError ? "error" : "success") : undefined;
      window.showSnackbar(msg || (isError ? "Something went wrong" : "Done"), phoneTone);
    } else if (msg) {
      console.log(msg);
    }
  }

  function formatDateTimeLocal(d) {
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function breakdownUserLabel(user) {
    if (!user) return "";
    const label = String(user.label || "").trim();
    if (label) return label;
    const first = String(user.firstName || "").trim();
    const last = String(user.lastName || "").trim();
    const name = [first, last].filter(Boolean).join(" ").trim();
    const login = String(user.login || "").trim();
    if (name && login && name.toLowerCase() !== login.toLowerCase()) {
      return `${name} (${login})`;
    }
    return name || login;
  }

  function hasDprProducedQty(row) {
    const q = row?.producedQty;
    if (q === null || q === undefined || q === "") return false;
    return Number.isFinite(Number(q));
  }

  function isNpdPart(partNo) {
    const key = String(partNo || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
    return key === "npd1" || key === "npd001"
      || key === "npd2" || key === "npd002"
      || key === "npd3" || key === "npd003"
      || key === "npd4" || key === "npd004"
      || key === "npdxxx";
  }

  function npdToolHint() {
    return "NPD part — tool not required.";
  }

  async function toolHasActiveBreakdown(toolNo) {
    const normalized = String(toolNo || "").trim();
    if (!normalized) return false;
    try {
      const rows = await Api.breakdownList({ status: "active", toolNo: normalized, limit: 1 });
      return Array.isArray(rows) && rows.length > 0;
    } catch (e) {
      console.warn("Breakdown check failed:", e);
      return false;
    }
  }

  function syncBreakdownButton(tr, row) {
    if (!tr || !breakdownAccess) return;
    const brBtn = tr.querySelector(".dpr-breakdown-btn");
    if (!brBtn) return;
    if (isNpdPart(row?.partNo)) {
      brBtn.disabled = true;
      brBtn.title = "Tooldown is not used for NPD parts";
      return;
    }
    const ok = hasDprProducedQty(row);
    brBtn.disabled = !ok;
    brBtn.title = ok
      ? "Raise tooldown"
      : "Enter Produced Qty on this line first (0 is allowed)";
  }

  function refreshBreakdownOperators() {
    const dl = document.getElementById("dpr-breakdown-operators");
    if (!dl) return;
    dl.innerHTML = "";
    breakdownOperatorByLabel = new Map();
    (breakdownOperators || []).forEach((u) => {
      const label = breakdownUserLabel(u);
      if (!label) return;
      breakdownOperatorByLabel.set(label, u);
      const opt = document.createElement("option");
      opt.value = label;
      dl.appendChild(opt);
    });
  }

  async function loadBreakdownOperators() {
    try {
      breakdownOperators = await Api.breakdownOperators();
    } catch (e) {
      console.warn("Failed to load breakdown operators:", e);
      breakdownOperators = [];
    }
    refreshBreakdownOperators();
  }

  function setBreakdownWarning(text) {
    const warn = document.getElementById("dpr-breakdown-warning");
    if (!warn) return;
    if (text) {
      warn.textContent = text;
      warn.style.display = "block";
    } else {
      warn.textContent = "";
      warn.style.display = "none";
    }
  }

  function setBreakdownModalSuccess(isSuccess) {
    const title = document.getElementById("dpr-breakdown-title");
    const form = document.getElementById("dpr-breakdown-form");
    const success = document.getElementById("dpr-breakdown-success");
    const cancelBtn = document.getElementById("dpr-breakdown-cancel");
    const submitBtn = document.getElementById("dpr-breakdown-submit");
    if (title) title.textContent = isSuccess ? "Request Raised Successfully" : "Raise Tooldown";
    if (form) form.style.display = isSuccess ? "none" : "flex";
    if (success) success.style.display = "none";
    if (cancelBtn) cancelBtn.textContent = isSuccess ? "Close" : "Cancel";
    if (submitBtn) submitBtn.style.display = isSuccess ? "none" : "";
  }

  function populateToolSelect(el, tools, selectedTool) {
    if (!el) return "";
    el.innerHTML = "";
    const selectedKey = String(selectedTool || "").trim().toLowerCase();
    let resolved = "";
    tools.forEach((toolNo) => {
      const opt = document.createElement("option");
      opt.value = toolNo;
      opt.textContent = toolNo;
      if (!resolved && toolNo.toLowerCase() === selectedKey) {
        opt.selected = true;
        resolved = toolNo;
      }
      el.appendChild(opt);
    });
    if (!resolved && tools.length) {
      el.selectedIndex = 0;
      resolved = tools[0];
    }
    return resolved;
  }

  function isActiveToolForRow(row, toolNo) {
    const key = String(toolNo || "").trim().toLowerCase();
    if (!key) return false;
    const tools = Array.isArray(row?.tools) ? row.tools : [];
    return tools.some((t) => String(t || "").trim().toLowerCase() === key);
  }

  function buildToolNoCell(row, idx, editable, dateVal, tr) {
    const td = document.createElement("td");
    td.dataset.colName = "tool_no";
    const partNo = String(row.partNo || "").trim();
    const tools = Array.isArray(row.tools)
      ? row.tools.map((t) => String(t || "").trim()).filter(Boolean)
      : [];

    if (editable && partNo && tools.length > 1) {
      const sel = document.createElement("select");
      sel.className = "ti-dpr-select dpr-select dpr-tool-select";
      const resolved = populateToolSelect(sel, tools, row.toolNo);
      if (!row.toolNo && resolved) row.toolNo = resolved;
      sel.addEventListener("change", async () => {
        const toolNo = String(sel.value || "").trim();
        if (!toolNo) return;
        if (!isNpdPart(partNo) && (await toolHasActiveBreakdown(toolNo))) {
          sel.value = pendingRows[idx].toolNo || "";
          openDprWarningModal(
            `Tool ${toolNo} is in an active tooldown and has not been closed yet. Please choose a different tool.`
          );
          return;
        }
        pendingRows[idx].toolNo = toolNo;
        await refreshDerived(idx, { selectedToolNo: toolNo });
        const setCell = (colName, value) => {
          const cel = tr.querySelector(`[data-col-name="${colName}"]`);
          if (cel) cel.textContent = formatCellNumber(value);
        };
        setCell("strokes_consumed", pendingRows[idx].strokesConsumed);
        setCell("pm_due", pendingRows[idx].pmDue);
        scheduleRowAutoSave(pendingRows[idx], dateVal, 0);
      });
      td.appendChild(sel);
    } else {
      td.textContent = formatCellNumber(row.toolNo);
    }
    return td;
  }

  async function pickAvailableTool(row) {
    const tools = Array.isArray(row?.tools)
      ? row.tools.map((t) => String(t || "").trim()).filter(Boolean)
      : [];
    if (!tools.length) return "";
    for (const toolNo of tools) {
      if (!(await toolHasActiveBreakdown(toolNo))) return toolNo;
    }
    return "";
  }

  async function loadActiveToolsForRow(row) {
    let tools = Array.isArray(row?.tools)
      ? row.tools.map((t) => String(t || "").trim()).filter(Boolean)
      : [];
    if (!tools.length && String(row?.partNo || "").trim()) {
      const pq = row.plannedQty === null || row.plannedQty === undefined ? 0 : row.plannedQty;
      const dateVal = document.getElementById("dpr-date")?.value || "";
      const res = await Api.derived(row.partNo, pq, dateVal, row.toolNo || undefined);
      tools = Array.isArray(res.tools)
        ? res.tools.map((t) => String(t || "").trim()).filter(Boolean)
        : [];
      row.tools = tools;
      if (!row.toolNo && res.toolNo) row.toolNo = res.toolNo;
    }
    return tools;
  }

  async function checkOpenBreakdown(toolNo) {
    if (!toolNo) return false;
    try {
      const rows = await Api.breakdownList({ status: "active", toolNo, limit: 1 });
      return Array.isArray(rows) && rows.length > 0;
    } catch (e) {
      console.warn("Breakdown check failed:", e);
      return false;
    }
  }

  function closeBreakdownModal() {
    const modal = document.getElementById("dpr-breakdown-modal");
    if (modal) modal.classList.remove("open");
    breakdownModalState = null;
    breakdownSubmitting = false;
    setBreakdownWarning("");
  }

  async function openBreakdownModal(row) {
    const modal = document.getElementById("dpr-breakdown-modal");
    if (!modal) return;
    if (isNpdPart(row?.partNo)) return;
    if (!hasDprProducedQty(row)) {
      notify("Enter Produced Qty on this line before raising a tooldown (0 is allowed).", true);
      return;
    }
    const rowIdx = pendingRows.indexOf(row);
    const dateVal = document.getElementById("dpr-date")?.value || "";
    const selectedToolBeforeSave = String(row?.toolNo || "").trim();
    if (rowIdx >= 0 && dateVal) {
      await saveRow(rowIdx, dateVal, { silent: true });
      row = pendingRows[rowIdx];
      if (!hasDprProducedQty(row)) {
        notify("Enter Produced Qty on this line before raising a tooldown (0 is allowed).", true);
        return;
      }
      if (selectedToolBeforeSave) row.toolNo = selectedToolBeforeSave;
    }
    let tools = [];
    try {
      tools = await loadActiveToolsForRow(row);
    } catch (e) {
      console.error(e);
      notify(e.message || "Could not load tools for this part.", true);
      return;
    }
    if (!tools.length) {
      notify("No active tools found for this part.", true);
      return;
    }
    const machineLabel = row?.machineLabel || labelByMachineId(row?.machineId) || row?.machineId || "";
    const partNo = row?.partNo || "";
    const partName = row?.partName || "";
    const selectedTool = String(row?.toolNo || "").trim();
    if (!selectedTool) {
      notify("Select a tool on this line before raising a tooldown.", true);
      return;
    }
    if (!isActiveToolForRow(row, selectedTool)) {
      notify("Selected tool is not active for this part.", true);
      return;
    }
    const issueInput = document.getElementById("dpr-breakdown-issue");
    const priorityInput = document.getElementById("dpr-breakdown-priority");
    const toolDownInput = document.getElementById("dpr-breakdown-tooldown");
    const operatorInput = document.getElementById("dpr-breakdown-operator");
    const submitBtn = document.getElementById("dpr-breakdown-submit");
    const now = new Date();

    setBreakdownModalSuccess(false);
    const machineEl = document.getElementById("dpr-breakdown-machine");
    const partNoEl = document.getElementById("dpr-breakdown-partno");
    const partNameEl = document.getElementById("dpr-breakdown-partname");
    const toolNoEl = document.getElementById("dpr-breakdown-toolno");
    const downtimeEl = document.getElementById("dpr-breakdown-downtime");
    const producedEl = document.getElementById("dpr-breakdown-produced");
    if (machineEl) machineEl.value = String(machineLabel || "");
    if (partNoEl) partNoEl.value = String(partNo || "");
    if (partNameEl) partNameEl.value = String(partName || "");
    if (toolNoEl) toolNoEl.value = selectedTool;
    if (downtimeEl) downtimeEl.value = formatDateTimeLocal(now);
    if (producedEl) producedEl.value = formatCellNumber(row?.producedQty);
    if (issueInput) issueInput.value = "";
    if (priorityInput) priorityInput.value = "Immediate";
    if (toolDownInput) toolDownInput.value = "Breakdown";
    if (operatorInput) operatorInput.value = "";
    if (submitBtn) submitBtn.disabled = true;
    breakdownSubmitting = false;
    setBreakdownWarning("Checking for existing open tooldowns...");

    breakdownModalState = {
      row,
      toolNo: selectedTool,
      partNo,
      partName,
      machineId: row?.machineId || "",
      machineName: machineLabel,
      dprRowId: row?.id || null,
      dprProducedQty: row?.producedQty ?? null,
    };

    modal.classList.add("open");

    const hasOpen = await checkOpenBreakdown(selectedTool);
    if (submitBtn) submitBtn.disabled = hasOpen;
    setBreakdownWarning(
      hasOpen ? "An open tooldown already exists for this tool." : ""
    );
    if (submitBtn && !hasOpen) submitBtn.disabled = false;
  }

  function formatKpiQty(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    return Number(value).toLocaleString("en-IN", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
  }

  function formatKpiQtyPhone(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    const n = Number(value);
    const abs = Math.abs(n);
    if (abs >= 1e7) {
      return `${(n / 1e7).toLocaleString("en-IN", {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      })} Cr`;
    }
    if (abs >= 1e5) {
      return `${(n / 1e5).toLocaleString("en-IN", {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      })} L`;
    }
    return formatKpiQty(value);
  }

  function formatProducedPercent(planned, produced) {
    const p = Number(planned);
    if (!Number.isFinite(p) || p <= 0) return "—";
    if (produced === null || produced === undefined || produced === "") return "—";
    const q = Number(produced);
    if (!Number.isFinite(q)) return "—";
    const pct = (100 * q) / p;
    return `${pct.toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 0 })}%`;
  }

  function formatPercentValue(value, { round = false } = {}) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    const n = round ? Math.round(Number(value)) : Number(value);
    return `${n.toLocaleString("en-IN", {
      minimumFractionDigits: 0,
      maximumFractionDigits: round ? 0 : 2,
    })}%`;
  }

  function setSnapshotValue(id, value) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = value === null || value === undefined || String(value).trim() === "" ? "—" : String(value);
  }

  function renderBottleneckGrid(text) {
    const grid = document.getElementById("dpr-bottleneck-grid");
    if (!grid) return;
    const lines = String(text || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    grid.innerHTML = "";
    if (lines.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ti-dpr-bottleneck-empty";
      empty.textContent = "No bottlenecks noted.";
      grid.appendChild(empty);
      return;
    }
    lines.forEach((line, i) => {
      const cell = document.createElement("div");
      cell.className = "ti-dpr-bottleneck-chip";
      const num = document.createElement("span");
      num.className = "ti-dpr-bottleneck-num";
      num.textContent = String(i + 1);
      const tx = document.createElement("span");
      tx.className = "ti-dpr-bottleneck-text";
      tx.textContent = line;
      tx.title = line;
      cell.title = line;
      cell.appendChild(num);
      cell.appendChild(tx);
      grid.appendChild(cell);
    });
  }

  function wireSnapshotEditors() {
    const root = document.getElementById("section-dpr");
    const canEdit = !!window.DPR_EDIT_ALLOWED && !dprFullscreenMode;
    const readOperators = document.getElementById("dpr-operators-read");
    const editOperators = document.getElementById("dpr-operators-edit");
    const bottleneckReadWrap = document.getElementById("dpr-board-bottleneck-read-wrap");
    const bottleneckInput = document.getElementById("dpr-board-bottleneck-input");
    if (canEdit) {
      if (readOperators) readOperators.style.display = "none";
      if (editOperators) editOperators.style.display = "flex";
      if (bottleneckReadWrap) bottleneckReadWrap.style.display = "none";
      if (bottleneckInput) bottleneckInput.style.display = "block";
    } else {
      if (readOperators) readOperators.style.display = "";
      if (editOperators) editOperators.style.display = "none";
      if (bottleneckReadWrap) bottleneckReadWrap.style.display = "";
      if (bottleneckInput) bottleneckInput.style.display = "none";
    }
    if (root && !root.dataset.snapshotWired) {
      root.dataset.snapshotWired = "1";
      const scheduleSave = () => {
        if (!window.DPR_EDIT_ALLOWED || dprFullscreenMode) return;
        if (snapshotSaveTimer) clearTimeout(snapshotSaveTimer);
        snapshotSaveTimer = setTimeout(saveSnapshot, 300);
      };
      const opPlanned = document.getElementById("dpr-op-planned-input");
      const opActual = document.getElementById("dpr-op-actual-input");
      const bIn = document.getElementById("dpr-board-bottleneck-input");
      if (opPlanned) opPlanned.addEventListener("input", scheduleSave);
      if (opActual) opActual.addEventListener("input", scheduleSave);
      if (bIn) bIn.addEventListener("input", scheduleSave);
    }
  }

  async function saveSnapshot() {
    if (!window.DPR_EDIT_ALLOWED || dprFullscreenMode) return;
    const reviewDate = document.getElementById("dpr-date")?.value || "";
    if (!reviewDate) return;
    const opPlanned = document.getElementById("dpr-op-planned-input")?.value ?? "";
    const opActual = document.getElementById("dpr-op-actual-input")?.value ?? "";
    const bottleneck = document.getElementById("dpr-board-bottleneck-input")?.value ?? "";
    try {
      await Api.saveSnapshot({
        reviewDate,
        operatorPlanned: opPlanned === "" ? null : Number(opPlanned),
        operatorActual: opActual === "" ? null : Number(opActual),
        bottleneckPending: bottleneck,
      });
    } catch (e) {
      setStatus(e.message || "Snapshot save failed", true);
    }
  }

  function computeByShiftFromPending() {
    const packed = {};
    SHIFT_OPTIONS.forEach((s) => {
      packed[s.code] = { planned: 0, produced: 0, lines: 0 };
    });
    pendingRows.forEach((row) => {
      const codes = rowShiftCodes(row);
      if (!codes.length) return;
      const planned = Number(row.plannedQty || 0);
      const produced =
        row.producedQty === null || row.producedQty === undefined ? 0 : Number(row.producedQty);
      // Match DB: multi-shift save writes the same qty to each selected shift row.
      codes.forEach((code) => {
        if (!packed[code]) return;
        packed[code].planned += planned;
        packed[code].produced += produced;
        packed[code].lines += 1;
      });
    });
    return packed;
  }

  function paintShiftBreakdown() {
    // Prefer live grid totals so chips match the row shift chips while editing.
    const localByShift = computeByShiftFromPending();
    const localHasData = SHIFT_OPTIONS.some((s) => {
      const b = localByShift[s.code] || {};
      return Number(b.planned || 0) > 0 || Number(b.produced || 0) > 0 || Number(b.lines || 0) > 0;
    });
    const apiByShift = monthlyKpi && monthlyKpi.byShift ? monthlyKpi.byShift : {};
    const byShift = localHasData ? localByShift : apiByShift;
    ["dpr-shift-breakdown", "dpr-shift-breakdown-phone"].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.replaceChildren();
      SHIFT_OPTIONS.forEach((s) => {
        const bucket = byShift[s.code] || {};
        const planned = Number(bucket.planned || 0);
        const produced = Number(bucket.produced || 0);
        const pct = planned > 0 ? (100 * produced) / planned : null;
        const chip = document.createElement("div");
        chip.className = "ti-dpr-shift-stat";
        chip.title = `${shiftOptionLabel(s.code)} · produced ${formatKpiQty(produced)} / planned ${formatKpiQty(planned)} · ${formatProducedPercent(planned, produced)}`;
        const label = document.createElement("span");
        label.className = "ti-dpr-shift-stat__label";
        label.textContent = shiftShortLabel(s.code);
        const nums = document.createElement("span");
        nums.className = "ti-dpr-shift-stat__nums";
        const value = document.createElement("span");
        value.className = "ti-dpr-shift-stat__value";
        value.textContent = `${formatKpiQty(produced)}/${formatKpiQty(planned)}`;
        const pctEl = document.createElement("span");
        pctEl.className = "ti-dpr-shift-stat__pct";
        pctEl.textContent = pct == null ? "—" : formatPercentValue(pct);
        if (pct != null) {
          pctEl.classList.toggle("dpr-kpi-value--pct-low", pct < 70);
          pctEl.classList.toggle("dpr-kpi-value--pct-good", pct >= 70);
        }
        nums.appendChild(value);
        nums.appendChild(pctEl);
        chip.appendChild(label);
        chip.appendChild(nums);
        el.appendChild(chip);
      });
    });
  }

  function setKpiProducedPctEl(id, value, { round = false } = {}) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = formatPercentValue(value, { round });
    el.classList.remove("dpr-kpi-value--pct-low", "dpr-kpi-value--pct-good", "ti-dpr-kpi--neg", "ti-dpr-kpi--pos");
    if (value === null || value === undefined || Number.isNaN(Number(value))) return;
    const v = Number(value);
    if (v < 70) el.classList.add("dpr-kpi-value--pct-low", "ti-dpr-kpi--neg");
    else el.classList.add("dpr-kpi-value--pct-good", "ti-dpr-kpi--pos");
  }

  function updateKpiStrip() {
    let dailyPlanned = 0;
    let dailyProduced = 0;
    pendingRows.forEach((row) => {
      dailyPlanned += Number(row.plannedQty || 0);
      const pq = row.producedQty;
      dailyProduced += pq === null || pq === undefined ? 0 : Number(pq);
    });

    const setText = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    setText("dpr-kpi-daily-planned", formatKpiQty(dailyPlanned));
    setText("dpr-kpi-daily-produced", formatKpiQty(dailyProduced));
    const dailyProducedPct = dailyPlanned > 0 ? (100 * dailyProduced) / dailyPlanned : null;
    setKpiProducedPctEl("dpr-kpi-daily-produced-pct", dailyProducedPct);
    paintShiftBreakdown();

    if (monthlyKpi && typeof monthlyKpi === "object") {
      const qtyFmt = hubPhone() ? formatKpiQtyPhone : formatKpiQty;
      setText("dpr-kpi-monthly-planned", qtyFmt(monthlyKpi.monthlyPlanned));
      setText("dpr-kpi-monthly-produced", qtyFmt(monthlyKpi.monthlyProduced));
      setText("dpr-kpi-monthly-actual-produced", qtyFmt(monthlyKpi.monthlyActualProduced));
      setText("dpr-kpi-monthly-excess", qtyFmt(monthlyKpi.monthlyExcessProduction));
      setKpiProducedPctEl("dpr-kpi-monthly-produced-pct", monthlyKpi.monthlyProducedPct, { round: true });
      if (hubPhone()) {
        const monthlyEls = [
          ["dpr-kpi-monthly-planned", monthlyKpi.monthlyPlanned],
          ["dpr-kpi-monthly-produced", monthlyKpi.monthlyProduced],
          ["dpr-kpi-monthly-actual-produced", monthlyKpi.monthlyActualProduced],
          ["dpr-kpi-monthly-excess", monthlyKpi.monthlyExcessProduction],
        ];
        monthlyEls.forEach(([id, raw]) => {
          const el = document.getElementById(id);
          if (el) el.title = formatKpiQty(raw);
        });
      }
      const opPlannedText = formatCellNumber(monthlyKpi.operatorPlanned);
      const opActualText = formatCellNumber(monthlyKpi.operatorActual);
      setSnapshotValue("dpr-operators-read", `${opPlannedText} / ${opActualText}`);
      const opPlannedInput = document.getElementById("dpr-op-planned-input");
      const opActualInput = document.getElementById("dpr-op-actual-input");
      if (opPlannedInput && document.activeElement !== opPlannedInput) {
        opPlannedInput.value =
          monthlyKpi.operatorPlanned === null || monthlyKpi.operatorPlanned === undefined
            ? ""
            : String(monthlyKpi.operatorPlanned);
      }
      if (opActualInput && document.activeElement !== opActualInput) {
        opActualInput.value =
          monthlyKpi.operatorActual === null || monthlyKpi.operatorActual === undefined
            ? ""
            : String(monthlyKpi.operatorActual);
      }
      setSnapshotValue(
        "dpr-machines-read",
        `${formatCellNumber(monthlyKpi.plannedMachines)} / ${formatCellNumber(monthlyKpi.totalMachines)}`,
      );
      setSnapshotValue(
        "dpr-tools-breakdown-read",
        formatCellNumber(monthlyKpi.activeToolBreakdowns ?? 0),
      );
      setSnapshotValue("dpr-board-last-planned", formatKpiQty(monthlyKpi.lastDayPlanned));
      setSnapshotValue("dpr-board-last-produced", formatKpiQty(monthlyKpi.lastDayProduced));
      setKpiProducedPctEl("dpr-board-last-achievement", monthlyKpi.lastDayAchievementPct);
      const bottleneckText = String(monthlyKpi.bottleneckPending || "").trim();
      renderBottleneckGrid(bottleneckText);
      const bottleneckInput = document.getElementById("dpr-board-bottleneck-input");
      if (bottleneckInput && document.activeElement !== bottleneckInput) {
        bottleneckInput.value = bottleneckText;
      }
    } else {
      setText("dpr-kpi-monthly-planned", "—");
      setText("dpr-kpi-monthly-produced", "—");
      setText("dpr-kpi-monthly-actual-produced", "—");
      setText("dpr-kpi-monthly-excess", "—");
      setKpiProducedPctEl("dpr-kpi-monthly-produced-pct", null);
      setSnapshotValue("dpr-operators-read", "—");
      setSnapshotValue("dpr-machines-read", "—");
      setSnapshotValue("dpr-tools-breakdown-read", "—");
      setSnapshotValue("dpr-board-last-planned", "—");
      setSnapshotValue("dpr-board-last-produced", "—");
      setKpiProducedPctEl("dpr-board-last-achievement", null);
      renderBottleneckGrid("");
    }

    const sumEl = document.getElementById("dpr-table-summary");
    if (sumEl) {
      const n = pendingRows.length;
      sumEl.textContent = n ? `${n.toLocaleString("en-IN")} line${n === 1 ? "" : "s"}` : "No lines";
    }
  }

  function setStatus(msg, isError) {
    const el = document.getElementById("dpr-status");
    if (!el) return;
    el.textContent = msg || "";
    el.style.color = isError ? "var(--clr-danger, #ef4444)" : "";
  }

  function applyDprFullscreenState() {
    document.body.classList.toggle("dpr-fullscreen-mode", dprFullscreenMode);
    const btn = document.getElementById("dpr-fullscreen-toggle");
    if (btn) {
      btn.textContent = dprFullscreenMode ? "🡽" : "⛶";
      btn.setAttribute("aria-pressed", dprFullscreenMode ? "true" : "false");
      btn.setAttribute("aria-label", dprFullscreenMode ? "Exit fullscreen" : "Toggle fullscreen");
      btn.title = dprFullscreenMode ? "Exit DPR fullscreen view" : "Toggle DPR fullscreen view";
    }
    wireSnapshotEditors();
    syncPendingRowsForMode();
  }

  function applyEditabilityForDate(dateVal) {
    const addBtn = document.getElementById("dpr-add-row");
    const canEdit =
      !!window.DPR_EDIT_ALLOWED && !isBackdated(dateVal) && !dprFullscreenMode;
    if (addBtn) addBtn.style.display = canEdit ? "" : "none";
    const th = document.getElementById("dpr-th-actions");
    if (th) th.classList.toggle("dpr-layout-hidden", !canEdit);
    return canEdit;
  }

  function partNameFor(partNo) {
    const key = String(partNo || "").trim();
    const keyLc = key.toLowerCase();
    const p = parts.find((x) => String(x.part_no || "").trim().toLowerCase() === keyLc);
    return p ? String(p.part_name || "").trim() : "";
  }

  function ensurePartDatalist() {
    let dl = document.getElementById(DPR_PARTS_DATALIST_ID);
    if (!dl) {
      dl = document.createElement("datalist");
      dl.id = DPR_PARTS_DATALIST_ID;
      document.body.appendChild(dl);
    }
    dl.innerHTML = "";
    parts.forEach((p) => {
      const partNo = String(p.part_no || "").trim();
      if (!partNo) return;
      const opt = document.createElement("option");
      opt.value = partNo;
      dl.appendChild(opt);
    });
  }

  function loadDprLayout() {
    try {
      const raw = window.localStorage.getItem(DPR_LAYOUT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      if (Array.isArray(parsed.order)) {
        dprLayout.order = parsed.order.map((x) => String(x || "").trim()).filter(Boolean);
      }
      if (Array.isArray(parsed.pinnedLeft)) {
        dprLayout.pinnedLeft = parsed.pinnedLeft.map((x) => String(x || "").trim()).filter(Boolean);
      }
      if (parsed.widths && typeof parsed.widths === "object") {
        dprLayout.widths = { ...parsed.widths };
        // Old cramped shift widths force a tall 2×2; bump once to the single-row default.
        if (dprLayout.widths.shift != null && Number(dprLayout.widths.shift) < DPR_MIN_COL_WIDTHS.shift) {
          dprLayout.widths.shift = DPR_MIN_COL_WIDTHS.shift;
        }
      }
    } catch (_) {
      /* ignore */
    }
  }

  function resetDprLayout(editable) {
    dprLayout = {
      order: editable
        ? [...DPR_DEFAULT_COL_ORDER]
        : DPR_DEFAULT_COL_ORDER.filter((c) => c !== "actions"),
      pinnedLeft: [],
      widths: {},
    };
    saveDprLayout();
    applyDprColumnLayout(editable);
    wireDprHeaderControls(editable);
    wireDprColumnSort(editable);
  }

  function saveDprLayout() {
    try {
      window.localStorage.setItem(DPR_LAYOUT_STORAGE_KEY, JSON.stringify(dprLayout));
    } catch (_) {
      /* ignore */
    }
  }

  /** Earliest created first within a machine; new unsaved lines last. */
  function createdSortKey(row) {
    const raw = row.createdAt || row.created_at || "";
    if (raw) {
      const t = Date.parse(String(raw).trim().replace(" ", "T"));
      if (!Number.isNaN(t)) {
        const id = Number(row.id);
        return [t, Number.isFinite(id) ? id : 0];
      }
    }
    const id = Number(row.id);
    if (Number.isFinite(id) && id > 0) return [id, id];
    return [Number.MAX_SAFE_INTEGER, 0];
  }

  function compareCreatedSort(a, b) {
    const ca = createdSortKey(a);
    const cb = createdSortKey(b);
    if (ca[0] !== cb[0]) return ca[0] - cb[0];
    return ca[1] - cb[1];
  }

  function sortPendingRowsByMachine() {
    const labelById = new Map(machines.map((m) => [String(m.id), String(m.label || m.id)]));
    pendingRows.sort((a, b) => {
      const al = String(a.machineLabel || labelById.get(String(a.machineId || "")) || a.machineId || "")
        .trim()
        .toLowerCase();
      const bl = String(b.machineLabel || labelById.get(String(b.machineId || "")) || b.machineId || "")
        .trim()
        .toLowerCase();
      if (al !== bl) return al.localeCompare(bl);
      return compareCreatedSort(a, b);
    });
  }

  function labelByMachineId(mid) {
    const m = machines.find((x) => String(x.id) === String(mid));
    return String(m?.label || mid || "");
  }

  function labelByOperatorId(oid) {
    const o = operators.find((x) => String(x.id) === String(oid));
    return String(o?.label || "");
  }

  const COL_TO_ROW_KEY = {
    rm_issued: "rmIssued",
    rm_available: "rmAvailable",
    rm_code: "rmCode",
    rm_coverage_nos: "rmCoverageNos",
    rm_allocated: "rmAllocated",
    tool_no: "toolNo",
    strokes_consumed: "strokesConsumed",
    pm_due: "pmDue",
  };

  function sortValueForColumn(row, col) {
    const p = Number(row.plannedQty);
    const q = row.producedQty;
    switch (col) {
      case "machine":
        return (row.machineLabel || labelByMachineId(row.machineId) || row.machineId || "").toLowerCase();
      case "shift":
        return shiftOf(row);
      case "operator":
        return (
          row.operatorLabel ||
          labelByOperatorId(row.operatorId) ||
          (row.operatorId != null ? String(row.operatorId) : "")
        ).toLowerCase();
      case "part_no":
        return String(row.partNo || "").toLowerCase();
      case "part_name":
        return String(row.partName || partNameFor(row.partNo) || "").toLowerCase();
      case "planned_qty":
        return Number.isFinite(p) ? p : -Infinity;
      case "produced_qty":
        return q === null || q === undefined || q === "" ? -Infinity : Number(q);
      case "produced_pct": {
        if (!Number.isFinite(p) || p <= 0) return -Infinity;
        const qq = Number(q);
        if (!Number.isFinite(qq)) return -Infinity;
        return (100 * qq) / p;
      }
      case "remarks":
        return String(row.remarks || "").toLowerCase();
      default: {
        const rk = COL_TO_ROW_KEY[col];
        if (!rk) return "";
        const v = row[rk];
        if (v === null || v === undefined) return -Infinity;
        const n = Number(v);
        if (Number.isFinite(n)) return n;
        return String(v).toLowerCase();
      }
    }
  }

  function applyPendingSort() {
    if (!dprSortBy || !SORTABLE_COLS.has(dprSortBy)) return;
    const dir = dprSortDir === "desc" ? -1 : 1;
    const col = dprSortBy;
    pendingRows.sort((a, b) => {
      const va = sortValueForColumn(a, col);
      const vb = sortValueForColumn(b, col);
      if (typeof va === "number" && typeof vb === "number") {
        if (va !== vb) return dir * (va - vb);
      } else {
        const sa = String(va);
        const sb = String(vb);
        if (sa !== sb) return dir * sa.localeCompare(sb);
      }
      const ma = sortValueForColumn(a, "machine").localeCompare(sortValueForColumn(b, "machine"));
      if (ma !== 0) return ma;
      return compareCreatedSort(a, b);
    });
  }

  function updateDprSortIndicators() {
    const table = document.getElementById("dpr-table");
    if (!table) return;
    table.querySelectorAll("thead th[data-col-name]").forEach((th) => {
      const c = th.dataset.colName;
      th.classList.remove("dpr-th-sorted-asc", "dpr-th-sorted-desc");
      let ind = th.querySelector(".dpr-sort-ind");
      if (!SORTABLE_COLS.has(c)) {
        if (ind) ind.textContent = "";
        return;
      }
      if (!ind) {
        ind = document.createElement("span");
        ind.className = "dpr-sort-ind";
        ind.setAttribute("aria-hidden", "true");
        th.appendChild(ind);
      }
      if (dprSortBy === c) {
        th.classList.add(dprSortDir === "desc" ? "dpr-th-sorted-desc" : "dpr-th-sorted-asc");
        ind.textContent = dprSortDir === "desc" ? " ▼" : " ▲";
      } else {
        ind.textContent = "";
      }
    });
  }

  function applyColumnWidths(table) {
    if (!table) return;
    const wmap = dprLayout.widths && typeof dprLayout.widths === "object" ? dprLayout.widths : {};
    table.querySelectorAll("[data-col-name]").forEach((cell) => {
      const k = String(cell.dataset.colName || "");
      const n = wmap[k];
      if (n != null && Number.isFinite(Number(n)) && Number(n) >= 40) {
        const px = `${Math.round(Number(n))}px`;
        cell.style.width = px;
        cell.style.minWidth = px;
        cell.style.maxWidth = px;
      } else if (DPR_MIN_COL_WIDTHS[k]) {
        const px = `${DPR_MIN_COL_WIDTHS[k]}px`;
        cell.style.width = px;
        cell.style.minWidth = px;
        cell.style.maxWidth = "";
      } else {
        cell.style.width = "";
        cell.style.minWidth = "";
        cell.style.maxWidth = "";
      }
    });
  }

  function attachDprResizeGlobals() {
    if (attachDprResizeGlobals._done) return;
    attachDprResizeGlobals._done = true;
    document.addEventListener("mousemove", (e) => {
      if (!dprResizeDrag) return;
      const table = document.getElementById("dpr-table");
      if (!table) return;
      const th = table.querySelector(`thead th[data-col-name="${dprResizeDrag.col}"]`);
      if (!th) return;
      const delta = e.pageX - dprResizeDrag.startX;
      const newW = Math.max(60, dprResizeDrag.origW + delta);
      if (!dprLayout.widths || typeof dprLayout.widths !== "object") dprLayout.widths = {};
      dprLayout.widths[dprResizeDrag.col] = newW;
      applyColumnWidths(table);
      applyDprPinnedStyles(table);
    });
    document.addEventListener("mouseup", () => {
      if (!dprResizeDrag) return;
      dprResizeDrag = null;
      document.body.classList.remove("dpr-col-resizing");
      saveDprLayout();
      const table = document.getElementById("dpr-table");
      if (table) applyDprPinnedStyles(table);
    });
  }

  function applyDprPinnedStyles(table) {
    if (!table) return;
    const all = table.querySelectorAll("[data-col-name]");
    all.forEach((el) => {
      el.classList.remove("is-pinned-left", "is-pinned-left-last");
      el.style.left = "";
      el.style.zIndex = "";
    });

    const headerPinned = Array.from(table.querySelectorAll("thead th[data-col-name]")).filter((th) =>
      dprLayout.pinnedLeft.includes(String(th.dataset.colName || "")),
    );
    let left = 0;
    headerPinned.forEach((th, i) => {
      const name = String(th.dataset.colName || "");
      const w = th.offsetWidth || 0;
      const cells = table.querySelectorAll(`[data-col-name="${name}"]`);
      cells.forEach((c) => {
        c.classList.add("is-pinned-left");
        c.style.left = `${left}px`;
        c.style.zIndex = c.tagName === "TH" ? String(80 - i) : String(20 - i);
      });
      left += w;
    });
    const last = headerPinned[headerPinned.length - 1];
    if (last) {
      const name = String(last.dataset.colName || "");
      table.querySelectorAll(`[data-col-name="${name}"]`).forEach((c) => c.classList.add("is-pinned-left-last"));
    }
  }

  function applyDprColumnLayout(editable) {
    const table = document.getElementById("dpr-table");
    if (!table) return;
    const headerRow = table.querySelector("thead tr");
    if (!headerRow) return;
    const ths = Array.from(headerRow.querySelectorAll("th[data-col-name]"));
    const available = ths.map((th) => String(th.dataset.colName || ""));
    if (!editable) dprLayout.order = dprLayout.order.filter((c) => c !== "actions");
    let order = [
      ...dprLayout.order.filter((c) => available.includes(c)),
      ...available.filter((c) => !dprLayout.order.includes(c)),
    ];
    const pinned = order.filter((c) => dprLayout.pinnedLeft.includes(c));
    const unpinned = order.filter((c) => !dprLayout.pinnedLeft.includes(c));
    order = [...pinned, ...unpinned];
    dprLayout.order = order;
    headerRow.innerHTML = "";
    order.forEach((name) => {
      const th = ths.find((x) => String(x.dataset.colName || "") === name);
      if (th) headerRow.appendChild(th);
    });

    const bodyRows = Array.from(table.querySelectorAll("tbody tr"));
    bodyRows.forEach((tr) => {
      if (tr.querySelector(".ti-dpr-empty")) return;
      const tds = Array.from(tr.querySelectorAll("td[data-col-name]"));
      const map = new Map(tds.map((td) => [String(td.dataset.colName || ""), td]));
      tds.forEach((td) => td.remove());
      order.forEach((name) => {
        const td = map.get(name);
        if (td) tr.appendChild(td);
      });
    });
    applyColumnWidths(table);
    applyDprPinnedStyles(table);
    saveDprLayout();
  }

  function wireDprHeaderControls(editable) {
    const table = document.getElementById("dpr-table");
    if (!table) return;
    const headers = Array.from(table.querySelectorAll("thead th[data-col-name]"));
    headers.forEach((th) => {
      const col = String(th.dataset.colName || "");
      if (!col) return;
      th.setAttribute("draggable", "true");

      if (!th.querySelector(".pin-toggle-btn")) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pin-toggle-btn";
        btn.title = "Pin column to left";
        btn.setAttribute("aria-label", "Pin column to left");
        btn.innerHTML = `
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M9 3h6v3l2 3v3H7V9l2-3V3zM12 12v9" />
          </svg>
        `;
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const pinned = dprLayout.pinnedLeft.includes(col);
          dprLayout.pinnedLeft = pinned
            ? dprLayout.pinnedLeft.filter((x) => x !== col)
            : [...dprLayout.pinnedLeft, col];
          applyDprColumnLayout(editable);
          wireDprHeaderControls(editable);
          wireDprColumnSort(editable);
        });
        th.insertBefore(btn, th.firstChild);
      }

      if (!th.querySelector(".dpr-col-resize")) {
        const rz = document.createElement("div");
        rz.className = "dpr-col-resize";
        rz.dataset.col = col;
        rz.title = "Drag to resize column";
        rz.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const w = th.offsetWidth || 120;
          dprResizeDrag = { col, startX: e.pageX, origW: w };
          document.body.classList.add("dpr-col-resizing");
        });
        th.appendChild(rz);
      }

      const pinBtn = th.querySelector(".pin-toggle-btn");
      if (pinBtn) {
        pinBtn.classList.toggle("is-pinned", dprLayout.pinnedLeft.includes(col));
      }

      th.ondragstart = (e) => {
        if (e.target && e.target.closest && e.target.closest(".pin-toggle-btn")) return;
        if (e.target && e.target.closest && e.target.closest(".dpr-col-resize")) {
          e.preventDefault();
          return;
        }
        dprDragCol = col;
        th.classList.add("is-dragging");
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      };
      th.ondragend = () => {
        dprDragCol = null;
        th.classList.remove("is-dragging");
        table.querySelectorAll("th").forEach((h) => h.classList.remove("drag-over"));
      };
      th.ondragover = (e) => {
        if (!dprDragCol || dprDragCol === col) return;
        e.preventDefault();
        th.classList.add("drag-over");
      };
      th.ondragleave = () => th.classList.remove("drag-over");
      th.ondrop = (e) => {
        if (!dprDragCol || dprDragCol === col) return;
        e.preventDefault();
        th.classList.remove("drag-over");
        const order = [...dprLayout.order];
        const from = order.indexOf(dprDragCol);
        const to = order.indexOf(col);
        if (from < 0 || to < 0 || from === to) return;
        const [item] = order.splice(from, 1);
        order.splice(to, 0, item);
        dprLayout.order = order;
        applyDprColumnLayout(editable);
        wireDprHeaderControls(editable);
        wireDprColumnSort(editable);
      };
    });
  }

  function wireDprColumnSort(editable) {
    const table = document.getElementById("dpr-table");
    if (!table) return;
    table.querySelectorAll("thead th[data-col-name]").forEach((th) => {
      const col = String(th.dataset.colName || "");
      if (!SORTABLE_COLS.has(col)) return;
      th.dataset.dprSortWired = th.dataset.dprSortWired || "";
      if (th.dataset.dprSortWired === "1") return;
      th.dataset.dprSortWired = "1";
      th.addEventListener("click", (e) => {
        if (e.target.closest && e.target.closest(".pin-toggle-btn")) return;
        if (e.target.closest && e.target.closest(".dpr-col-resize")) return;
        e.preventDefault();
        if (dprSortBy === col) {
          if (dprSortDir === "asc") dprSortDir = "desc";
          else {
            dprSortBy = null;
            dprSortDir = "asc";
          }
        } else {
          dprSortBy = col;
          dprSortDir = "asc";
        }
        applyPendingSort();
        render();
      });
    });
  }

  function blankEditorRow(machineId = "", machineLabel = "", shiftCode = "") {
    const code = shiftCode || seedShiftCode();
    return {
      id: null,
      machineId: machineId || "",
      machineLabel: machineLabel || machineId || "",
      shiftCode: code,
      shiftCodes: [code],
      idByShift: {},
      shiftLabel: shiftOptionLabel(code),
      operatorId: null,
      operatorLabel: "",
      partNo: "",
      partName: "",
      plannedQty: null,
      producedQty: null,
      producedPct: null,
      rmIssued: null,
      rmAvailable: null,
      rmCode: null,
      rmCoverageNos: null,
      rmAllocated: null,
      toolNo: null,
      tools: [],
      strokesConsumed: null,
      pmDue: null,
      remarks: "",
    };
  }

  function buildEditorRows(savedRows, seedCode) {
    const rows = mergeShiftSiblingRows(Array.isArray(savedRows) ? savedRows : []);
    const code = seedCode || seedShiftCode();
    // Coverage ignores the shift filter — any existing line for a machine counts.
    const covered = new Set(
      rows.map((r) => String(r.machineId || "").trim()).filter(Boolean)
    );
    const combined = [...rows];
    machines.forEach((m) => {
      const mid = String(m.id || "").trim();
      if (!mid || covered.has(mid)) return;
      combined.push(blankEditorRow(mid, m.label || mid, code));
    });
    const labelById = new Map(machines.map((m) => [String(m.id || ""), String(m.label || m.id || "")]));
    combined.sort((a, b) => {
      const al = String(a.machineLabel || labelById.get(String(a.machineId || "")) || a.machineId || "")
        .trim()
        .toLowerCase();
      const bl = String(b.machineLabel || labelById.get(String(b.machineId || "")) || b.machineId || "")
        .trim()
        .toLowerCase();
      if (al !== bl) return al.localeCompare(bl);
      return compareCreatedSort(a, b);
    });
    return combined;
  }

  async function refreshDerived(index, opts = {}) {
    const row = pendingRows[index];
    if (!row) return;
    const dateInput = document.getElementById("dpr-date");
    const dateVal = dateInput ? dateInput.value : "";
    if (!String(row.partNo || "").trim()) {
      row.toolNo = null;
      row.tools = [];
      row.rmIssued = null;
      row.rmAvailable = null;
      row.rmCode = null;
      row.rmCoverageNos = null;
      row.rmAllocated = null;
      row.strokesConsumed = null;
      row.pmDue = null;
      return;
    }
    const prevTool = opts.selectedToolNo || row.toolNo;
    try {
      const pq = row.plannedQty === null || row.plannedQty === undefined ? 0 : row.plannedQty;
      const res = await Api.derived(row.partNo, pq, dateVal, prevTool || undefined);
      row.tools = Array.isArray(res.tools)
        ? res.tools.map((t) => String(t || "").trim()).filter(Boolean)
        : [];
      if (
        prevTool &&
        row.tools.some((t) => String(t).trim().toLowerCase() === String(prevTool).trim().toLowerCase())
      ) {
        row.toolNo = row.tools.find(
          (t) => String(t).trim().toLowerCase() === String(prevTool).trim().toLowerCase()
        );
      } else {
        row.toolNo = res.toolNo ?? null;
      }
      row.rmIssued = res.rmIssued ?? null;
      row.rmAvailable = res.rmAvailable ?? null;
      row.rmCode = res.rmCode ?? null;
      row.rmCoverageNos = res.rmCoverageNos ?? null;
      row.rmAllocated = res.rmAllocated ?? null;
      row.strokesConsumed = res.strokesConsumed ?? null;
      row.pmDue = res.pmDue ?? null;
      setStatus("");
    } catch (e) {
      console.error(e);
      row.toolNo = null;
      row.tools = [];
      row.rmIssued = null;
      row.rmAvailable = null;
      row.rmCode = null;
      row.rmCoverageNos = null;
      row.rmAllocated = null;
      row.strokesConsumed = null;
      row.pmDue = null;
      setStatus(e.message || "Could not load tool / RM data", true);
    }
  }

  function scheduleRefreshDerived(index) {
    if (deriveTimer) clearTimeout(deriveTimer);
    deriveIdx = index;
    deriveTimer = setTimeout(async () => {
      deriveTimer = null;
      const idx = deriveIdx;
      await refreshDerived(idx);
      const tbody = document.getElementById("dpr-tbody");
      if (!tbody) return;
      const tr = tbody.children[idx];
      if (!tr) return;
      const row = pendingRows[idx];
      if (!row) return;
      const setCell = (colName, value) => {
        const td = tr.querySelector(`[data-col-name="${colName}"]`);
        if (td) td.textContent = formatCellNumber(value);
      };
      setCell("rm_issued", row.rmIssued);
      setCell("rm_available", row.rmAvailable);
      setCell("rm_code", row.rmCode);
      setCell("rm_coverage_nos", row.rmCoverageNos);
      setCell("rm_allocated", row.rmAllocated);
      const toolTd = tr.querySelector('[data-col-name="tool_no"]');
      if (toolTd) {
        const tools = Array.isArray(row.tools)
          ? row.tools.map((t) => String(t || "").trim()).filter(Boolean)
          : [];
        const sel = toolTd.querySelector("select");
        if (sel && tools.length > 1) {
          populateToolSelect(sel, tools, row.toolNo);
        } else if (!sel) {
          toolTd.textContent = formatCellNumber(row.toolNo);
        }
      }
      setCell("strokes_consumed", row.strokesConsumed);
      setCell("pm_due", row.pmDue);
    }, 200);
  }

  function hubPhone() {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  const DPR_PHONE_SORTS = [
    { key: "machine", label: "Machine" },
    { key: "part", label: "Part" },
    { key: "planned", label: "Planned" },
    { key: "produced", label: "Produced" },
  ];
  let dprPhoneSort = { key: "machine", dir: 1 };

  function producedPctNumber(planned, produced) {
    const p = Number(planned);
    if (!Number.isFinite(p) || p <= 0) return null;
    if (produced === null || produced === undefined || produced === "") return null;
    const q = Number(produced);
    if (!Number.isFinite(q)) return null;
    return (100 * q) / p;
  }

  function dprPctTone(pct) {
    if (pct == null) return "neutral";
    if (pct >= 70) return "good";
    if (pct >= 40) return "warn";
    return "bad";
  }

  function phoneSortValue(row, key) {
    if (key === "part") return String(row.partNo || "");
    if (key === "planned") return Number(row.plannedQty) || 0;
    if (key === "produced") return Number(row.producedQty) || 0;
    return String(row.machineLabel || row.machineId || "");
  }

  function paintDprPhoneSort() {
    const btn = document.getElementById("dprSortBtn");
    const menu = document.getElementById("dprSortMenu");
    if (!btn || !menu) return;
    menu.innerHTML = DPR_PHONE_SORTS.map((f) => {
      const on = f.key === dprPhoneSort.key;
      const arrow = on ? (dprPhoneSort.dir < 0 ? " ↓" : " ↑") : "";
      return `<button type="button" class="${on ? "is-on" : ""}" data-sort-key="${f.key}">${f.label}${arrow}</button>`;
    }).join("");
    const active = DPR_PHONE_SORTS.find((f) => f.key === dprPhoneSort.key);
    btn.setAttribute("aria-label", active ? `Sort by ${active.label}` : "Sort");
  }

  function detailPair(label, value) {
    const wrap = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value == null || value === "" ? "—" : String(value);
    wrap.appendChild(dt);
    wrap.appendChild(dd);
    return { wrap, dd };
  }

  const DPR_ICO = {
    plus: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    minus: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>',
  };

  let phoneLineEditIdx = null;
  let phoneDeletePending = null;
  let phoneLineTools = [];
  let phoneLinePartFetchGen = 0;

  function openSheet(el) {
    if (!el) return;
    el.hidden = false;
    el.classList.remove("dpr-hidden");
    document.body.classList.add("m-sheet-open");
  }

  function closeSheet(el) {
    if (!el) return;
    el.hidden = true;
    el.classList.add("dpr-hidden");
    if (!document.querySelector(".m-sheet:not([hidden]):not(.dpr-hidden)")) {
      document.body.classList.remove("m-sheet-open");
    }
  }

  function closeDprLineSheet() {
    phoneLineEditIdx = null;
    phoneLineTools = [];
    phoneLinePartFetchGen += 1;
    closeSheet(document.getElementById("dprLineSheet"));
  }

  function closeDprDeleteSheet() {
    phoneDeletePending = null;
    closeSheet(document.getElementById("dprDeleteSheet"));
  }

  function fillSelectOptions(sel, items, blankLabel, valueKey, labelKey, current) {
    if (!sel) return;
    sel.innerHTML = "";
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = blankLabel;
    sel.appendChild(blank);
    items.forEach((item) => {
      const o = document.createElement("option");
      o.value = String(item[valueKey] ?? "");
      o.textContent = item[labelKey] || String(item[valueKey] ?? "");
      sel.appendChild(o);
    });
    sel.value = current == null || current === "" ? "" : String(current);
  }

  function setLineSheetHint(el, text, isError) {
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      el.classList.remove("is-error");
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.classList.toggle("is-error", !!isError);
  }

  function paintDprLineToolSelect(tools, selectedTool) {
    const toolSel = document.getElementById("dprLineTool");
    if (!toolSel) return;
    const list = Array.isArray(tools)
      ? tools.map((t) => String(t || "").trim()).filter(Boolean)
      : [];
    phoneLineTools = list;
    toolSel.innerHTML = "";
    if (!list.length) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "No tools";
      toolSel.appendChild(o);
      toolSel.value = "";
      toolSel.disabled = true;
      return;
    }
    if (list.length > 1) {
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = "Select tool";
      toolSel.appendChild(blank);
    }
    list.forEach((t) => {
      const o = document.createElement("option");
      o.value = t;
      o.textContent = t;
      toolSel.appendChild(o);
    });
    const want = String(selectedTool || "").trim();
    if (want && list.some((t) => t === want)) toolSel.value = want;
    else if (list.length === 1) toolSel.value = list[0];
    else toolSel.value = want && list.includes(want) ? want : "";
    toolSel.disabled = list.length <= 1;
  }

  async function pickFirstAvailableTool(tools) {
    const list = Array.isArray(tools)
      ? tools.map((t) => String(t || "").trim()).filter(Boolean)
      : [];
    for (const toolNo of list) {
      if (!(await toolHasActiveBreakdown(toolNo))) return toolNo;
    }
    return "";
  }

  async function onDprLinePartChange() {
    const idx = phoneLineEditIdx;
    const partInput = document.getElementById("dprLinePart");
    const nameEl = document.getElementById("dprLinePartName");
    const hint = document.getElementById("dprLineToolHint");
    if (idx == null || !partInput) return;
    const partNo = String(partInput.value || "").trim();
    const gen = ++phoneLinePartFetchGen;
    if (!partNo) {
      paintDprLineToolSelect([], null);
      setLineSheetHint(nameEl, "");
      setLineSheetHint(hint, "Choose a part to load tools.");
      return;
    }
    const partName = partNameFor(partNo);
    setLineSheetHint(nameEl, partName || "");
    if (isNpdPart(partNo)) {
      paintDprLineToolSelect([], null);
      setLineSheetHint(hint, npdToolHint());
      return;
    }
    setLineSheetHint(hint, "Loading tools…");
    paintDprLineToolSelect([], null);
    try {
      const dateVal = document.getElementById("dpr-date")?.value || "";
      const pq = pendingRows[idx]?.plannedQty;
      const planned = pq === null || pq === undefined ? 0 : pq;
      const res = await Api.derived(partNo, planned, dateVal);
      if (gen !== phoneLinePartFetchGen || phoneLineEditIdx !== idx) return;
      const tools = Array.isArray(res.tools)
        ? res.tools.map((t) => String(t || "").trim()).filter(Boolean)
        : [];
      const available = await pickFirstAvailableTool(tools);
      if (gen !== phoneLinePartFetchGen || phoneLineEditIdx !== idx) return;
      if (!tools.length) {
        paintDprLineToolSelect([], null);
        setLineSheetHint(hint, "No active tools for this part.", true);
        return;
      }
      if (!available) {
        paintDprLineToolSelect(tools, null);
        setLineSheetHint(
          hint,
          "All tools for this part are in an open tooldown. Pick another part.",
          true
        );
        return;
      }
      paintDprLineToolSelect(tools, available);
      setLineSheetHint(
        hint,
        tools.length > 1 ? `${tools.length} tools — pick one, then save.` : "Tool loaded."
      );
    } catch (e) {
      if (gen !== phoneLinePartFetchGen) return;
      console.error(e);
      paintDprLineToolSelect([], null);
      setLineSheetHint(hint, e.message || "Could not load tools.", true);
    }
  }

  function openDprLineSheet(idx) {
    const sheet = document.getElementById("dprLineSheet");
    const row = pendingRows[idx];
    if (!sheet || !row) return;
    phoneLineEditIdx = idx;
    phoneLinePartFetchGen += 1;
    const title = document.getElementById("dprLineSheetTitle");
    if (title) title.textContent = row.machineLabel || row.machineId || (row.id ? "Edit line" : "New line");
    const shiftSel = document.getElementById("dprLineShift");
    if (shiftSel) {
      const host = shiftSel.parentElement;
      let multi = host?.querySelector(".ti-dpr-shift-multi--sheet");
      if (!multi && host) {
        multi = document.createElement("div");
        multi.className = "ti-dpr-shift-multi ti-dpr-shift-multi--sheet";
        host.insertBefore(multi, shiftSel);
      }
      shiftSel.hidden = true;
      if (multi) {
        multi.innerHTML = "";
        normalizeRowShifts(row);
        SHIFT_OPTIONS.forEach((s) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "ti-dpr-shift-chip" + (row.shiftCodes.includes(s.code) ? " is-on" : "");
          btn.textContent = shiftShortLabel(s.code);
          btn.title = shiftOptionLabel(s.code);
          btn.addEventListener("click", () => {
            if (!toggleRowShiftCode(row, s.code)) return;
            openDprLineSheet(idx);
          });
          multi.appendChild(btn);
        });
      }
    }
    fillSelectOptions(
      document.getElementById("dprLineMachine"),
      machines,
      machines.length ? "Select machine" : "No machines found",
      "id",
      "label",
      row.machineId
    );
    fillSelectOptions(
      document.getElementById("dprLineOperator"),
      operators.map((o) => ({ id: o.id, label: o.label || String(o.id) })),
      operators.length ? "Select operator" : "No operators found",
      "id",
      "label",
      row.operatorId
    );
    const partInput = document.getElementById("dprLinePart");
    if (partInput) partInput.value = row.partNo || "";
    const partName = row.partName || partNameFor(row.partNo);
    setLineSheetHint(document.getElementById("dprLinePartName"), partName || "");
    const remarks = document.getElementById("dprLineRemarks");
    if (remarks) remarks.value = row.remarks || "";
    const plannedInput = document.getElementById("dprLinePlanned");
    if (plannedInput) {
      plannedInput.value =
        row.plannedQty === null || row.plannedQty === undefined ? "" : String(row.plannedQty);
    }
    const producedInput = document.getElementById("dprLineProduced");
    if (producedInput) {
      producedInput.value =
        row.producedQty === null || row.producedQty === undefined ? "" : String(row.producedQty);
    }
    const syncLinePct = () => {
      const pctEl = document.getElementById("dprLineProducedPct");
      if (!pctEl) return;
      const p = plannedInput?.value === "" ? null : Number(plannedInput?.value);
      const q = producedInput?.value === "" ? null : Number(producedInput?.value);
      pctEl.textContent = `Produced % ${formatProducedPercent(p, q)}`;
    };
    if (plannedInput && !plannedInput.dataset.pctWired) {
      plannedInput.dataset.pctWired = "1";
      plannedInput.addEventListener("input", syncLinePct);
    }
    if (producedInput && !producedInput.dataset.pctWired) {
      producedInput.dataset.pctWired = "1";
      producedInput.addEventListener("input", syncLinePct);
    }
    syncLinePct();
    const tools = Array.isArray(row.tools)
      ? row.tools.map((t) => String(t || "").trim()).filter(Boolean)
      : [];
    paintDprLineToolSelect(tools, row.toolNo);
    const hint = document.getElementById("dprLineToolHint");
    if (!row.partNo) setLineSheetHint(hint, "Choose a part to load tools.");
    else if (isNpdPart(row.partNo)) setLineSheetHint(hint, npdToolHint());
    else if (!tools.length) setLineSheetHint(hint, "Loading tools…");
    else if (tools.length > 1) setLineSheetHint(hint, `${tools.length} tools — pick one.`);
    else setLineSheetHint(hint, "Tool loaded.");
    openSheet(sheet);
    if (row.partNo && !tools.length && !isNpdPart(row.partNo)) {
      onDprLinePartChange().catch((e) => console.error(e));
    }
  }

  async function saveDprLineSheet() {
    const idx = phoneLineEditIdx;
    if (idx == null || !pendingRows[idx]) {
      closeDprLineSheet();
      return;
    }
    const dateVal = document.getElementById("dpr-date")?.value || "";
    const shiftSel = document.getElementById("dprLineShift");
    const machineSel = document.getElementById("dprLineMachine");
    const opSel = document.getElementById("dprLineOperator");
    const partInput = document.getElementById("dprLinePart");
    const toolSel = document.getElementById("dprLineTool");
    const remarks = document.getElementById("dprLineRemarks");
    const plannedInput = document.getElementById("dprLinePlanned");
    const producedInput = document.getElementById("dprLineProduced");
    const prevPart = String(pendingRows[idx].partNo || "").trim();
    const nextPart = String(partInput?.value || "").trim();
    const toolNo = String(toolSel?.value || "").trim();

    normalizeRowShifts(pendingRows[idx]);
    if (machineSel) {
      pendingRows[idx].machineId = machineSel.value;
      const hit = machines.find((m) => String(m.id) === String(machineSel.value));
      pendingRows[idx].machineLabel = hit ? hit.label || hit.id : "";
    }
    if (opSel) {
      const raw = opSel.value.trim();
      pendingRows[idx].operatorId = raw === "" ? null : Number(raw);
      pendingRows[idx].operatorLabel = raw === "" ? "" : labelByOperatorId(raw);
    }
    if (remarks) pendingRows[idx].remarks = remarks.value;
    const readQty = (input) => {
      if (!input) return null;
      const raw = String(input.value || "").trim();
      if (raw === "") return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };
    pendingRows[idx].plannedQty = readQty(plannedInput);
    pendingRows[idx].producedQty = readQty(producedInput);

    if (nextPart !== prevPart) {
      if (!nextPart) {
        closeDprLineSheet();
        await applyPhonePart(idx, "", dateVal);
        return;
      }
      pendingRows[idx].partNo = nextPart;
      pendingRows[idx].partName = partNameFor(nextPart);
      if (isNpdPart(nextPart)) {
        await refreshDerived(idx);
        if (await commitPhoneLine(idx, dateVal)) closeDprLineSheet();
        return;
      }
      await refreshDerived(idx, { selectedToolNo: toolNo || undefined });
      const tools = Array.isArray(pendingRows[idx].tools) ? pendingRows[idx].tools : [];
      const available = await pickAvailableTool(pendingRows[idx]);
      if (!available) {
        const blockedTool = String(pendingRows[idx].toolNo || "").trim();
        pendingRows[idx].partNo = prevPart;
        pendingRows[idx].partName = partNameFor(prevPart);
        await refreshDerived(idx);
        openDprWarningModal(
          blockedTool || tools.length
            ? `All active tools for this part are in an open tooldown. Please choose a different part number.`
            : "No active tools found for this part."
        );
        return;
      }
      const chosen =
        toolNo && tools.some((t) => String(t).trim() === toolNo) && !(await toolHasActiveBreakdown(toolNo))
          ? toolNo
          : available;
      if (chosen !== String(pendingRows[idx].toolNo || "").trim()) {
        pendingRows[idx].toolNo = chosen;
        await refreshDerived(idx, { selectedToolNo: chosen });
      }
      if (await commitPhoneLine(idx, dateVal)) closeDprLineSheet();
      return;
    }

    if (toolNo && toolNo !== String(pendingRows[idx].toolNo || "").trim()) {
      if (await toolHasActiveBreakdown(toolNo)) {
        openDprWarningModal(
          `Tool ${toolNo} is in an active tooldown and has not been closed yet. Please choose a different tool.`
        );
        return;
      }
      pendingRows[idx].toolNo = toolNo;
      await refreshDerived(idx, { selectedToolNo: toolNo });
    }

    if (await commitPhoneLine(idx, dateVal)) closeDprLineSheet();
  }

  async function commitPhoneLine(idx, dateVal) {
    const row = pendingRows[idx];
    const machineId = String(row?.machineId || "").trim();
    const partNo = String(row?.partNo || "").trim();
    if (!machineId || !partNo) {
      setLineSheetHint(
        document.getElementById("dprLineToolHint"),
        "Choose a machine and a part number.",
        true
      );
      return false;
    }
    return saveRow(idx, dateVal, { silent: false });
  }

  function openDprDeleteSheet(index, id, label) {
    phoneDeletePending = { index, id };
    const msg = document.getElementById("dprDeleteSheetMsg");
    if (msg) {
      msg.textContent = label
        ? `Remove ${label} from today’s list? This can’t be undone.`
        : "This removes the production line for today.";
    }
    openSheet(document.getElementById("dprDeleteSheet"));
  }

  async function confirmDprDeleteSheet() {
    const pending = phoneDeletePending;
    closeDprDeleteSheet();
    if (!pending) return;
    await deleteRow(pending.index, pending.id, { skipConfirm: true });
  }

  function makePhoneAct(cls, iconName, label, onClick) {
    const tpl = document.createElement("template");
    tpl.innerHTML = PhoneUI.actions([{ icon: iconName, label, cls }]);
    const btn = tpl.content.firstElementChild;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function makeStepper(input, onBump) {
    const wrap = document.createElement("div");
    wrap.className = "m-stepper";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "m-stepper__btn";
    minus.setAttribute("aria-label", "Decrease");
    minus.innerHTML = DPR_ICO.minus;
    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "m-stepper__btn";
    plus.setAttribute("aria-label", "Increase");
    plus.innerHTML = DPR_ICO.plus;
    minus.addEventListener("click", () => onBump(-1));
    plus.addEventListener("click", () => onBump(1));
    wrap.appendChild(minus);
    wrap.appendChild(input);
    wrap.appendChild(plus);
    return wrap;
  }

  async function applyPhonePart(idx, partNo, dateVal) {
    if (!partNo) {
      pendingRows[idx].partNo = "";
      pendingRows[idx].partName = "";
      pendingRows[idx].toolNo = null;
      pendingRows[idx].tools = [];
      pendingRows[idx].rmIssued = null;
      pendingRows[idx].rmAvailable = null;
      pendingRows[idx].rmCode = null;
      pendingRows[idx].rmCoverageNos = null;
      pendingRows[idx].rmAllocated = null;
      pendingRows[idx].strokesConsumed = null;
      pendingRows[idx].pmDue = null;
      await autoSaveReadyRow(idx, dateVal);
      render();
      return;
    }
    pendingRows[idx].partNo = partNo;
    pendingRows[idx].partName = partNameFor(partNo);
    await refreshDerived(idx);
    if (isNpdPart(partNo)) {
      await autoSaveReadyRow(idx, dateVal);
      render();
      return;
    }
    const availableTool = await pickAvailableTool(pendingRows[idx]);
    if (!availableTool) {
      const blockedTool = String(pendingRows[idx].toolNo || "").trim();
      pendingRows[idx].partNo = "";
      pendingRows[idx].partName = "";
      pendingRows[idx].toolNo = null;
      pendingRows[idx].tools = [];
      pendingRows[idx].rmIssued = null;
      pendingRows[idx].rmAvailable = null;
      pendingRows[idx].rmCode = null;
      pendingRows[idx].rmCoverageNos = null;
      pendingRows[idx].rmAllocated = null;
      pendingRows[idx].strokesConsumed = null;
      pendingRows[idx].pmDue = null;
      openDprWarningModal(
        blockedTool
          ? `All active tools for this part are in an open tooldown (including ${blockedTool}). Please choose a different part number.`
          : "No active tools found for this part."
      );
      render();
      return;
    }
    if (availableTool !== String(pendingRows[idx].toolNo || "").trim()) {
      pendingRows[idx].toolNo = availableTool;
      await refreshDerived(idx, { selectedToolNo: availableTool });
    }
    await autoSaveReadyRow(idx, dateVal);
    render();
  }

  function buildDprPhoneCard(row, idx, editable, dateVal) {
    const article = document.createElement("article");
    article.className = "m-tool-row m-dpr-card";
    const pct = producedPctNumber(row.plannedQty, row.producedQty);
    const tone = dprPctTone(pct);
    const machineText = row.machineLabel || row.machineId || "New line";
    const partBits = [row.partNo, row.partName || partNameFor(row.partNo)].filter(Boolean);
    const operatorText = row.operatorLabel || labelByOperatorId(row.operatorId) || "";
    const toolText = row.toolNo ? `Tool ${row.toolNo}` : "";
    const subText = [partBits.join(" · "), operatorText].filter(Boolean).join(" · ");
    const qinfo = qrByMachine.get(String(row.machineId || ""));

    const top = document.createElement("div");
    top.className = "m-tool-row__top";
    const id = document.createElement("div");
    id.className = "m-tool-row__id";
    const machineName = document.createElement("span");
    machineName.textContent = machineText;
    const shiftPill = document.createElement("span");
    shiftPill.className = "m-dpr-shift-pill";
    shiftPill.textContent = rowShiftCodes(row).map(shiftShortLabel).join("+");
    shiftPill.title = rowShiftCodes(row).map(shiftOptionLabel).join(", ");
    id.appendChild(machineName);
    id.appendChild(shiftPill);
    const chip = document.createElement("span");
    chip.className = `m-status m-status--${tone}`;
    chip.textContent = formatProducedPercent(row.plannedQty, row.producedQty);
    chip.hidden = pct == null;
    top.appendChild(id);
    top.appendChild(chip);

    const sub = document.createElement("div");
    sub.className = "m-tool-row__sub";
    if (subText) sub.textContent = subText;
    else sub.hidden = true;

    const meta = document.createElement("div");
    meta.className = "m-dpr-meta";
    if (toolText) {
      const toolChip = document.createElement("span");
      toolChip.className = "m-dpr-meta__chip";
      toolChip.textContent = toolText;
      meta.appendChild(toolChip);
    } else {
      meta.hidden = true;
    }

    const meter = document.createElement("div");
    meter.className = "m-dpr-meter";
    meter.setAttribute("role", "progressbar");
    meter.setAttribute("aria-valuemin", "0");
    meter.setAttribute("aria-valuemax", "100");
    const fill = document.createElement("div");
    fill.className = `m-dpr-meter__fill m-dpr-meter__fill--${tone}`;
    const clampPct = pct == null ? 0 : Math.max(0, Math.min(100, pct));
    fill.style.width = `${clampPct}%`;
    meter.setAttribute("aria-valuenow", pct == null ? "0" : String(Math.round(clampPct)));
    meter.appendChild(fill);

    const metrics = document.createElement("div");
    metrics.className = "m-metrics m-dpr-qtys";
    const plannedWrap = document.createElement("div");
    const producedWrap = document.createElement("div");
    plannedWrap.innerHTML = "<span>Planned</span>";
    producedWrap.innerHTML = "<span>Produced</span>";
    let plannedInput = null;
    let producedInput = null;

    function bumpQty(field, delta) {
      const cur = pendingRows[idx][field];
      const n = Number(cur);
      const base = Number.isFinite(n) ? n : 0;
      const next = Math.max(0, base + delta);
      pendingRows[idx][field] = next;
      if (field === "plannedQty" && plannedInput) plannedInput.value = String(next);
      if (field === "producedQty" && producedInput) producedInput.value = String(next);
      refreshMeter();
      updateKpiStrip();
      if (field === "plannedQty") scheduleRefreshDerived(idx);
      if (field === "producedQty") syncBreakdownButton(article, pendingRows[idx]);
      scheduleRowAutoSave(pendingRows[idx], dateVal, 180);
    }

    if (editable) {
      plannedInput = document.createElement("input");
      plannedInput.type = "number";
      plannedInput.inputMode = "decimal";
      plannedInput.step = "any";
      plannedInput.min = "0";
      plannedInput.className = "ti-input m-dpr-qty";
      plannedInput.setAttribute("aria-label", "Planned quantity");
      plannedInput.placeholder = "0";
      plannedInput.value = row.plannedQty == null ? "" : String(row.plannedQty);
      producedInput = document.createElement("input");
      producedInput.type = "number";
      producedInput.inputMode = "decimal";
      producedInput.step = "any";
      producedInput.min = "0";
      producedInput.className = "ti-input m-dpr-qty";
      producedInput.setAttribute("aria-label", "Produced quantity");
      producedInput.placeholder = "0";
      producedInput.value = row.producedQty == null ? "" : String(row.producedQty);
      plannedWrap.appendChild(makeStepper(plannedInput, (d) => bumpQty("plannedQty", d)));
      producedWrap.appendChild(makeStepper(producedInput, (d) => bumpQty("producedQty", d)));
    } else {
      const pb = document.createElement("b");
      pb.textContent = formatCellNumber(row.plannedQty);
      const qb = document.createElement("b");
      qb.className = "is-accent";
      qb.textContent = formatCellNumber(row.producedQty);
      plannedWrap.appendChild(pb);
      producedWrap.appendChild(qb);
    }
    metrics.appendChild(producedWrap);
    metrics.appendChild(plannedWrap);

    const actions = document.createElement("div");
    actions.className = "m-tool-row__actions";
    if (editable) {
      actions.appendChild(makePhoneAct("", "pencil", "Edit", () => openDprLineSheet(idx)));
    }
    if (qinfo) {
      actions.appendChild(makePhoneAct("", "qr", "QR", () => openQrModal(qinfo)));
    }
    if (editable && breakdownAccess) {
      actions.appendChild(
        makePhoneAct("dpr-breakdown-btn", "wrench", "Tool down", () => openBreakdownModal(pendingRows[idx]))
      );
    }

    const foot = document.createElement("div");
    foot.className = "m-tool-row__foot";
    const tpl = document.createElement("template");
    tpl.innerHTML = PhoneUI.detailsBtnHtml(false);
    const moreBtn = tpl.content.firstElementChild;
    foot.appendChild(moreBtn);
    if (actions.childNodes.length) foot.appendChild(actions);

    const moreWrap = document.createElement("div");
    moreWrap.className = "m-tool-more-wrap";
    const more = document.createElement("dl");
    more.className = "m-tool-more";

    const derived = [
      ["RM issued", formatCellNumber(row.rmIssued)],
      ["RM available", formatCellNumber(row.rmAvailable)],
      ["RM code", formatCellNumber(row.rmCode)],
      ["RM coverage", formatCellNumber(row.rmCoverageNos)],
      ["RM allocated", formatCellNumber(row.rmAllocated)],
      ["Tool", formatCellNumber(row.toolNo)],
      ["Strokes", formatCellNumber(row.strokesConsumed)],
      ["PM due", formatCellNumber(row.pmDue)],
      ["Remarks", row.remarks || "—"],
    ];
    derived.forEach(([label, value]) => {
      const pair = detailPair(label, value);
      if (label === "Tool") pair.dd.dataset.colName = "tool_no";
      if (label === "Strokes") pair.dd.dataset.colName = "strokes_consumed";
      if (label === "PM due") pair.dd.dataset.colName = "pm_due";
      more.appendChild(pair.wrap);
    });
    if (editable) {
      const body = document.createElement("div");
      body.className = "m-more-body";
      body.appendChild(more);
      const danger = document.createElement("template");
      danger.innerHTML = PhoneUI.dangerHtml("Delete line");
      const dangerRow = danger.content.firstElementChild;
      dangerRow.querySelector("button").addEventListener("click", () =>
        openDprDeleteSheet(idx, row.id, machineText)
      );
      body.appendChild(dangerRow);
      moreWrap.appendChild(body);
    } else {
      moreWrap.appendChild(more);
    }

    function refreshMeter() {
      const next = producedPctNumber(pendingRows[idx].plannedQty, pendingRows[idx].producedQty);
      const nextTone = dprPctTone(next);
      chip.className = `m-status m-status--${nextTone}`;
      chip.textContent = formatProducedPercent(pendingRows[idx].plannedQty, pendingRows[idx].producedQty);
      chip.hidden = next == null;
      const w = next == null ? 0 : Math.max(0, Math.min(100, next));
      fill.className = `m-dpr-meter__fill m-dpr-meter__fill--${nextTone}`;
      fill.style.width = `${w}%`;
      meter.setAttribute("aria-valuenow", next == null ? "0" : String(Math.round(w)));
    }

    if (plannedInput) {
      plannedInput.addEventListener("input", () => {
        pendingRows[idx].plannedQty = plannedInput.value === "" ? null : Number(plannedInput.value);
        refreshMeter();
        updateKpiStrip();
        scheduleRefreshDerived(idx);
      });
      plannedInput.addEventListener("change", async () => {
        pendingRows[idx].plannedQty = plannedInput.value === "" ? null : Number(plannedInput.value);
        await autoSaveReadyRow(idx, dateVal);
      });
    }
    if (producedInput) {
      producedInput.addEventListener("input", () => {
        pendingRows[idx].producedQty = producedInput.value === "" ? null : Number(producedInput.value);
        refreshMeter();
        syncBreakdownButton(article, pendingRows[idx]);
        updateKpiStrip();
      });
      producedInput.addEventListener("change", () => scheduleRowAutoSave(pendingRows[idx], dateVal, 120));
    }
    moreBtn.addEventListener("click", () => {
      const open = !article.classList.contains("is-open");
      article.classList.toggle("is-open", open);
      moreBtn.setAttribute("aria-expanded", open ? "true" : "false");
    });

    article.appendChild(top);
    article.appendChild(sub);
    article.appendChild(meta);
    article.appendChild(meter);
    article.appendChild(metrics);
    article.appendChild(foot);
    article.appendChild(moreWrap);
    if (editable && breakdownAccess) syncBreakdownButton(article, row);
    return article;
  }

  function renderDprPhone() {
    const list = document.getElementById("dprPhoneList");
    if (!list) return;
    list.hidden = false;
    const dateVal = document.getElementById("dpr-date")?.value || "";
    const editable = applyEditabilityForDate(dateVal);
    applyPendingSort();
    const indexed = pendingRows
      .map((row, idx) => ({ row, idx }))
      .filter(({ row }) => rowInShiftFilter(row));
    const dir = dprPhoneSort.dir < 0 ? -1 : 1;
    indexed.sort((a, b) => {
      const va = phoneSortValue(a.row, dprPhoneSort.key);
      const vb = phoneSortValue(b.row, dprPhoneSort.key);
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
      return String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
    paintDprPhoneSort();
    const scroll = list.scrollTop;
    list.innerHTML = "";
    if (!indexed.length) {
      list.innerHTML = '<div class="m-list-empty">No lines for this shift. Add a line or pick another shift.</div>';
      updateKpiStrip();
      return;
    }
    indexed.forEach(({ row, idx }) => list.appendChild(buildDprPhoneCard(row, idx, editable, dateVal)));
    list.scrollTop = scroll;
    if (window.PhoneUI) PhoneUI.stagger(list);
    updateKpiStrip();
  }

  function render() {
    if (hubPhone()) {
      renderDprPhone();
      return;
    }
    const phoneList = document.getElementById("dprPhoneList");
    if (phoneList) {
      phoneList.hidden = true;
      phoneList.innerHTML = "";
    }
    const tbody = document.getElementById("dpr-tbody");
    if (!tbody) return;

    const dateInput = document.getElementById("dpr-date");
    const dateVal = dateInput ? dateInput.value : "";
    const editable = applyEditabilityForDate(dateVal);
    applyPendingSort();
    const allRows = [...pendingRows];
    const colActions = editable ? 1 : 0;
    const numCols = 18 + colActions;

    tbody.innerHTML = "";

    const visibleRows = allRows
      .map((row, idx) => ({ row, idx }))
      .filter(({ row }) => rowInShiftFilter(row));

    visibleRows.forEach(({ row, idx }) => {
      const tr = document.createElement("tr");
      if (row.id) tr.dataset.rowId = String(row.id);

      const machineCell = document.createElement("td");
      machineCell.dataset.colName = "machine";
      if (editable) {
        const sel = document.createElement("select");
        sel.className = "ti-dpr-select dpr-select";
        sel.dataset.field = "machineId";
        const opt0 = document.createElement("option");
        opt0.value = "";
        opt0.textContent = machines.length ? "Select machine" : "No machines found";
        sel.appendChild(opt0);
        machines.forEach((m) => {
          const o = document.createElement("option");
          o.value = m.id;
          o.textContent = m.label || m.id;
          sel.appendChild(o);
        });
        sel.value = row.machineId || "";
        sel.addEventListener("change", async () => {
          pendingRows[idx].machineId = sel.value;
          await autoSaveReadyRow(idx, dateVal);
        });
        machineCell.appendChild(sel);
      } else {
        machineCell.textContent = row.machineLabel || row.machineId || "—";
      }

      const shiftCell = document.createElement("td");
      shiftCell.dataset.colName = "shift";
      shiftCell.appendChild(buildShiftMultiControl(row, idx, dateVal, editable));

      const operatorCell = document.createElement("td");
      operatorCell.dataset.colName = "operator";
      if (editable) {
        const sel = document.createElement("select");
        sel.className = "ti-dpr-select dpr-select";
        sel.dataset.field = "operatorId";
        const opt0 = document.createElement("option");
        opt0.value = "";
        opt0.textContent = operators.length ? "Select operator" : "No operators found";
        sel.appendChild(opt0);
        operators.forEach((o) => {
          const opt = document.createElement("option");
          opt.value = String(o.id);
          opt.textContent = o.label || String(o.id);
          sel.appendChild(opt);
        });
        sel.value =
          row.operatorId === null || row.operatorId === undefined ? "" : String(row.operatorId);
        sel.addEventListener("change", async () => {
          const raw = sel.value.trim();
          pendingRows[idx].operatorId = raw === "" ? null : Number(raw);
          pendingRows[idx].operatorLabel = raw === "" ? "" : labelByOperatorId(raw);
          await autoSaveReadyRow(idx, dateVal);
        });
        operatorCell.appendChild(sel);
      } else {
        operatorCell.textContent =
          row.operatorLabel || labelByOperatorId(row.operatorId) || "—";
      }

      const qrCell = document.createElement("td");
      qrCell.dataset.colName = "qr";
      const mid = String(row.machineId || "");
      const qinfo = qrByMachine.get(mid);
      if (qinfo) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ti-btn ti-btn-outline ti-btn-xs dpr-qr-cell-btn";
        btn.textContent = "Show";
        btn.title = "Show machine QR code";
        btn.addEventListener("click", () => openQrModal(qinfo));
        qrCell.appendChild(btn);
      } else {
        qrCell.textContent = "—";
      }

      const partNoCell = document.createElement("td");
      partNoCell.dataset.colName = "part_no";
      if (editable) {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "ti-dpr-input-text dpr-input-text";
        inp.dataset.field = "partNo";
        inp.setAttribute("list", DPR_PARTS_DATALIST_ID);
        inp.placeholder = "Type part no";
        inp.value = row.partNo || "";
        inp.addEventListener("change", async () => {
          const partNo = String(inp.value || "").trim();
          if (!partNo) {
            pendingRows[idx].partNo = "";
            pendingRows[idx].partName = "";
            pendingRows[idx].toolNo = null;
            pendingRows[idx].tools = [];
            pendingRows[idx].rmIssued = null;
            pendingRows[idx].rmAvailable = null;
            pendingRows[idx].rmCode = null;
            pendingRows[idx].rmCoverageNos = null;
            pendingRows[idx].rmAllocated = null;
            pendingRows[idx].strokesConsumed = null;
            pendingRows[idx].pmDue = null;
            await autoSaveReadyRow(idx, dateVal);
            render();
            return;
          }
          pendingRows[idx].partNo = partNo;
          pendingRows[idx].partName = partNameFor(partNo);
          await refreshDerived(idx);
          if (isNpdPart(partNo)) {
            await autoSaveReadyRow(idx, dateVal);
            render();
            return;
          }
          const availableTool = await pickAvailableTool(pendingRows[idx]);
          if (!availableTool) {
            const blockedTool = String(pendingRows[idx].toolNo || "").trim();
            pendingRows[idx].partNo = "";
            pendingRows[idx].partName = "";
            pendingRows[idx].toolNo = null;
            pendingRows[idx].tools = [];
            pendingRows[idx].rmIssued = null;
            pendingRows[idx].rmAvailable = null;
            pendingRows[idx].rmCode = null;
            pendingRows[idx].rmCoverageNos = null;
            pendingRows[idx].rmAllocated = null;
            pendingRows[idx].strokesConsumed = null;
            pendingRows[idx].pmDue = null;
            inp.value = "";
            openDprWarningModal(
              blockedTool
                ? `All active tools for this part are in an open tooldown (including ${blockedTool}). Please choose a different part number.`
                : "No active tools found for this part."
            );
            render();
            return;
          }
          if (availableTool !== String(pendingRows[idx].toolNo || "").trim()) {
            pendingRows[idx].toolNo = availableTool;
            await refreshDerived(idx, { selectedToolNo: availableTool });
          }
          await autoSaveReadyRow(idx, dateVal);
          render();
        });
        partNoCell.appendChild(inp);
      } else {
        partNoCell.textContent = row.partNo || "—";
      }

      const partNameCell = document.createElement("td");
      partNameCell.dataset.colName = "part_name";
      partNameCell.textContent = row.partName || partNameFor(row.partNo) || "—";

      const plannedCell = document.createElement("td");
      plannedCell.dataset.colName = "planned_qty";
      if (editable) {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.step = "any";
        inp.className = "ti-dpr-input-num dpr-input-num";
        inp.value =
          row.plannedQty === null || row.plannedQty === undefined ? "" : String(row.plannedQty);
        inp.addEventListener("input", () => {
          pendingRows[idx].plannedQty = inp.value === "" ? null : Number(inp.value);
          const tr = inp.closest("tr");
          const pcel = tr?.querySelector('[data-col-name="produced_pct"]');
          if (pcel) {
            pcel.textContent = formatProducedPercent(
              pendingRows[idx].plannedQty,
              pendingRows[idx].producedQty,
            );
          }
          updateKpiStrip();
          scheduleRefreshDerived(idx);
        });
        inp.addEventListener("change", async () => {
          pendingRows[idx].plannedQty = inp.value === "" ? null : Number(inp.value);
          await autoSaveReadyRow(idx, dateVal);
        });
        plannedCell.appendChild(inp);
      } else {
        plannedCell.textContent = formatCellNumber(row.plannedQty);
      }

      const producedCell = document.createElement("td");
      producedCell.dataset.colName = "produced_qty";
      if (editable) {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.step = "any";
        inp.className = "ti-dpr-input-num dpr-input-num";
        inp.value =
          row.producedQty === null || row.producedQty === undefined ? "" : String(row.producedQty);
        producedCell.appendChild(inp);
      } else {
        producedCell.textContent = formatCellNumber(row.producedQty);
      }

      const pctCell = document.createElement("td");
      pctCell.dataset.colName = "produced_pct";
      pctCell.textContent = formatProducedPercent(row.plannedQty, row.producedQty);
      const initialPct = Number(row.producedPct);
      if (Number.isFinite(initialPct)) {
        pctCell.classList.toggle("dpr-produced-pct-low", initialPct < 70);
        pctCell.classList.toggle("dpr-produced-pct-good", initialPct >= 70);
      }
      if (editable) {
        const inpP = producedCell.querySelector("input");
        if (inpP) {
          inpP.addEventListener("input", () => {
            pendingRows[idx].producedQty = inpP.value === "" ? null : Number(inpP.value);
            pctCell.textContent = formatProducedPercent(
              pendingRows[idx].plannedQty,
              pendingRows[idx].producedQty,
            );
            const p = Number(pendingRows[idx].plannedQty);
            const q = Number(pendingRows[idx].producedQty);
            const calcPct = Number.isFinite(p) && p > 0 && Number.isFinite(q) ? (100 * q) / p : null;
            pctCell.classList.toggle("dpr-produced-pct-low", Number.isFinite(calcPct) && calcPct < 70);
            pctCell.classList.toggle("dpr-produced-pct-good", Number.isFinite(calcPct) && calcPct >= 70);
            syncBreakdownButton(tr, pendingRows[idx]);
            updateKpiStrip();
          });
          inpP.addEventListener("change", () => scheduleRowAutoSave(row, dateVal, 120));
        }
      }

      const remarksCell = document.createElement("td");
      remarksCell.dataset.colName = "remarks";
      if (editable) {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "ti-dpr-input-text dpr-input-text";
        inp.value = row.remarks || "";
        inp.addEventListener("input", () => {
          pendingRows[idx].remarks = inp.value;
        });
        inp.addEventListener("change", () => scheduleRowAutoSave(row, dateVal, 120));
        remarksCell.appendChild(inp);
      } else {
        remarksCell.textContent = row.remarks || "—";
      }

      const mkDerived = (key, val) => {
        const td = document.createElement("td");
        td.dataset.colName = key;
        td.textContent = formatCellNumber(val);
        return td;
      };

      if (editable) {
        const actionCell = document.createElement("td");
        actionCell.dataset.colName = "actions";
        actionCell.className = "dpr-col-actions";
        if (breakdownAccess) {
          const brBtn = document.createElement("button");
          brBtn.type = "button";
          brBtn.className = "ti-btn ti-btn--xs ti-btn--ghost dpr-breakdown-btn";
          brBtn.textContent = "Tooldown";
          brBtn.addEventListener("click", () => openBreakdownModal(pendingRows[idx]));
          syncBreakdownButton(tr, row);
          actionCell.appendChild(brBtn);
        }
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "ti-btn ti-btn--xs ti-btn--ghost";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", () => deleteRow(idx, row.id));
        actionCell.appendChild(delBtn);
        tr.appendChild(actionCell);
      }

      tr.appendChild(machineCell);
      tr.appendChild(shiftCell);
      tr.appendChild(operatorCell);
      tr.appendChild(qrCell);
      tr.appendChild(partNoCell);
      tr.appendChild(partNameCell);
      tr.appendChild(producedCell);
      tr.appendChild(plannedCell);
      tr.appendChild(pctCell);
      tr.appendChild(remarksCell);
      tr.appendChild(mkDerived("rm_issued", row.rmIssued));
      tr.appendChild(mkDerived("rm_available", row.rmAvailable));
      tr.appendChild(mkDerived("rm_code", row.rmCode));
      tr.appendChild(mkDerived("rm_coverage_nos", row.rmCoverageNos));
      tr.appendChild(mkDerived("rm_allocated", row.rmAllocated));
      tr.appendChild(buildToolNoCell(row, idx, editable, dateVal, tr));
      tr.appendChild(mkDerived("strokes_consumed", row.strokesConsumed));
      tr.appendChild(mkDerived("pm_due", row.pmDue));

      tbody.appendChild(tr);
    });

    if (visibleRows.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = numCols;
      td.className = "ti-dpr-empty";
      td.textContent = editable
        ? "No lines for this shift. Click Add line to create one."
        : "No lines for this shift.";
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    applyDprColumnLayout(editable);
    wireDprHeaderControls(editable);
    wireDprColumnSort(editable);
    updateDprSortIndicators();
    updateKpiStrip();
  }

  async function saveRow(index, dateVal, opts = {}) {
    const silent = !!opts.silent;
    const row = pendingRows[index];
    if (!row) return;
    if (row._rowSaveLock) return row._rowSaveLock;
    if (!silent) setStatus("");
    const run = (async () => {
      try {
        normalizeRowShifts(row);
        const codes = rowShiftCodes(row);
        const prevMap = { ...(row.idByShift || {}) };
        const prevTool = row.toolNo;
        const nextMap = {};
        let primary = null;

        // Upsert each selected shift. Never reuse deselected ids (avoids shift_code collisions).
        for (const code of codes) {
          const rid = prevMap[code] || null;
          const payload = {
            id: rid || null,
            reviewDate: dateVal,
            machineId: row.machineId || "",
            shiftCode: code,
            operatorId:
              row.operatorId === null || row.operatorId === undefined ? null : row.operatorId,
            partNo: row.partNo || "",
            toolNo: row.toolNo || null,
            plannedQty: row.plannedQty === null || row.plannedQty === undefined ? 0 : row.plannedQty,
            producedQty:
              row.producedQty === null || row.producedQty === undefined ? null : row.producedQty,
            remarks: row.remarks || "",
          };
          const res = await Api.save(payload);
          if (res.id) nextMap[code] = res.id;
          if (!primary && res.row) primary = res.row;
        }

        // Delete DB rows for deselected shifts.
        for (const [code, rid] of Object.entries(prevMap)) {
          if (codes.includes(code) || !rid) continue;
          try {
            await Api.del(Number(rid));
          } catch (delErr) {
            const msg = String(delErr?.message || "");
            if (!/not found/i.test(msg)) throw delErr;
          }
        }

        const keepCodes = [...codes];
        if (primary) {
          Object.assign(row, primary);
          if (!row.toolNo && prevTool) row.toolNo = prevTool;
        }
        row.shiftCodes = keepCodes;
        row.idByShift = nextMap;
        row.shiftCode = keepCodes[0] || "1";
        row.id = nextMap[row.shiftCode] || (primary && primary.id) || null;
        normalizeRowShifts(row);
        suppressRealtimeReloadUntil = Date.now() + 1500;
        setStatus(silent ? "Auto-saved." : "Saved.");
        if (!silent && hubPhone()) window.PhoneUI?.toast("Line saved", { tone: "ok" });
        try {
          monthlyKpi = await Api.summary(dateVal);
        } catch (_) {
          /* keep prior summary */
        }
        render();
        return true;
      } catch (e) {
        console.error(e);
        setStatus(e.message || (silent ? "Auto-save failed" : "Save failed"), true);
        if (hubPhone()) window.PhoneUI?.toast(e.message || "Save failed", { tone: "err" });
        return false;
      } finally {
        row._rowSaveLock = null;
      }
    })();
    row._rowSaveLock = run;
    return run;
  }

  async function autoSaveReadyRow(index, dateVal) {
    const row = pendingRows[index];
    if (!row) return;
    const machineId = String(row.machineId || "").trim();
    const partNo = String(row.partNo || "").trim();
    const planned = row.plannedQty;
    const hasPlanned =
      planned !== null &&
      planned !== undefined &&
      planned !== "" &&
      Number.isFinite(Number(planned));
    if (!machineId || !partNo || !hasPlanned) return;
    await saveRow(index, dateVal, { silent: true });
  }

  function scheduleRowAutoSave(rowRef, dateVal, delayMs = 500) {
    if (!rowRef) return;
    const prev = rowAutoSaveTimers.get(rowRef);
    if (prev) window.clearTimeout(prev);
    const timer = window.setTimeout(async () => {
      rowAutoSaveTimers.delete(rowRef);
      const idx = pendingRows.indexOf(rowRef);
      if (idx < 0) return;
      await autoSaveReadyRow(idx, dateVal);
    }, delayMs);
    rowAutoSaveTimers.set(rowRef, timer);
  }

  async function deleteRow(index, id, opts = {}) {
    const dateVal = document.getElementById("dpr-date")?.value || "";
    const row = pendingRows[index];
    const ids = [
      ...new Set(
        [
          id,
          ...(Object.values((row && row.idByShift) || {}).filter(Boolean)),
        ].filter(Boolean)
      ),
    ];
    if (!ids.length) {
      pendingRows.splice(index, 1);
      render();
      return;
    }
    if (!opts.skipConfirm) {
      if (hubPhone()) {
        openDprDeleteSheet(index, ids[0], row?.machineLabel || row?.machineId || "");
        return;
      }
      if (!window.confirm("Delete this line?")) return;
    }
    setStatus("");
    try {
      for (const rid of ids) await Api.del(rid);
      await loadRows(dateVal);
      setStatus("Deleted.");
    } catch (e) {
      console.error(e);
      setStatus(e.message || "Delete failed", true);
    }
  }

  let dprMountGen = 0;

  function stopDprPolling() {
    if (dprPollTimer) {
      clearInterval(dprPollTimer);
      dprPollTimer = null;
    }
  }

  function unmount() {
    dprMountGen += 1;
    stopDprPolling();
    document.body.classList.remove("dpr-fullscreen-mode");
  }

  function startDprPollingFallback(dateVal) {
    stopDprPolling();
    let isRefreshing = false;
    dprPollTimer = window.setInterval(async () => {
      const currentDate = document.getElementById("dpr-date")?.value;
      if (!currentDate || currentDate !== dateVal) return;
      if (isRefreshing) return;
      if (Date.now() < suppressRealtimeReloadUntil) return;
      try {
        const ver = await Api.version(currentDate);
        const token = ver && ver.version ? String(ver.version) : "";
        if (!token) return;
        if (lastVersionToken === null) {
          lastVersionToken = token;
          return;
        }
        if (token !== lastVersionToken) {
          lastVersionToken = token;
          isRefreshing = true;
          await loadRows(currentDate);
        }
      } catch (e) {
        console.warn("DPR version poll failed:", e);
      } finally {
        isRefreshing = false;
      }
    }, DPR_POLL_MS);
  }

  async function loadRows(dateVal, opts = {}) {
    const container = document.getElementById("dpr-table-container");
    if (container) container.classList.add("loading");
    const skelList = opts.skeleton && window.PhoneUI && PhoneUI.isPhone()
      ? document.getElementById("dprPhoneList")
      : null;
    if (skelList) PhoneUI.skeleton(skelList);
    setStatus(skelList ? "" : "Loading…");
    dprSortBy = null;
    dprSortDir = "asc";
    try {
      // Fetch rows + summary in parallel (summary no longer blocks on calendar rebuild).
      const [res, summaryRes] = await Promise.all([
        Api.rows(dateVal),
        Api.summary(dateVal).catch((sumErr) => {
          console.warn(sumErr);
          return null;
        }),
      ]);
      const savedRows = res.rows || [];
      const editable = applyEditabilityForDate(dateVal);
      monthlyKpi = summaryRes;
      if (monthlyKpi && monthlyKpi.currentShift) currentShiftCode = String(monthlyKpi.currentShift);
      if (monthlyKpi && monthlyKpi.currentReviewDate) {
        currentReviewDate = String(monthlyKpi.currentReviewDate);
      }
      pendingRows = editable
        ? buildEditorRows(savedRows, seedShiftCode())
        : mergeShiftSiblingRows(savedRows);
      render();
      setStatus("");
    } catch (e) {
      console.error(e);
      pendingRows = [];
      monthlyKpi = null;
      render();
      setStatus("Failed to load rows.", true);
    } finally {
      if (container) container.classList.remove("loading");
    }
  }

  async function init() {
    const gen = ++dprMountGen;
    stopDprPolling();
    loadDprLayout();
    attachDprResizeGlobals();
    window.DPR_EDIT_ALLOWED = typeof window.DPR_EDIT_ALLOWED === "boolean" ? window.DPR_EDIT_ALLOWED : false;

    const dateInput = document.getElementById("dpr-date");
    if (!dateInput) return;
    dateInput.value = todayIso();
    applyEditabilityForDate(dateInput.value);
    wireSnapshotEditors();

    try {
      const opt = await Api.options();
      machines = opt.machines || [];
      operators = opt.operators || [];
      parts = opt.parts || [];
      if (opt.shiftCode) currentShiftCode = String(opt.shiftCode);
      if (opt.reviewDate) {
        currentReviewDate = String(opt.reviewDate);
        dateInput.value = currentReviewDate;
      }
      ensurePartDatalist();
    } catch (e) {
      console.error(e);
      setStatus("Could not load picklists.", true);
    }

    dateInput.addEventListener("change", () => {
      lastVersionToken = null;
      applyEditabilityForDate(dateInput.value);
      loadRows(dateInput.value, { skeleton: true });
      startDprPollingFallback(dateInput.value);
    });

    document.getElementById("dpr-qr-modal-close")?.addEventListener("click", closeQrModal);
    document.getElementById("dpr-qr-modal-backdrop")?.addEventListener("click", closeQrModal);
    document.getElementById("dpr-warning-modal-close")?.addEventListener("click", closeDprWarningModal);
    document.getElementById("dpr-warning-modal-backdrop")?.addEventListener("click", closeDprWarningModal);
    document.getElementById("dpr-warning-modal-ok")?.addEventListener("click", closeDprWarningModal);

    const lineSheetClose = () => closeDprLineSheet();
    document.getElementById("dprLineSheetClose")?.addEventListener("click", lineSheetClose);
    document.getElementById("dprLineSheetBackdrop")?.addEventListener("click", lineSheetClose);
    document.getElementById("dprLineSheetSave")?.addEventListener("click", () => {
      saveDprLineSheet().catch((e) => {
        console.error(e);
        setStatus(e.message || "Could not save line", true);
      });
    });

    const partInput = document.getElementById("dprLinePart");
    if (partInput && partInput.dataset.toolBound !== "1") {
      partInput.dataset.toolBound = "1";
      partInput.addEventListener("change", () => {
        onDprLinePartChange().catch((e) => console.error(e));
      });
    }

    const delClose = () => closeDprDeleteSheet();
    document.getElementById("dprDeleteSheetCancel")?.addEventListener("click", delClose);
    document.getElementById("dprDeleteSheetBackdrop")?.addEventListener("click", delClose);
    document.getElementById("dprDeleteSheetConfirm")?.addEventListener("click", () => {
      confirmDprDeleteSheet().catch((e) => {
        console.error(e);
        setStatus(e.message || "Delete failed", true);
      });
    });

    const shiftFilterEl = document.getElementById("dpr-shift-filter");
    if (shiftFilterEl && shiftFilterEl.dataset.bound !== "1") {
      shiftFilterEl.dataset.bound = "1";
      paintShiftFilter();
      shiftFilterEl.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-shift]");
        if (!btn) return;
        const code = btn.getAttribute("data-shift");
        if (code === "all") {
          shiftFilterCodes = new Set(ALL_SHIFT_CODES);
        } else if (allShiftsSelected() || shiftFilterCodes.size === 0) {
          shiftFilterCodes = new Set([code]);
        } else if (shiftFilterCodes.has(code)) {
          shiftFilterCodes.delete(code);
          if (shiftFilterCodes.size === 0) shiftFilterCodes = new Set(ALL_SHIFT_CODES);
        } else {
          shiftFilterCodes.add(code);
          if (allShiftsSelected()) shiftFilterCodes = new Set(ALL_SHIFT_CODES);
        }
        applyShiftFilterChange();
      });
    }

    const addBtn = document.getElementById("dpr-add-row");
    if (addBtn) {
      addBtn.addEventListener("click", () => {
        pendingRows.push(blankEditorRow("", "", seedShiftCode()));
        const idx = pendingRows.length - 1;
        render();
        if (hubPhone()) {
          openDprLineSheet(idx);
          const machine = document.getElementById("dprLineMachine");
          if (machine) machine.focus();
        }
      });
    }

    const moreBtn = document.getElementById("dprMoreMetricsBtn");
    const moreBox = document.getElementById("dprMoreMetrics");
    if (moreBtn && moreBox && moreBtn.dataset.bound !== "1") {
      moreBtn.dataset.bound = "1";
      moreBtn.addEventListener("click", () => {
        const open = !moreBox.classList.contains("is-open");
        moreBox.classList.toggle("is-open", open);
        moreBtn.setAttribute("aria-expanded", open ? "true" : "false");
        moreBtn.setAttribute("aria-label", open ? "Hide extra metrics" : "Show more metrics");
        moreBtn.title = open ? "Hide metrics" : "More metrics";
      });
    }

    const sortBtn = document.getElementById("dprSortBtn");
    const sortMenu = document.getElementById("dprSortMenu");
    if (sortBtn && sortMenu && sortBtn.dataset.sortBound !== "1") {
      sortBtn.dataset.sortBound = "1";
      sortBtn.addEventListener("click", () => {
        sortMenu.hidden = !sortMenu.hidden;
        sortBtn.setAttribute("aria-expanded", sortMenu.hidden ? "false" : "true");
      });
      sortMenu.addEventListener("click", (e) => {
        const opt = e.target.closest("[data-sort-key]");
        if (!opt) return;
        const key = opt.getAttribute("data-sort-key");
        if (dprPhoneSort.key === key) dprPhoneSort.dir = dprPhoneSort.dir < 0 ? 1 : -1;
        else {
          dprPhoneSort.key = key;
          dprPhoneSort.dir = 1;
        }
        sortMenu.hidden = true;
        sortBtn.setAttribute("aria-expanded", "false");
        render();
      });
    }

    if (window.matchMedia && !window.__dprPhoneMq) {
      window.__dprPhoneMq = true;
      const mq = window.matchMedia("(max-width: 768px)");
      const onMq = () => {
        if (document.getElementById("section-dpr")) render();
      };
      if (mq.addEventListener) mq.addEventListener("change", onMq);
      else if (mq.addListener) mq.addListener(onMq);
    }

    const resetColsBtn = document.getElementById("dpr-reset-columns");
    if (resetColsBtn) {
      resetColsBtn.addEventListener("click", () => {
        const d = document.getElementById("dpr-date")?.value || "";
        const editable = applyEditabilityForDate(d);
        resetDprLayout(editable);
      });
    }

    const fsBtn = document.getElementById("dpr-fullscreen-toggle");
    if (fsBtn) {
      dprFullscreenMode = document.body.classList.contains("dpr-fullscreen-mode");
      applyDprFullscreenState();
      fsBtn.addEventListener("click", () => {
        dprFullscreenMode = !dprFullscreenMode;
        applyDprFullscreenState();
        render();
      });
    }

    if (!dprFullscreenKeyHandlerBound) {
      dprFullscreenKeyHandlerBound = true;
      document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        const lineSheet = document.getElementById("dprLineSheet");
        if (lineSheet && !lineSheet.hidden) {
          closeDprLineSheet();
          return;
        }
        const delSheet = document.getElementById("dprDeleteSheet");
        if (delSheet && !delSheet.hidden) {
          closeDprDeleteSheet();
          return;
        }
        const qrModal = document.getElementById("dpr-qr-modal");
        const warnModal = document.getElementById("dpr-warning-modal");
        if (qrModal && !qrModal.classList.contains("dpr-hidden")) {
          closeQrModal();
          return;
        }
        if (warnModal && !warnModal.classList.contains("dpr-hidden")) {
          closeDprWarningModal();
          return;
        }
        if (dprFullscreenMode) {
          dprFullscreenMode = false;
          applyDprFullscreenState();
          render();
        }
      });
    }

    await loadRows(dateInput.value, { skeleton: true });
    if (gen !== dprMountGen) return;
    if (breakdownAccess) {
      loadBreakdownOperators().catch(() => {});
    }
    setTimeout(() => {
      if (gen !== dprMountGen) return;
      refreshQrMap().then(() => {
        if (gen === dprMountGen) render();
      }).catch(() => {});
    }, 2500);

    if (breakdownAccess) {
      const brSubmit = document.getElementById("dpr-breakdown-submit");
      const brCancel = document.getElementById("dpr-breakdown-cancel");
      if (brCancel) brCancel.addEventListener("click", closeBreakdownModal);
      if (brSubmit) {
        brSubmit.addEventListener("click", async () => {
          if (!breakdownModalState || breakdownSubmitting) return;
          const liveRow =
            pendingRows.find((r) => r.id && r.id === breakdownModalState.dprRowId) ||
            breakdownModalState.row;
          if (!hasDprProducedQty(liveRow)) {
            notify("Enter Produced Qty on this line before raising a tooldown (0 is allowed).", true);
            return;
          }
          const issueInput = document.getElementById("dpr-breakdown-issue");
          const priorityInput = document.getElementById("dpr-breakdown-priority");
          const toolDownInput = document.getElementById("dpr-breakdown-tooldown");
          const operatorInput = document.getElementById("dpr-breakdown-operator");
          const issue = String(issueInput?.value || "").trim();
          if (!issue) {
            setBreakdownWarning("Describe the issue.");
            return;
          }
          const priority = String(priorityInput?.value || "Immediate").trim();
          const toolDown = String(toolDownInput?.value || "Breakdown").trim() || "Breakdown";
          const operatorLabel = String(operatorInput?.value || "").trim();
          const operator = breakdownOperatorByLabel.get(operatorLabel);
          if (!operator) {
            setBreakdownWarning("Choose an operator.");
            return;
          }
          breakdownSubmitting = true;
          brSubmit.disabled = true;
          try {
            const dateVal = document.getElementById("dpr-date")?.value || "";
            await Api.breakdownCreate({
              toolNo: breakdownModalState.toolNo,
              partNo: breakdownModalState.partNo,
              partName: breakdownModalState.partName,
              machineId: breakdownModalState.machineId,
              machineName: breakdownModalState.machineName,
              issue,
              priority,
              toolDown,
              operatorId: operator.id,
              dprRowId: breakdownModalState.dprRowId,
              dprProducedQty: liveRow.producedQty,
              dprReviewDate: dateVal || null,
            });
            breakdownModalState = null;
            breakdownSubmitting = false;
            setBreakdownWarning("");
            setBreakdownModalSuccess(true);
            try {
              monthlyKpi = await Api.summary(dateVal);
              updateKpiStrip();
            } catch (sumErr) {
              console.warn(sumErr);
            }
          } catch (e) {
            console.error(e);
            notify(e.message || "Failed to raise tooldown.", true);
            breakdownSubmitting = false;
            brSubmit.disabled = false;
          }
        });
      }
    }
  }

  return { init, loadRows, unmount };
})();
