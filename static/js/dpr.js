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
  /** @type {{ code: string, label: string }[]} */
  let machineStatusOptions = [];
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
  const OtTime = window.DprOtTime;
  if (!OtTime) {
    console.error("dpr_ot_time.js must load before dpr.js");
  }
  const {
    normalizeOtTimeInput,
    formatOtTime12,
    mountOtTimeHost,
    readOtTimeHost,
    paintOtTimeTrigger,
    closeOtTimePopover,
    buildOtTimeTrigger,
    openOtTimePopover,
  } = OtTime || {};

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
  let canGenerateMachineQr =
    String(window.CURRENT_USER?.login || "").trim().toLowerCase() === "vivaan";
  let qrGenerateMachineId = "";
  /** Optional client-side sort (like generic report tables). */
  let dprSortBy = null;
  let dprSortDir = "asc";
  /**
   * Shift filter:
   * - Edit: exactly one code (no All); rows + floor/bottleneck bind to it.
   * - Readonly / fullscreen: multi-select; empty / all four ⇒ every shift.
   */
  let shiftFilterCodes = new Set(["G"]);
  let currentShiftCode = "G";
  let currentReviewDate = "";
  /** Last full-day API rows (all shifts) — rebuild edit grid without refetch. */
  let rawDprRows = [];
  const SHIFT_OPTIONS = [
    { code: "1", label: "1st", window: "6am–2pm" },
    { code: "2", label: "2nd", window: "2pm–10pm" },
    { code: "3", label: "3rd", window: "10pm–6am" },
    { code: "G", label: "General", window: "9am–5:30pm" },
  ];
  const ALL_SHIFT_CODES = SHIFT_OPTIONS.map((s) => s.code);

  function isDprEditMode() {
    const dateVal = document.getElementById("dpr-date")?.value || "";
    return !!window.DPR_EDIT_ALLOWED && !isBackdated(dateVal) && !dprFullscreenMode;
  }

  function activeEditShift() {
    const live = shiftOf({ shiftCode: currentShiftCode });
    for (const c of ALL_SHIFT_CODES) {
      if (shiftFilterCodes.has(c)) return c;
    }
    return live || "G";
  }

  function selectedShiftCodesForKpi() {
    if (allShiftsSelected() || shiftFilterCodes.size === 0) return [...ALL_SHIFT_CODES];
    return ALL_SHIFT_CODES.filter((c) => shiftFilterCodes.has(c));
  }

  function ensureSnapshotsByShift() {
    if (!monthlyKpi || typeof monthlyKpi !== "object") monthlyKpi = {};
    if (!monthlyKpi.snapshotsByShift || typeof monthlyKpi.snapshotsByShift !== "object") {
      monthlyKpi.snapshotsByShift = {};
    }
    ALL_SHIFT_CODES.forEach((code) => {
      if (!monthlyKpi.snapshotsByShift[code]) {
        monthlyKpi.snapshotsByShift[code] = {
          operatorPlanned: null,
          operatorActual: null,
          bottleneckPending: "",
        };
      }
    });
    return monthlyKpi.snapshotsByShift;
  }

  function snapshotEntryForShift(code) {
    const map = ensureSnapshotsByShift();
    const c = shiftOf({ shiftCode: code });
    return map[c] || { operatorPlanned: null, operatorActual: null, bottleneckPending: "" };
  }

  function combineFloorForShifts(codes) {
    const list = codes && codes.length ? codes : selectedShiftCodesForKpi();
    let plannedSum = 0;
    let actualSum = 0;
    let plannedAny = false;
    let actualAny = false;
    const bottleneckLines = [];
    const multi = list.length > 1;
    list.forEach((code) => {
      const snap = snapshotEntryForShift(code);
      if (snap.operatorPlanned !== null && snap.operatorPlanned !== undefined && snap.operatorPlanned !== "") {
        const n = Math.round(Number(snap.operatorPlanned));
        if (Number.isFinite(n)) {
          plannedSum += n;
          plannedAny = true;
        }
      }
      if (snap.operatorActual !== null && snap.operatorActual !== undefined && snap.operatorActual !== "") {
        const n = Math.round(Number(snap.operatorActual));
        if (Number.isFinite(n)) {
          actualSum += n;
          actualAny = true;
        }
      }
      String(snap.bottleneckPending || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((line) => {
          bottleneckLines.push(multi ? `${shiftShortLabel(code)}: ${line}` : line);
        });
    });
    return {
      operatorPlanned: plannedAny ? plannedSum : null,
      operatorActual: actualAny ? actualSum : null,
      bottleneckPending: bottleneckLines.join("\n"),
    };
  }

  function toolDownsForShifts(codes) {
    const list = codes && codes.length ? codes : selectedShiftCodesForKpi();
    if (allShiftsSelected() || shiftFilterCodes.size === 0) {
      return Number(monthlyKpi?.activeToolBreakdowns ?? 0);
    }
    const byShift = monthlyKpi?.toolBreakdownsByShift || {};
    return list.reduce((sum, code) => sum + Number(byShift[code] || 0), 0);
  }

  function upsertRawDprRow(saved) {
    if (!saved || saved.id == null) return;
    const id = Number(saved.id);
    const idx = rawDprRows.findIndex((r) => Number(r.id) === id);
    if (idx >= 0) rawDprRows[idx] = saved;
    else rawDprRows.push(saved);
  }

  function removeRawDprRow(id) {
    const n = Number(id);
    if (!Number.isFinite(n)) return;
    rawDprRows = rawDprRows.filter((r) => Number(r.id) !== n);
  }

  function normalizeShiftCode(raw) {
    const code = String(raw ?? "1").trim().toUpperCase();
    return SHIFT_OPTIONS.some((s) => s.code === code) ? code : "1";
  }

  function shiftOf(row) {
    return normalizeShiftCode(row?.shiftCode);
  }

  function orderedShiftCodes(codes) {
    const set = new Set((codes || []).map((c) => shiftOf({ shiftCode: c })));
    return ALL_SHIFT_CODES.filter((c) => set.has(c));
  }

  function emptyShiftQty() {
    return { plannedQty: null, producedQty: null, productionEntryQty: null };
  }

  function ensureQtyByShift(row) {
    if (!row) return {};
    if (!row.qtyByShift || typeof row.qtyByShift !== "object") row.qtyByShift = {};
    return row.qtyByShift;
  }

  function getShiftQty(row, code) {
    const c = shiftOf({ shiftCode: code });
    const map = ensureQtyByShift(row);
    if (!map[c]) map[c] = emptyShiftQty();
    return map[c];
  }

  /** Sum selected shifts into top-level plannedQty / producedQty / productionEntryQty. */
  function syncRowQtyTotals(row) {
    if (!row) return row;
    ensureQtyByShift(row);
    const codes = rowShiftCodes(row);
    let plannedSum = 0;
    let producedSum = 0;
    let entrySum = 0;
    let plannedAny = false;
    let producedAny = false;
    let entryAny = false;
    codes.forEach((code) => {
      const q = getShiftQty(row, code);
      if (q.plannedQty !== null && q.plannedQty !== undefined && q.plannedQty !== "") {
        const n = Number(q.plannedQty);
        if (Number.isFinite(n)) {
          plannedSum += n;
          plannedAny = true;
        }
      }
      if (q.producedQty !== null && q.producedQty !== undefined && q.producedQty !== "") {
        const n = Number(q.producedQty);
        if (Number.isFinite(n)) {
          producedSum += n;
          producedAny = true;
        }
      }
      if (
        q.productionEntryQty !== null &&
        q.productionEntryQty !== undefined &&
        q.productionEntryQty !== ""
      ) {
        const n = Number(q.productionEntryQty);
        if (Number.isFinite(n)) {
          entrySum += n;
          entryAny = true;
        }
      }
    });
    row.plannedQty = plannedAny ? plannedSum : null;
    row.producedQty = producedAny ? producedSum : null;
    row.productionEntryQty = entryAny ? entrySum : null;
    return row;
  }

  function setShiftQtyField(row, code, field, value) {
    const q = getShiftQty(row, code);
    q[field] = value;
    syncRowQtyTotals(row);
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
      getShiftQty(row, target); // seed empty planned/produced for new shift
    }
    row.shiftCodes = orderedShiftCodes([...set]);
    normalizeRowShifts(row);
    syncRowQtyTotals(row);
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
    if (isDprEditMode()) return activeEditShift();
    const live = shiftOf({ shiftCode: currentShiftCode });
    if (allShiftsSelected() || shiftFilterCodes.size === 0) {
      return live || "G";
    }
    if (shiftFilterCodes.has(live)) return live;
    for (const c of ALL_SHIFT_CODES) {
      if (shiftFilterCodes.has(c)) return c;
    }
    return live || "G";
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
    ensureQtyByShift(row);
    row.shiftCodes.forEach((c) => getShiftQty(row, c));
    syncRowQtyTotals(row);
    return row;
  }

  function mergeShiftSiblingRows(rows) {
    const out = [];
    const map = new Map();
    (rows || []).forEach((raw) => {
      const origCode = shiftOf(raw);
      const qtyByShift = {};
      Object.entries(raw.qtyByShift || {}).forEach(([code, q]) => {
        if (!q || typeof q !== "object") return;
        qtyByShift[shiftOf({ shiftCode: code })] = {
          plannedQty: q.plannedQty ?? null,
          producedQty: q.producedQty ?? null,
          productionEntryQty: q.productionEntryQty ?? null,
        };
      });
      // Unmerged API rows: stash that shift's planned/produced before normalize seeds empties.
      if (!qtyByShift[origCode]) {
        qtyByShift[origCode] = {
          plannedQty: raw.plannedQty ?? null,
          producedQty: raw.producedQty ?? null,
          productionEntryQty: raw.productionEntryQty ?? null,
        };
      }
      const row = normalizeRowShifts({
        ...raw,
        idByShift: { ...(raw.idByShift || {}) },
        qtyByShift,
      });
      const mid = String(row.machineId || "").trim();
      const part = String(row.partNo || "").trim().toLowerCase();
      if (!mid || !part) {
        out.push(row);
        return;
      }
      const key = `${mid.toLowerCase()}|${part}|${normalizeOtFlag(row.otFlag)}`;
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
      ensureQtyByShift(base);
      Object.entries(row.qtyByShift || {}).forEach(([code, q]) => {
        if (!q || typeof q !== "object") return;
        base.qtyByShift[shiftOf({ shiftCode: code })] = {
          plannedQty: q.plannedQty ?? null,
          producedQty: q.producedQty ?? null,
          productionEntryQty: q.productionEntryQty ?? null,
        };
      });
      if (!base.operatorId && row.operatorId) {
        base.operatorId = row.operatorId;
        base.operatorLabel = row.operatorLabel || "";
      }
      if (!base.toolNo && row.toolNo) base.toolNo = row.toolNo;
      if (!base.remarks && row.remarks) base.remarks = row.remarks;
      if (!base.machineStatus && row.machineStatus) base.machineStatus = row.machineStatus;
      if (!rowHasOt(base) && rowHasOt(row)) {
        base.otFlag = "Y";
        base.otFrom = row.otFrom || null;
        base.otTo = row.otTo || null;
      }
      normalizeRowShifts(base);
    });
    return out;
  }

  /**
   * Fullscreen / read-only: one table line per shift (unmerge).
   * Preserves per-shift planned/produced from qtyByShift or flat fields.
   */
  function explodeShiftSiblingRows(rows) {
    const out = [];
    (rows || []).forEach((raw) => {
      const codes = orderedShiftCodes(
        Array.isArray(raw.shiftCodes) && raw.shiftCodes.length
          ? raw.shiftCodes
          : [shiftOf(raw)]
      );
      const idMap =
        raw.idByShift && typeof raw.idByShift === "object" ? { ...raw.idByShift } : {};
      codes.forEach((code) => {
        let q = raw.qtyByShift && raw.qtyByShift[code];
        if (!q || typeof q !== "object") {
          if (codes.length === 1 || shiftOf(raw) === code) {
            q = {
              plannedQty: raw.plannedQty ?? null,
              producedQty: raw.producedQty ?? null,
              productionEntryQty: raw.productionEntryQty ?? null,
            };
          } else {
            q = emptyShiftQty();
          }
        }
        let id = idMap[code];
        if (id == null && raw.id != null && (codes.length === 1 || shiftOf(raw) === code)) {
          id = raw.id;
        }
        out.push(
          normalizeRowShifts({
            ...raw,
            id: id != null ? id : null,
            shiftCode: code,
            shiftCodes: [code],
            shiftLabel: shiftOptionLabel(code),
            idByShift: id != null ? { [code]: id } : {},
            qtyByShift: {
              [code]: {
                plannedQty: q.plannedQty ?? null,
                producedQty: q.producedQty ?? null,
                productionEntryQty: q.productionEntryQty ?? null,
              },
            },
            plannedQty: q.plannedQty ?? null,
            producedQty: q.producedQty ?? null,
            productionEntryQty: q.productionEntryQty ?? null,
          })
        );
      });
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

  function buildOvertimeCell(row, idx, dateVal, editable) {
    const wrap = document.createElement("div");
    wrap.className = "ti-dpr-ot-cell";
    const otOn = rowHasOt(row);

    if (!editable) {
      if (!otOn) {
        wrap.textContent = "—";
        return wrap;
      }
      const badge = document.createElement("span");
      badge.className = "ti-dpr-ot-badge";
      badge.textContent = "OT";
      wrap.appendChild(badge);
      const timing = document.createElement("span");
      timing.className = "ti-dpr-ot-timing-text";
      const from = formatOtTime12(row.otFrom);
      const to = formatOtTime12(row.otTo);
      timing.textContent = from || to ? `${from || "—"}–${to || "—"}` : "";
      if (timing.textContent) wrap.appendChild(timing);
      return wrap;
    }

    const label = document.createElement("label");
    label.className = "ti-dpr-ot-flag";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = otOn;
    cb.setAttribute("aria-label", "Overtime");
    const flagText = document.createElement("span");
    flagText.textContent = "OT";
    label.appendChild(cb);
    label.appendChild(flagText);
    wrap.appendChild(label);

    const timing = document.createElement("div");
    timing.className = "ti-dpr-ot-timing";
    timing.hidden = !otOn;
    const fromBtn = buildOtTimeTrigger(row.otFrom, "Overtime from", (v) => {
      const to = normalizeOtTimeInput(toBtn.dataset.otValue) || pendingRows[idx].otTo;
      if (!assertOtFromBeforeTo(v, to)) {
        paintOtTimeTrigger(fromBtn, pendingRows[idx].otFrom);
        return;
      }
      pendingRows[idx].otFrom = v;
      syncOtAndSave().catch((e) => console.error(e));
    });
    const sep = document.createElement("span");
    sep.className = "ti-dpr-ot-sep";
    sep.textContent = "–";
    const toBtn = buildOtTimeTrigger(row.otTo, "Overtime to", (v) => {
      const from = normalizeOtTimeInput(fromBtn.dataset.otValue) || pendingRows[idx].otFrom;
      if (!assertOtFromBeforeTo(from, v)) {
        paintOtTimeTrigger(toBtn, pendingRows[idx].otTo);
        return;
      }
      pendingRows[idx].otTo = v;
      syncOtAndSave().catch((e) => console.error(e));
    });
    timing.appendChild(fromBtn);
    timing.appendChild(sep);
    timing.appendChild(toBtn);
    wrap.appendChild(timing);

    const syncOtAndSave = async () => {
      pendingRows[idx].otFlag = cb.checked ? "Y" : "N";
      const tr = wrap.closest("tr");
      if (cb.checked) {
        const from = normalizeOtTimeInput(fromBtn.dataset.otValue) || pendingRows[idx].otFrom;
        const to = normalizeOtTimeInput(toBtn.dataset.otValue) || pendingRows[idx].otTo;
        pendingRows[idx].otFrom = from;
        pendingRows[idx].otTo = to;
        timing.hidden = false;
        const pending = !from || !to;
        setOtPendingVisual(wrap, timing, pending);
        applyRowOtPendingLock(tr, pending);
        // Keep OT checked and show pickers; only persist once both times are set.
        if (pending) return;
        if (!assertOtFromBeforeTo(from, to)) {
          paintOtTimeTrigger(fromBtn, from);
          paintOtTimeTrigger(toBtn, to);
          return;
        }
      } else {
        pendingRows[idx].otFrom = null;
        pendingRows[idx].otTo = null;
        closeOtTimePopover({ skipCommit: true });
        timing.hidden = true;
        setOtPendingVisual(wrap, timing, false);
        applyRowOtPendingLock(tr, false);
      }
      // Skip full table re-render so the other time control isn't wiped mid-edit.
      await autoSaveReadyRow(idx, dateVal, { skipRender: true });
    };
    setOtPendingVisual(wrap, timing, otOn && rowOtTimesPending(row));
    cb.addEventListener("change", () => {
      syncOtAndSave().catch((e) => console.error(e));
    });
    return wrap;
  }

  function readNumInput(inp) {
    if (!inp) return null;
    const raw = String(inp.value || "").trim();
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function refreshRowPctCell(trOrRoot, row) {
    const pcel = trOrRoot?.querySelector?.('[data-col-name="produced_pct"]');
    if (pcel) {
      pcel.textContent = formatProducedPercent(row.plannedQty, row.producedQty);
      const p = Number(row.plannedQty);
      const q = Number(row.producedQty);
      const calcPct = Number.isFinite(p) && p > 0 && Number.isFinite(q) ? (100 * q) / p : null;
      pcel.classList.toggle("dpr-produced-pct-low", Number.isFinite(calcPct) && calcPct < 70);
      pcel.classList.toggle("dpr-produced-pct-good", Number.isFinite(calcPct) && calcPct >= 70);
    }
  }

  let shiftQtyPop = null;
  let shiftQtyPopDocBound = false;

  function closeShiftQtyPopover() {
    if (shiftQtyPop) {
      shiftQtyPop.remove();
      shiftQtyPop = null;
    }
    document.querySelectorAll(".ti-dpr-shift-qty-trigger.is-open").forEach((el) => {
      el.classList.remove("is-open");
      el.setAttribute("aria-expanded", "false");
    });
  }

  function shiftQtyBreakdownTitle(row) {
    return rowShiftCodes(row)
      .map((code) => {
        const q = getShiftQty(row, code);
        return `${shiftShortLabel(code)} ${formatCellNumber(q.producedQty)}/${formatCellNumber(q.plannedQty)}`;
      })
      .join(" · ");
  }

  function openShiftQtyPopover(anchor, row, idx, dateVal, tr) {
    closeShiftQtyPopover();
    closeOtTimePopover();
    normalizeRowShifts(row);
    const codes = rowShiftCodes(row);
    const pop = document.createElement("div");
    pop.className = "ti-dpr-shift-qty-pop";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Quantity by shift");

    const head = document.createElement("div");
    head.className = "ti-dpr-shift-qty-pop__head";
    head.innerHTML = "<span>Shift</span><span>Planned</span><span>Produced</span>";
    pop.appendChild(head);

    const totalEl = document.createElement("div");
    totalEl.className = "ti-dpr-shift-qty-pop__total";

    const refreshTotalsUi = () => {
      syncRowQtyTotals(pendingRows[idx]);
      const r = pendingRows[idx];
      totalEl.textContent = `Total ${formatCellNumber(r.producedQty)} / ${formatCellNumber(r.plannedQty)} · ${formatProducedPercent(r.plannedQty, r.producedQty)}`;
      const tip = shiftQtyBreakdownTitle(r);
      tr.querySelectorAll("[data-shift-qty-total]").forEach((el) => {
        if (el.dataset.shiftQtyTotal === "planned") {
          el.textContent = formatCellNumber(r.plannedQty);
        } else if (el.dataset.shiftQtyTotal === "produced") {
          el.textContent = formatCellNumber(r.producedQty);
        }
        el.title = tip;
      });
      refreshRowPctCell(tr, r);
      syncBreakdownButton(tr, r);
      updateKpiStrip();
    };

    codes.forEach((code) => {
      const q = getShiftQty(row, code);
      const line = document.createElement("div");
      line.className = "ti-dpr-shift-qty-pop__line";
      const lab = document.createElement("span");
      lab.className = "ti-dpr-shift-qty-lab";
      lab.textContent = shiftShortLabel(code);
      lab.title = shiftOptionLabel(code);

      const pInp = document.createElement("input");
      pInp.type = "number";
      pInp.step = "any";
      pInp.className = "ti-dpr-input-num dpr-input-num";
      pInp.setAttribute("aria-label", `${shiftShortLabel(code)} planned`);
      pInp.value = q.plannedQty == null ? "" : String(q.plannedQty);
      pInp.addEventListener("input", () => {
        setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(pInp));
        refreshTotalsUi();
        scheduleRefreshDerived(idx);
      });
      pInp.addEventListener("change", async () => {
        setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(pInp));
        await autoSaveReadyRow(idx, dateVal);
      });

      const qInp = document.createElement("input");
      qInp.type = "number";
      qInp.step = "any";
      qInp.className = "ti-dpr-input-num dpr-input-num";
      qInp.setAttribute("aria-label", `${shiftShortLabel(code)} produced`);
      qInp.value = q.producedQty == null ? "" : String(q.producedQty);
      qInp.addEventListener("input", () => {
        setShiftQtyField(pendingRows[idx], code, "producedQty", readNumInput(qInp));
        refreshTotalsUi();
      });
      qInp.addEventListener("change", () => scheduleRowAutoSave(pendingRows[idx], dateVal, 120));

      line.appendChild(lab);
      line.appendChild(pInp);
      line.appendChild(qInp);
      pop.appendChild(line);
    });
    pop.appendChild(totalEl);
    refreshTotalsUi();

    document.body.appendChild(pop);
    shiftQtyPop = pop;
    anchor.classList.add("is-open");
    anchor.setAttribute("aria-expanded", "true");

    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const pad = 8;
      const width = Math.max(280, pop.offsetWidth || 280);
      let left = rect.left;
      let top = rect.bottom + 6;
      if (left + width > window.innerWidth - pad) left = window.innerWidth - width - pad;
      if (left < pad) left = pad;
      if (top + pop.offsetHeight > window.innerHeight - pad) {
        top = Math.max(pad, rect.top - pop.offsetHeight - 6);
      }
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    };
    place();
    requestAnimationFrame(place);

    if (!shiftQtyPopDocBound) {
      shiftQtyPopDocBound = true;
      document.addEventListener("mousedown", (ev) => {
        if (!shiftQtyPop) return;
        if (shiftQtyPop.contains(ev.target)) return;
        if (ev.target.closest?.(".ti-dpr-shift-qty-trigger")) return;
        closeShiftQtyPopover();
      });
      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") closeShiftQtyPopover();
      });
      window.addEventListener("scroll", () => closeShiftQtyPopover(), true);
      window.addEventListener("resize", () => closeShiftQtyPopover());
    }
  }

  function buildShiftQtyTotalCell(kind, row, idx, dateVal, editable, tr) {
    const wrap = document.createElement("div");
    wrap.className = "ti-dpr-shift-qty-summary";
    const tip = shiftQtyBreakdownTitle(row);
    const value = kind === "planned" ? row.plannedQty : row.producedQty;

    if (!editable) {
      const text = document.createElement("span");
      text.dataset.shiftQtyTotal = kind;
      text.textContent = formatCellNumber(value);
      text.title = tip;
      wrap.appendChild(text);
      return wrap;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ti-dpr-shift-qty-trigger";
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.title = tip || "Edit quantity by shift";
    const num = document.createElement("span");
    num.className = "ti-dpr-shift-qty-trigger__num";
    num.dataset.shiftQtyTotal = kind;
    num.textContent = formatCellNumber(value);
    const meta = document.createElement("span");
    meta.className = "ti-dpr-shift-qty-trigger__meta";
    meta.textContent = `${rowShiftCodes(row).length} shifts`;
    btn.appendChild(num);
    btn.appendChild(meta);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (btn.classList.contains("is-open")) {
        closeShiftQtyPopover();
        return;
      }
      openShiftQtyPopover(btn, pendingRows[idx], idx, dateVal, tr);
    });
    wrap.appendChild(btn);
    return wrap;
  }

  /**
   * Fill planned + produced table cells.
   * One shift → single inputs; multi → totals + by-shift popover (keeps row height).
   */
  function fillPlannedProducedCells(plannedCell, producedCell, row, idx, dateVal, editable, tr) {
    normalizeRowShifts(row);
    const codes = rowShiftCodes(row);
    plannedCell.replaceChildren();
    producedCell.replaceChildren();

    if (codes.length <= 1) {
      const code = codes[0] || "1";
      const q = getShiftQty(row, code);
      if (editable) {
        const pInp = document.createElement("input");
        pInp.type = "number";
        pInp.step = "any";
        pInp.className = "ti-dpr-input-num dpr-input-num";
        pInp.value = q.plannedQty == null ? "" : String(q.plannedQty);
        pInp.addEventListener("input", () => {
          setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(pInp));
          refreshRowPctCell(tr, pendingRows[idx]);
          updateKpiStrip();
          scheduleRefreshDerived(idx);
        });
        pInp.addEventListener("change", async () => {
          setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(pInp));
          await autoSaveReadyRow(idx, dateVal);
        });
        plannedCell.appendChild(pInp);

        const qInp = document.createElement("input");
        qInp.type = "number";
        qInp.step = "any";
        qInp.className = "ti-dpr-input-num dpr-input-num";
        qInp.value = q.producedQty == null ? "" : String(q.producedQty);
        qInp.addEventListener("input", () => {
          setShiftQtyField(pendingRows[idx], code, "producedQty", readNumInput(qInp));
          refreshRowPctCell(tr, pendingRows[idx]);
          syncBreakdownButton(tr, pendingRows[idx]);
          updateKpiStrip();
        });
        qInp.addEventListener("change", () => scheduleRowAutoSave(pendingRows[idx], dateVal, 120));
        producedCell.appendChild(qInp);
      } else {
        plannedCell.textContent = formatCellNumber(q.plannedQty);
        producedCell.textContent = formatCellNumber(q.producedQty);
      }
      return;
    }

    plannedCell.appendChild(buildShiftQtyTotalCell("planned", row, idx, dateVal, editable, tr));
    producedCell.appendChild(buildShiftQtyTotalCell("produced", row, idx, dateVal, editable, tr));
  }

  /** Phone / sheet: single pair or per-shift mini-grid. */
  function paintShiftQtySheetHost(host, row, opts = {}) {
    if (!host) return;
    const editable = opts.editable !== false;
    const onChange = typeof opts.onChange === "function" ? opts.onChange : null;
    normalizeRowShifts(row);
    const codes = rowShiftCodes(row);
    host.replaceChildren();
    host.hidden = false;

    if (codes.length <= 1) {
      host.className = "ti-dpr-shift-qty-sheet is-single m-nl-qty";
      const code = codes[0] || "1";
      const q = getShiftQty(row, code);
      const box = document.createElement("div");
      box.className = "m-nl-metrics";
      const makeQty = (field, id, label, caption, value, tone) => {
        const block = document.createElement("div");
        block.className = "m-nl-metric" + (tone ? ` m-nl-metric--${tone}` : "");
        const head = document.createElement("div");
        head.className = "m-nl-metric-head";
        const lab = document.createElement("span");
        lab.className = "m-nl-label";
        lab.textContent = label;
        const cap = document.createElement("span");
        cap.className = "m-nl-caption" + (tone === "produced" ? " m-nl-caption--ok" : "");
        cap.textContent = caption;
        head.append(lab, cap);
        const inp = document.createElement("input");
        inp.className = "ti-input";
        inp.type = "number";
        inp.inputMode = "decimal";
        inp.step = "any";
        inp.min = "0";
        inp.placeholder = "0";
        inp.dataset.shiftCode = code;
        inp.dataset.qtyField = field;
        inp.id = id;
        inp.value = value == null ? "" : String(value);
        inp.disabled = !editable;
        block.appendChild(head);
        if (editable) {
          inp.addEventListener("input", () => {
            setShiftQtyField(row, code, field, readNumInput(inp));
            if (onChange) onChange();
          });
          block.appendChild(makeStepper(inp, (delta) => {
            const cur = Number(inp.value);
            const base = Number.isFinite(cur) ? cur : 0;
            inp.value = String(Math.max(0, base + delta));
            inp.dispatchEvent(new Event("input", { bubbles: true }));
          }, true));
        } else {
          block.appendChild(inp);
        }
        return block;
      };
      box.appendChild(makeQty("plannedQty", "dprLinePlanned", "Planned", "Target units", q.plannedQty, ""));
      box.appendChild(makeQty("producedQty", "dprLineProduced", "Produced", "Actual completed", q.producedQty, "produced"));
      host.appendChild(box);
      return;
    }

    host.className = "ti-dpr-shift-qty-sheet is-multi";
    const head = document.createElement("div");
    head.className = "ti-dpr-shift-qty-sheet__head";
    head.innerHTML = "<span></span><span>Planned</span><span>Produced</span>";
    host.appendChild(head);
    codes.forEach((code) => {
      const q = getShiftQty(row, code);
      const line = document.createElement("div");
      line.className = "ti-dpr-shift-qty-sheet__line";
      const lab = document.createElement("span");
      lab.className = "ti-dpr-shift-qty-lab";
      lab.textContent = shiftShortLabel(code);
      lab.title = shiftOptionLabel(code);
      const pInp = document.createElement("input");
      pInp.className = "ti-input";
      pInp.type = "number";
      pInp.inputMode = "decimal";
      pInp.step = "any";
      pInp.min = "0";
      pInp.placeholder = "0";
      pInp.dataset.shiftCode = code;
      pInp.dataset.qtyField = "plannedQty";
      pInp.setAttribute("aria-label", `${shiftShortLabel(code)} planned`);
      pInp.value = q.plannedQty == null ? "" : String(q.plannedQty);
      pInp.disabled = !editable;
      const qInp = document.createElement("input");
      qInp.className = "ti-input";
      qInp.type = "number";
      qInp.inputMode = "decimal";
      qInp.step = "any";
      qInp.min = "0";
      qInp.placeholder = "0";
      qInp.dataset.shiftCode = code;
      qInp.dataset.qtyField = "producedQty";
      qInp.setAttribute("aria-label", `${shiftShortLabel(code)} produced`);
      qInp.value = q.producedQty == null ? "" : String(q.producedQty);
      qInp.disabled = !editable;
      if (editable) {
        pInp.addEventListener("input", () => {
          setShiftQtyField(row, code, "plannedQty", readNumInput(pInp));
          if (onChange) onChange();
        });
        qInp.addEventListener("input", () => {
          setShiftQtyField(row, code, "producedQty", readNumInput(qInp));
          if (onChange) onChange();
        });
      }
      line.appendChild(lab);
      if (editable) {
        const bumpInp = (inp, field) => (delta) => {
          const cur = Number(inp.value);
          const base = Number.isFinite(cur) ? cur : 0;
          inp.value = String(Math.max(0, base + delta));
          inp.dispatchEvent(new Event("input", { bubbles: true }));
        };
        line.appendChild(makeStepper(pInp, bumpInp(pInp, "plannedQty"), true));
        line.appendChild(makeStepper(qInp, bumpInp(qInp, "producedQty"), true));
      } else {
        line.appendChild(pInp);
        line.appendChild(qInp);
      }
      host.appendChild(line);
    });
    const tot = document.createElement("p");
    tot.className = "m-sheet__hint ti-dpr-shift-qty-total";
    tot.textContent = `Total ${formatCellNumber(row.producedQty)} / ${formatCellNumber(row.plannedQty)} · ${formatProducedPercent(row.plannedQty, row.producedQty)}`;
    host.appendChild(tot);
  }

  function readShiftQtySheetHost(host, row) {
    if (!host || !row) return;
    host.querySelectorAll("input[data-shift-code][data-qty-field]").forEach((inp) => {
      const code = inp.getAttribute("data-shift-code");
      const field = inp.getAttribute("data-qty-field");
      if (!code || !field) return;
      setShiftQtyField(row, code, field, readNumInput(inp));
    });
    syncRowQtyTotals(row);
  }

  function paintShiftFilter() {
    const root = document.getElementById("dpr-shift-filter");
    if (!root) return;
    const editMode = isDprEditMode();
    root.hidden = false;
    root.style.display = "";
    root.classList.toggle("ti-dpr-shift-filter--edit", editMode);
    const allOn = !editMode && (allShiftsSelected() || shiftFilterCodes.size === 0);
    root.querySelectorAll("[data-shift]").forEach((btn) => {
      const code = btn.getAttribute("data-shift");
      if (code === "all") {
        btn.hidden = editMode;
        btn.style.display = editMode ? "none" : "";
        const on = allOn;
        btn.classList.toggle("is-on", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
        return;
      }
      const on = editMode
        ? shiftFilterCodes.has(code)
        : allOn || shiftFilterCodes.has(code);
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  /** Edit: single-shift editor rows. Readonly/fullscreen: one exploded line per shift. */
  function syncPendingRowsForMode() {
    const dateVal = document.getElementById("dpr-date")?.value || "";
    const editable = applyEditabilityForDate(dateVal);
    if (editable) {
      const source = rawDprRows.length ? rawDprRows : pendingRows;
      pendingRows = buildEditorRowsForShift(source, seedShiftCode());
    } else {
      // Never fall back to editor placeholder rows in read-only.
      pendingRows = explodeShiftSiblingRows(rawDprRows);
    }
    sortPendingRowsByMachine();
  }

  async function applyShiftFilterChange(opts = {}) {
    const dateVal = document.getElementById("dpr-date")?.value || "";
    const editable = applyEditabilityForDate(dateVal);
    if (editable) {
      // Caller should flush the *previous* shift before mutating shiftFilterCodes.
      if (!opts.skipFlush) await flushSnapshotBeforeViewChange();
      pendingRows = buildEditorRowsForShift(rawDprRows, activeEditShift());
      sortPendingRowsByMachine();
    }
    paintShiftFilter();
    render();
  }

  const SORTABLE_COLS = new Set([
    "machine",
    "machine_status",
    "overtime",
    "shift",
    "operator",
    "part_no",
    "part_name",
    "planned_qty",
    "produced_qty",
    "production_entry_qty",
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
    "machine_status",
    "overtime",
    "operator",
    "shift",
    "qr",
    "part_no",
    "part_name",
    "produced_qty",
    "production_entry_qty",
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

  /** Keep Shift immediately after Operator (default adjacency). */
  function placeShiftBesideOperator(order) {
    const list = (Array.isArray(order) ? order : [])
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .filter((c) => c !== "shift");
    const opIdx = list.indexOf("operator");
    if (opIdx < 0) {
      list.push("shift");
      return list;
    }
    list.splice(opIdx + 1, 0, "shift");
    return list;
  }

  let dprLayout = {
    order: [...DPR_DEFAULT_COL_ORDER],
    pinnedLeft: [],
    widths: {},
    shiftBesideOperatorV3: true,
    overtimeInlineV2: true,
    productionEntryColV1: true,
  };
  const DPR_MIN_COL_WIDTHS = { shift: 72, overtime: 196 };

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
      const next = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
      window.location.replace(`/login?next=${next}`);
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
    qrPreview: (machineId) =>
      apiFetch(`${BASE}/dpr/qr-preview?${qs({ machineId })}`),
    qrCreate: (payload) =>
      apiFetch(`${BASE}/dpr/qr-create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload || {}),
      }),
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

  function openDprWarningModal(message, title) {
    const modal = document.getElementById("dpr-warning-modal");
    const messageEl = document.getElementById("dpr-warning-modal-message");
    const titleEl = document.getElementById("dpr-warning-modal-title");
    if (!modal || !messageEl) {
      notify(message || "Selection blocked", true);
      return;
    }
    if (titleEl) titleEl.textContent = title || "Selection blocked";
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
      if (typeof res.canGenerate === "boolean") {
        canGenerateMachineQr = res.canGenerate;
      } else {
        canGenerateMachineQr =
          String(window.CURRENT_USER?.login || "").trim().toLowerCase() === "vivaan";
      }
    } catch (e) {
      console.warn(e);
      qrByMachine = new Map();
    }
  }

  function closeQrGenerateModal() {
    const modal = document.getElementById("dpr-qr-generate-modal");
    if (modal) modal.classList.add("dpr-hidden");
    qrGenerateMachineId = "";
  }

  async function openQrGenerateModal(machineId) {
    const mid = String(machineId || "").trim();
    if (!mid || !canGenerateMachineQr) return;
    const modal = document.getElementById("dpr-qr-generate-modal");
    const title = document.getElementById("dpr-qr-generate-title");
    const input = document.getElementById("dpr-qr-generate-url");
    if (!modal || !input) return;
    try {
      setStatus("Loading QR preview…");
      const preview = await Api.qrPreview(mid);
      qrGenerateMachineId = mid;
      if (title) {
        title.textContent = `Generate QR — ${preview.machineLabel || mid}`;
      }
      input.value = preview.scanUrl || "";
      modal.classList.remove("dpr-hidden");
      input.focus();
      input.select();
      setStatus("");
    } catch (e) {
      console.error(e);
      setStatus(e.message || "Could not preview machine QR", true);
    }
  }

  async function confirmQrGenerate() {
    const mid = String(qrGenerateMachineId || "").trim();
    const input = document.getElementById("dpr-qr-generate-url");
    const confirmBtn = document.getElementById("dpr-qr-generate-confirm");
    if (!mid || !input) return;
    const scanUrl = String(input.value || "").trim();
    if (!scanUrl) {
      setStatus("Scan URL is required", true);
      return;
    }
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      setStatus("Generating machine QR…");
      const created = await Api.qrCreate({ machineId: mid, scanUrl });
      qrByMachine.set(String(created.machineId), {
        machineId: created.machineId,
        machineLabel: created.machineLabel,
        pngUrl: created.pngUrl,
        scanUrl: created.scanUrl,
        qrToken: created.qrToken,
      });
      closeQrGenerateModal();
      render();
      openQrModal(qrByMachine.get(String(created.machineId)));
      setStatus(`QR created for ${created.machineLabel || created.machineId}.`);
    } catch (e) {
      console.error(e);
      setStatus(e.message || "Could not generate machine QR", true);
    } finally {
      if (confirmBtn) confirmBtn.disabled = false;
    }
  }

  function fillQrCell(qrCell, machineId) {
    const mid = String(machineId || "").trim();
    qrCell.replaceChildren();
    if (!mid) {
      qrCell.textContent = "—";
      return;
    }
    const qinfo = qrByMachine.get(mid);
    if (qinfo) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ti-btn ti-btn-outline ti-btn-xs dpr-qr-cell-btn";
      btn.textContent = "Show";
      btn.title = "Show machine QR code";
      btn.addEventListener("click", () => openQrModal(qinfo));
      qrCell.appendChild(btn);
      return;
    }
    if (canGenerateMachineQr) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ti-btn ti-btn-outline ti-btn-xs dpr-qr-cell-btn";
      btn.textContent = "Generate";
      btn.title = "Generate machine QR code";
      btn.addEventListener("click", () => {
        openQrGenerateModal(mid).catch((e) => {
          console.error(e);
          setStatus(e.message || "Could not open QR generator", true);
        });
      });
      qrCell.appendChild(btn);
      return;
    }
    qrCell.textContent = "—";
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

  function parseOperatorInt(raw) {
    const s = String(raw ?? "").trim();
    if (s === "") return null;
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    return Math.round(n);
  }

  function formatOperatorInt(value) {
    if (value === null || value === undefined || value === "") return "—";
    const n = Number(value);
    if (!Number.isFinite(n)) return "—";
    return Math.round(n).toLocaleString("en-IN");
  }

  function readSnapshotInputs() {
    const bottleneck = document.getElementById("dpr-board-bottleneck-input")?.value ?? "";
    return {
      operatorPlanned: parseOperatorInt(document.getElementById("dpr-op-planned-input")?.value),
      operatorActual: parseOperatorInt(document.getElementById("dpr-op-actual-input")?.value),
      bottleneckPending: bottleneck,
    };
  }

  /** Keep monthlyKpi in sync with live inputs so fullscreen/read views stay current. */
  function syncMonthlyKpiFromSnapshotInputs() {
    const snap = readSnapshotInputs();
    if (!monthlyKpi || typeof monthlyKpi !== "object") {
      monthlyKpi = {};
    }
    const code = activeEditShift();
    const byShift = ensureSnapshotsByShift();
    byShift[code] = {
      operatorPlanned: snap.operatorPlanned,
      operatorActual: snap.operatorActual,
      bottleneckPending: snap.bottleneckPending,
    };
    if (code === "G") {
      monthlyKpi.operatorPlanned = snap.operatorPlanned;
      monthlyKpi.operatorActual = snap.operatorActual;
      monthlyKpi.bottleneckPending = snap.bottleneckPending;
    }
    return snap;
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
        syncMonthlyKpiFromSnapshotInputs();
        if (!window.DPR_EDIT_ALLOWED || dprFullscreenMode) return;
        if (snapshotSaveTimer) clearTimeout(snapshotSaveTimer);
        snapshotSaveTimer = setTimeout(() => {
          saveSnapshot().catch(() => {});
        }, 300);
      };
      const opPlanned = document.getElementById("dpr-op-planned-input");
      const opActual = document.getElementById("dpr-op-actual-input");
      const bIn = document.getElementById("dpr-board-bottleneck-input");
      if (opPlanned) opPlanned.addEventListener("input", scheduleSave);
      if (opActual) opActual.addEventListener("input", scheduleSave);
      if (bIn) bIn.addEventListener("input", scheduleSave);
    }
  }

  async function saveSnapshot(opts = {}) {
    const force = !!opts.force;
    if (!window.DPR_EDIT_ALLOWED) return;
    if (dprFullscreenMode && !force) return;
    const reviewDate = document.getElementById("dpr-date")?.value || "";
    if (!reviewDate) return;
    const snap = syncMonthlyKpiFromSnapshotInputs();
    const shiftCode = activeEditShift();
    try {
      await Api.saveSnapshot({
        reviewDate,
        shiftCode,
        operatorPlanned: snap.operatorPlanned,
        operatorActual: snap.operatorActual,
        bottleneckPending: snap.bottleneckPending,
      });
    } catch (e) {
      setStatus(e.message || "Snapshot save failed", true);
    }
  }

  /** Flush pending snapshot edits before leaving edit view (e.g. fullscreen). */
  async function flushSnapshotBeforeViewChange() {
    if (!window.DPR_EDIT_ALLOWED) return;
    if (snapshotSaveTimer) {
      clearTimeout(snapshotSaveTimer);
      snapshotSaveTimer = null;
    }
    syncMonthlyKpiFromSnapshotInputs();
    await saveSnapshot({ force: true });
  }

  function computeByShiftFromPending() {
    const packed = {};
    SHIFT_OPTIONS.forEach((s) => {
      packed[s.code] = { planned: 0, produced: 0, lines: 0 };
    });
    const bump = (code, plannedQty, producedQty) => {
      if (!packed[code]) return;
      packed[code].planned += Number(plannedQty || 0);
      packed[code].produced +=
        producedQty === null || producedQty === undefined ? 0 : Number(producedQty);
      packed[code].lines += 1;
    };
    if (isDprEditMode()) {
      const active = activeEditShift();
      // Other shifts from last full-day load; active shift from live editor rows.
      rawDprRows.forEach((row) => {
        const code = shiftOf(row);
        if (code === active) return;
        bump(code, row.plannedQty, row.producedQty);
      });
      pendingRows.forEach((row) => {
        const q = getShiftQty(row, active);
        if (
          !row.id &&
          !String(row.partNo || "").trim() &&
          (q.plannedQty == null || q.plannedQty === "")
        ) {
          return;
        }
        bump(active, q.plannedQty, q.producedQty);
      });
      return packed;
    }
    pendingRows.forEach((row) => {
      const codes = rowShiftCodes(row);
      if (!codes.length) return;
      codes.forEach((code) => {
        const q = getShiftQty(row, code);
        bump(code, q.plannedQty, q.producedQty);
      });
    });
    return packed;
  }

  function paintShiftBreakdown() {
    // Prefer live grid totals so chips match while editing; fall back to summary.
    const localByShift = computeByShiftFromPending();
    const localHasData = SHIFT_OPTIONS.some((s) => {
      const b = localByShift[s.code] || {};
      return Number(b.planned || 0) > 0 || Number(b.produced || 0) > 0 || Number(b.lines || 0) > 0;
    });
    const apiByShift = monthlyKpi && monthlyKpi.byShift ? monthlyKpi.byShift : {};
    const byShift = localHasData ? localByShift : apiByShift;
    const selected = new Set(selectedShiftCodesForKpi());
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
        chip.className =
          "ti-dpr-shift-stat" + (selected.has(s.code) ? " is-selected" : " is-dim");
        chip.title = `${shiftOptionLabel(s.code)} · produced ${formatKpiQty(produced)} / planned ${formatKpiQty(planned)} · ${formatProducedPercent(planned, produced)}`;
        const head = document.createElement("div");
        head.className = "ti-dpr-shift-stat__head";
        const label = document.createElement("span");
        label.className = "ti-dpr-shift-stat__label";
        label.textContent = shiftShortLabel(s.code);
        const pctEl = document.createElement("span");
        pctEl.className = "ti-dpr-shift-stat__pct";
        pctEl.textContent = pct == null ? "—" : formatPercentValue(pct);
        if (pct != null) {
          pctEl.classList.toggle("dpr-kpi-value--pct-low", pct < 70);
          pctEl.classList.toggle("dpr-kpi-value--pct-good", pct >= 70);
        }
        head.appendChild(label);
        head.appendChild(pctEl);
        const nums = document.createElement("span");
        nums.className = "ti-dpr-shift-stat__nums";
        const value = document.createElement("span");
        value.className = "ti-dpr-shift-stat__value";
        value.textContent = `${formatKpiQty(produced)}/${formatKpiQty(planned)}`;
        nums.appendChild(value);
        chip.appendChild(head);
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
    const plannedMachines = new Set();
    const plannedParts = new Set();
    pendingRows.forEach((row) => {
      if (!rowInShiftFilter(row)) return;
      const codes = rowShiftCodes(row).filter((c) =>
        allShiftsSelected() || shiftFilterCodes.size === 0
          ? true
          : shiftFilterCodes.has(c)
      );
      codes.forEach((code) => {
        const q = getShiftQty(row, code);
        dailyPlanned += Number(q.plannedQty || 0);
        const pq = q.producedQty;
        dailyProduced += pq === null || pq === undefined ? 0 : Number(pq);
        if (Number(q.plannedQty || 0) > 0 && row.machineId) {
          plannedMachines.add(String(row.machineId));
        }
        const partNo = String(row.partNo || "").trim();
        if (Number(q.plannedQty || 0) > 0 && partNo) {
          plannedParts.add(partNo.toLowerCase());
        }
      });
    });

    const setText = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    setText("dpr-kpi-daily-planned", formatKpiQty(dailyPlanned));
    setText("dpr-kpi-daily-produced", formatKpiQty(dailyProduced));
    const dailyProducedPct = dailyPlanned > 0 ? (100 * dailyProduced) / dailyPlanned : null;
    setKpiProducedPctEl("dpr-kpi-daily-produced-pct", dailyProducedPct);
    const dailyBar = document.getElementById("dpr-kpi-daily-bar");
    if (dailyBar) {
      const width = dailyProducedPct == null ? 0 : Math.max(0, Math.min(100, dailyProducedPct));
      dailyBar.style.width = `${width}%`;
    }
    paintShiftBreakdown();

    if (monthlyKpi && typeof monthlyKpi === "object") {
      ensureSnapshotsByShift();
      const qtyFmt = hubPhone() ? formatKpiQtyPhone : formatKpiQty;
      setText("dpr-kpi-monthly-planned", qtyFmt(monthlyKpi.monthlyPlanned));
      setText("dpr-kpi-monthly-produced", qtyFmt(monthlyKpi.monthlyProduced));
      setText("dpr-kpi-monthly-actual-produced", qtyFmt(monthlyKpi.monthlyActualProduced));
      setText("dpr-kpi-monthly-excess", qtyFmt(monthlyKpi.monthlyExcessProduction));
      const monthlyPlanned = Number(monthlyKpi.monthlyPlanned) || 0;
      const monthlyActual = Number(monthlyKpi.monthlyActualProduced) || 0;
      const monthlyExcess = Number(monthlyKpi.monthlyExcessProduction) || 0;
      const monthlyActualPct =
        monthlyPlanned > 0 ? (100 * monthlyActual) / monthlyPlanned : null;
      const monthlyExcessPct =
        monthlyPlanned > 0 ? (100 * monthlyExcess) / monthlyPlanned : null;
      setText("dpr-kpi-monthly-actual-pct", formatPercentValue(monthlyActualPct, { round: true }));
      setText("dpr-kpi-monthly-excess-pct", formatPercentValue(monthlyExcessPct, { round: true }));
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

      const editMode = isDprEditMode();
      const floorCodes = editMode ? [activeEditShift()] : selectedShiftCodesForKpi();
      const floor = editMode
        ? snapshotEntryForShift(activeEditShift())
        : combineFloorForShifts(floorCodes);
      const opPlannedText = formatOperatorInt(floor.operatorPlanned);
      const opActualText = formatOperatorInt(floor.operatorActual);
      setSnapshotValue("dpr-operators-read", `${opPlannedText} / ${opActualText}`);
      const opPlannedInput = document.getElementById("dpr-op-planned-input");
      const opActualInput = document.getElementById("dpr-op-actual-input");
      if (editMode) {
        if (opPlannedInput && document.activeElement !== opPlannedInput) {
          opPlannedInput.value =
            floor.operatorPlanned === null || floor.operatorPlanned === undefined
              ? ""
              : String(Math.round(Number(floor.operatorPlanned)));
        }
        if (opActualInput && document.activeElement !== opActualInput) {
          opActualInput.value =
            floor.operatorActual === null || floor.operatorActual === undefined
              ? ""
              : String(Math.round(Number(floor.operatorActual)));
        }
      }
      const totalMachines = Number(monthlyKpi.totalMachines ?? 0);
      setSnapshotValue(
        "dpr-machines-read",
        `${formatCellNumber(plannedMachines.size)} / ${formatCellNumber(totalMachines)}`,
      );
      setSnapshotValue("dpr-parts-read", formatCellNumber(plannedParts.size));
      setSnapshotValue(
        "dpr-tools-breakdown-read",
        formatCellNumber(toolDownsForShifts(floorCodes)),
      );
      setSnapshotValue("dpr-board-last-planned", formatKpiQty(monthlyKpi.lastDayPlanned));
      setSnapshotValue("dpr-board-last-produced", formatKpiQty(monthlyKpi.lastDayProduced));
      setKpiProducedPctEl("dpr-board-last-achievement", monthlyKpi.lastDayAchievementPct);
      const bottleneckText = String(floor.bottleneckPending || "").trim();
      renderBottleneckGrid(bottleneckText);
      const bottleneckInput = document.getElementById("dpr-board-bottleneck-input");
      if (editMode && bottleneckInput && document.activeElement !== bottleneckInput) {
        const editSnap = snapshotEntryForShift(activeEditShift());
        bottleneckInput.value = String(editSnap.bottleneckPending || "");
      }
    } else {
      setText("dpr-kpi-monthly-planned", "—");
      setText("dpr-kpi-monthly-produced", "—");
      setText("dpr-kpi-monthly-actual-produced", "—");
      setText("dpr-kpi-monthly-excess", "—");
      setText("dpr-kpi-monthly-actual-pct", "—");
      setText("dpr-kpi-monthly-excess-pct", "—");
      setSnapshotValue("dpr-operators-read", "—");
      setSnapshotValue("dpr-machines-read", "—");
      setSnapshotValue("dpr-parts-read", "—");
      setSnapshotValue("dpr-tools-breakdown-read", "—");
      setSnapshotValue("dpr-board-last-planned", "—");
      setSnapshotValue("dpr-board-last-produced", "—");
      setKpiProducedPctEl("dpr-board-last-achievement", null);
      renderBottleneckGrid("");
    }

    const sumEl = document.getElementById("dpr-table-summary");
    if (sumEl) {
      const n = pendingRows.filter((r) => rowInShiftFilter(r)).length;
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

  async function toggleDprFullscreen(nextMode) {
    const entering = !!nextMode;
    if (entering && !dprFullscreenMode) {
      // Capture live inputs into monthlyKpi + server before read-only UI takes over.
      await flushSnapshotBeforeViewChange();
    }
    dprFullscreenMode = entering;
    if (!entering && window.DPR_EDIT_ALLOWED) {
      // Collapse multi-select back to a single edit shift.
      const live = shiftOf({ shiftCode: currentShiftCode });
      if (shiftFilterCodes.has(live)) {
        shiftFilterCodes = new Set([live]);
      } else {
        const first = ALL_SHIFT_CODES.find((c) => shiftFilterCodes.has(c));
        shiftFilterCodes = new Set([first || live || "G"]);
      }
    }
    applyDprFullscreenState();
    paintShiftFilter();
    render();
  }

  function applyEditabilityForDate(dateVal) {
    const addBtn = document.getElementById("dpr-add-row");
    const canEdit =
      !!window.DPR_EDIT_ALLOWED && !isBackdated(dateVal) && !dprFullscreenMode;
    if (addBtn) addBtn.style.display = canEdit ? "" : "none";
    const th = document.getElementById("dpr-th-actions");
    if (th) th.classList.toggle("dpr-layout-hidden", !canEdit);
    const shiftTh = document.querySelector('#dpr-table thead th[data-col-name="shift"]');
    if (shiftTh) shiftTh.classList.toggle("dpr-layout-hidden", canEdit);
    document.body.classList.toggle("dpr-edit-hide-shift-col", canEdit);
    paintShiftFilter();
    return canEdit;
  }

  function exactPartRecord(partNo) {
    const keyLc = String(partNo || "").trim().toLowerCase();
    if (!keyLc) return null;
    return parts.find((x) => String(x.part_no || "").trim().toLowerCase() === keyLc) || null;
  }

  function partNameFor(partNo) {
    const p = exactPartRecord(partNo);
    return p ? String(p.part_name || "").trim() : "";
  }

  function ensurePartDatalist() {
    // Native <datalist> is unused: Android WebView never shows it.
    document.getElementById(DPR_PARTS_DATALIST_ID)?.remove();
  }

  function bindDprPartSuggest(inp) {
    if (!inp || !window.PhoneUI?.bindTextSuggest) return;
    PhoneUI.bindTextSuggest(inp, () => parts || [], { ariaLabel: "Part suggestions" });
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
      let layoutDirty = false;
      // One-shot repairs: Shift drifted to the end after edit→fullscreen layout saves.
      if (!parsed.shiftBesideOperatorV3) {
        dprLayout.order = placeShiftBesideOperator(dprLayout.order);
        dprLayout.shiftBesideOperatorV3 = true;
        layoutDirty = true;
      } else {
        dprLayout.shiftBesideOperatorV3 = true;
      }
      // Ensure OT column is wide enough for checkbox + times on one row.
      if (!parsed.overtimeInlineV2) {
        if (
          dprLayout.widths.overtime == null ||
          Number(dprLayout.widths.overtime) < DPR_MIN_COL_WIDTHS.overtime
        ) {
          dprLayout.widths.overtime = DPR_MIN_COL_WIDTHS.overtime;
        }
        dprLayout.overtimeInlineV2 = true;
        layoutDirty = true;
      } else {
        dprLayout.overtimeInlineV2 = true;
      }
      // Insert Production Entry beside Produced Qty for older saved layouts.
      if (!parsed.productionEntryColV1) {
        if (!dprLayout.order.includes("production_entry_qty")) {
          const prodIdx = dprLayout.order.indexOf("produced_qty");
          if (prodIdx >= 0) {
            dprLayout.order.splice(prodIdx + 1, 0, "production_entry_qty");
          } else {
            dprLayout.order.push("production_entry_qty");
          }
        }
        dprLayout.productionEntryColV1 = true;
        layoutDirty = true;
      } else {
        dprLayout.productionEntryColV1 = true;
      }
      if (layoutDirty) saveDprLayout();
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
      shiftBesideOperatorV3: true,
      overtimeInlineV2: true,
      productionEntryColV1: true,
    };
    saveDprLayout();
    applyDprColumnLayout(editable);
    wireDprHeaderControls(editable);
    wireDprColumnSort(editable);
  }

  function saveDprLayout() {
    try {
      window.localStorage.setItem(
        DPR_LAYOUT_STORAGE_KEY,
        JSON.stringify({
          order: dprLayout.order,
          pinnedLeft: dprLayout.pinnedLeft,
          widths: dprLayout.widths,
          shiftBesideOperatorV3: !!dprLayout.shiftBesideOperatorV3,
          overtimeInlineV2: !!dprLayout.overtimeInlineV2,
          productionEntryColV1: !!dprLayout.productionEntryColV1,
        })
      );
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
      const ap = String(a.partNo || "").trim().toLowerCase();
      const bp = String(b.partNo || "").trim().toLowerCase();
      if (ap !== bp) return ap.localeCompare(bp);
      const as = ALL_SHIFT_CODES.indexOf(shiftOf(a));
      const bs = ALL_SHIFT_CODES.indexOf(shiftOf(b));
      if (as !== bs) return as - bs;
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
      case "machine_status":
        return String(normalizeMachineStatus(row.machineStatus) || "").toLowerCase();
      case "overtime":
        return rowHasOt(row) ? `1|${row.otFrom || ""}|${row.otTo || ""}` : "0";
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
      case "production_entry_qty": {
        const pe = row.productionEntryQty;
        return pe === null || pe === undefined || pe === "" ? -Infinity : Number(pe);
      }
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

    const order = Array.isArray(dprLayout.order) ? dprLayout.order : [];
    const pinnedNames = order.filter((c) => dprLayout.pinnedLeft.includes(c));
    pinnedNames.forEach((name) => {
      table.querySelectorAll(`[data-col-name="${name}"]`).forEach((c) => {
        if (c.classList.contains("dpr-layout-hidden")) return;
        c.classList.add("is-pinned-left");
      });
    });
    if (pinnedNames.length) {
      const lastName = pinnedNames[pinnedNames.length - 1];
      table.querySelectorAll(`[data-col-name="${lastName}"]`).forEach((c) => {
        if (!c.classList.contains("dpr-layout-hidden")) c.classList.add("is-pinned-left-last");
      });
    }
    requestAnimationFrame(() => syncDprPinnedOffsetsFromDom(table));
  }

  function syncDprPinnedOffsetsFromDom(table) {
    if (!table) table = document.getElementById("dpr-table");
    if (!table) return;
    const headerPinned = Array.from(
      table.querySelectorAll("thead th.is-pinned-left[data-col-name]"),
    ).filter((th) => !th.classList.contains("dpr-layout-hidden"));
    // Keep pin order aligned with layout order, not raw DOM query order.
    const order = Array.isArray(dprLayout.order) ? dprLayout.order : [];
    headerPinned.sort((a, b) => {
      const ai = order.indexOf(String(a.dataset.colName || ""));
      const bi = order.indexOf(String(b.dataset.colName || ""));
      return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
    });
    let left = 0;
    headerPinned.forEach((th, i) => {
      const name = String(th.dataset.colName || "");
      const w = Math.max(0, Math.round(th.getBoundingClientRect().width || th.offsetWidth || 0));
      table.querySelectorAll(`[data-col-name="${name}"]`).forEach((c) => {
        if (c.classList.contains("dpr-layout-hidden")) return;
        c.classList.add("is-pinned-left");
        c.style.left = `${left}px`;
        c.style.zIndex = c.tagName === "TH" ? String(90 - i) : String(25 - i);
      });
      left += w;
    });
    table.querySelectorAll("[data-col-name].is-pinned-left-last").forEach((c) => {
      c.classList.remove("is-pinned-left-last");
    });
    const last = headerPinned[headerPinned.length - 1];
    if (last) {
      const name = String(last.dataset.colName || "");
      table.querySelectorAll(`[data-col-name="${name}"]`).forEach((c) => {
        if (!c.classList.contains("dpr-layout-hidden")) c.classList.add("is-pinned-left-last");
      });
    }
  }

  function applyDprColumnLayout(editable) {
    const table = document.getElementById("dpr-table");
    if (!table) return;
    const headerRow = table.querySelector("thead tr");
    if (!headerRow) return;
    const ths = Array.from(headerRow.querySelectorAll("th[data-col-name]"));
    const available = ths
      .map((th) => String(th.dataset.colName || ""))
      .filter(Boolean);

    // Never drop Shift from persisted order in edit mode — only hide it.
    // If a prior edit session stripped it, put it back beside Operator.
    if (available.includes("shift") && !dprLayout.order.includes("shift")) {
      dprLayout.order = placeShiftBesideOperator(dprLayout.order);
    }

    let order = [
      ...dprLayout.order.filter((c) => available.includes(c)),
      ...available.filter((c) => !dprLayout.order.includes(c)),
    ];
    if (!editable) order = order.filter((c) => c !== "actions");
    if (editable && available.includes("actions") && !order.includes("actions")) {
      order = ["actions", ...order.filter((c) => c !== "actions")];
    }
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

    // Edit: hide Shift visually (toolbar owns filter). Readonly/fullscreen: show it.
    table.querySelectorAll('[data-col-name="shift"]').forEach((el) => {
      el.classList.toggle("dpr-layout-hidden", !!editable);
    });
    table.querySelectorAll('[data-col-name="actions"]').forEach((el) => {
      el.classList.toggle("dpr-layout-hidden", !editable);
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
      qtyByShift: { [code]: emptyShiftQty() },
      shiftLabel: shiftOptionLabel(code),
      operatorId: null,
      operatorLabel: "",
      partNo: "",
      partName: "",
      plannedQty: null,
      producedQty: null,
      productionEntryQty: null,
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
      machineStatus: null,
      otFlag: "N",
      otFrom: null,
      otTo: null,
    };
  }

  function normalizeOtFlag(raw) {
    if (raw === true) return "Y";
    const s = String(raw || "").trim().toUpperCase();
    return s === "Y" || s === "1" || s === "TRUE" || s === "YES" || s === "ON" ? "Y" : "N";
  }

  function rowHasOt(row) {
    return normalizeOtFlag(row?.otFlag) === "Y";
  }

  function otTimeToMinutes(raw) {
    const t = normalizeOtTimeInput(raw);
    if (!t) return null;
    return Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  }

  /** When both sides are set, From must be strictly earlier than To (same day). */
  function isOtFromBeforeTo(fromRaw, toRaw) {
    const a = otTimeToMinutes(fromRaw);
    const b = otTimeToMinutes(toRaw);
    if (a == null || b == null) return true;
    return a < b;
  }

  function assertOtFromBeforeTo(fromRaw, toRaw) {
    if (isOtFromBeforeTo(fromRaw, toRaw)) return true;
    notify("OT From must be earlier than OT To", true);
    return false;
  }

  function rowOtTimesPending(row) {
    if (!rowHasOt(row)) return false;
    return !normalizeOtTimeInput(row?.otFrom) || !normalizeOtTimeInput(row?.otTo);
  }

  function setOtPendingVisual(wrap, timing, pending) {
    if (!wrap) return;
    const wasPending = wrap.classList.contains("is-pending");
    wrap.classList.toggle("is-pending", !!pending);
    timing?.classList.toggle("is-required", !!pending);
    let hint = wrap.querySelector(":scope > .ti-dpr-ot-required-hint");
    if (pending) {
      if (!hint) {
        hint = document.createElement("p");
        hint.className = "ti-dpr-ot-required-hint";
        hint.setAttribute("role", "status");
        hint.textContent = "Set times to unlock";
        hint.title = "Set OT From and To times to unlock other fields.";
        wrap.appendChild(hint);
      }
      if (!wasPending) {
        wrap.classList.remove("is-attention");
        // Retrigger entrance animation
        void wrap.offsetWidth;
        wrap.classList.add("is-attention");
        window.setTimeout(() => wrap.classList.remove("is-attention"), 900);
      }
    } else {
      hint?.remove();
      wrap.classList.remove("is-attention");
    }
  }

  function applyRowOtPendingLock(tr, pending) {
    if (!tr) return;
    tr.classList.toggle("is-ot-pending", !!pending);
    tr.querySelectorAll("input, select, button, textarea").forEach((el) => {
      if (el.closest('[data-col-name="overtime"], .ti-dpr-ot-cell')) return;
      if (pending) {
        if (el.dataset.otLock == null) {
          el.dataset.otLock = el.disabled ? "keep" : "off";
        }
        if (el.dataset.otLock === "off") el.disabled = true;
      } else if (el.dataset.otLock != null) {
        if (el.dataset.otLock === "off") el.disabled = false;
        delete el.dataset.otLock;
      }
    });
  }

  function syncDprLineSheetOtGate() {
    const otCb = document.getElementById("dprLineOt");
    const otBlock = document.getElementById("dprLineOtBlock");
    const otTiming = document.getElementById("dprLineOtTiming");
    const otFrom = document.getElementById("dprLineOtFrom");
    const otTo = document.getElementById("dprLineOtTo");
    const hint = document.getElementById("dprLineOtHint");
    const on = !!otCb?.checked;
    const from = on ? readOtTimeHost(otFrom) : null;
    const to = on ? readOtTimeHost(otTo) : null;
    const pending = on && (!from || !to);
    const sheet = document.getElementById("dprLineSheet");
    const root = sheet?.querySelector(".m-sheet__panel") || sheet;
    const wasPending = !!root?.classList.contains("is-ot-pending");

    if (otTiming) {
      otTiming.hidden = !on;
      otTiming.classList.toggle("is-open", on);
      otTiming.classList.toggle("is-required", pending);
    }
    if (hint) hint.hidden = !pending;
    otBlock?.classList.toggle("is-pending", pending);
    otBlock?.classList.toggle("is-on", on);

    if (!root) return;
    root.classList.toggle("is-ot-pending", pending);
    root.querySelectorAll("input, select, button, textarea").forEach((el) => {
      if (el.id === "dprLineOt" || el.id === "dprLineSheetClose") return;
      if (el.closest("#dprLineOtBlock")) return;
      if (el.closest(".m-sheet__backdrop")) return;
      if (pending) {
        if (el.dataset.otLock == null) {
          el.dataset.otLock = el.disabled ? "keep" : "off";
        }
        if (el.dataset.otLock === "off") el.disabled = true;
      } else if (el.dataset.otLock != null) {
        if (el.dataset.otLock === "off") el.disabled = false;
        delete el.dataset.otLock;
      }
    });

    if (pending && !wasPending) {
      otBlock?.classList.remove("is-attention");
      void otBlock?.offsetWidth;
      otBlock?.classList.add("is-attention");
      window.setTimeout(() => otBlock?.classList.remove("is-attention"), 1900);
      window.requestAnimationFrame(() => {
        otTiming?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
  }

  function normalizeMachineStatus(raw) {
    const s = String(raw || "").trim();
    if (!s) return null;
    const hit = machineStatusOptions.find((o) => {
      const code = String(o.code || "").trim();
      const label = String(o.label || "").trim();
      return (
        (code && code.toLowerCase() === s.toLowerCase()) ||
        (label && label.toLowerCase() === s.toLowerCase())
      );
    });
    return hit ? String(hit.code) : null;
  }

  function formatMachineStatus(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const hit = machineStatusOptions.find((o) => {
      const code = String(o.code || "").trim();
      const label = String(o.label || "").trim();
      return (
        (code && code.toLowerCase() === s.toLowerCase()) ||
        (label && label.toLowerCase() === s.toLowerCase())
      );
    });
    return hit ? String(hit.label || hit.code) : s;
  }

  function fillMachineStatusSelect(sel, selected) {
    if (!sel) return;
    const cur = normalizeMachineStatus(selected) || String(selected || "").trim();
    sel.innerHTML = "";
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "—";
    sel.appendChild(blank);
    machineStatusOptions.forEach((opt) => {
      const code = String(opt.code || "").trim();
      if (!code) return;
      const o = document.createElement("option");
      o.value = code;
      o.textContent = String(opt.label || code);
      sel.appendChild(o);
    });
    if (cur && !machineStatusOptions.some((o) => String(o.code).toLowerCase() === cur.toLowerCase())) {
      const extra = document.createElement("option");
      extra.value = cur;
      extra.textContent = cur;
      sel.appendChild(extra);
    }
    sel.value = cur;
  }

  /** Edit-mode rows for one shift only (no multi-shift merge). */
  function buildEditorRowsForShift(savedRows, seedCode) {
    const code = seedCode || seedShiftCode();
    const rows = (Array.isArray(savedRows) ? savedRows : [])
      .filter((r) => shiftOf(r) === code)
      .map((raw) =>
        normalizeRowShifts({
          ...raw,
          shiftCode: code,
          shiftCodes: [code],
          idByShift: raw.id != null ? { [code]: raw.id } : { ...(raw.idByShift || {}) },
          qtyByShift: {
            [code]: {
              plannedQty: raw.plannedQty ?? raw.qtyByShift?.[code]?.plannedQty ?? null,
              producedQty: raw.producedQty ?? raw.qtyByShift?.[code]?.producedQty ?? null,
              productionEntryQty:
                raw.productionEntryQty ?? raw.qtyByShift?.[code]?.productionEntryQty ?? null,
            },
          },
        })
      );
    const covered = new Set(
      rows.map((r) => String(r.machineId || "").trim()).filter(Boolean)
    );
    const combined = [...rows];
    // Phone edit: skip empty per-machine seed rows — they clutter the card list.
    if (!hubPhone()) {
      machines.forEach((m) => {
        const mid = String(m.id || "").trim();
        if (!mid || covered.has(mid)) return;
        combined.push(blankEditorRow(mid, m.label || mid, code));
      });
    }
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

  /** @deprecated use buildEditorRowsForShift — kept name for any stray callers */
  function buildEditorRows(savedRows, seedCode) {
    return buildEditorRowsForShift(savedRows, seedCode);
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
    const commitGen = row._partCommitGen;
    try {
      const pq = row.plannedQty === null || row.plannedQty === undefined ? 0 : row.plannedQty;
      const res = await Api.derived(row.partNo, pq, dateVal, prevTool || undefined);
      if (commitGen != null && row._partCommitGen !== commitGen) return;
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
      if (commitGen != null && row._partCommitGen !== commitGen) return;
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
  let dprPhoneStaggerOnce = true;
  let dprPollReloadQueued = false;

  function dprSheetOpen() {
    return !!(
      document.querySelector("#section-dpr .m-sheet:not([hidden]):not(.dpr-hidden)") ||
      document.querySelector("#dpr-qr-modal.open, #dpr-warning-modal.open, .ti-modal-overlay.open")
    );
  }

  function openSheet(el) {
    if (!el) return;
    if (window.PhoneUI?.openSheetEl) {
      PhoneUI.openSheetEl(el);
      return;
    }
    el.hidden = false;
    el.classList.remove("dpr-hidden");
    document.body.classList.add("m-sheet-open");
    window.PhoneUI?.setSheetOpen?.(true);
  }

  function closeSheet(el) {
    if (!el) return;
    window.PhoneUI?.closeAnchoredMenu?.();
    if (window.PhoneUI?.closeSheetEl) {
      PhoneUI.closeSheetEl(el);
      if (dprPollReloadQueued) {
        dprPollReloadQueued = false;
        const dateVal = document.getElementById("dpr-date")?.value;
        if (dateVal) loadRows(dateVal);
      }
      return;
    }
    el.hidden = true;
    el.classList.add("dpr-hidden");
    const anyOpen = !!document.querySelector(
      ".m-sheet:not([hidden]):not(.dpr-hidden), .ti-modal-overlay.open"
    );
    if (!anyOpen) {
      document.body.classList.remove("m-sheet-open");
      window.PhoneUI?.setSheetOpen?.(false);
    }
  }

  function bindDprLineSelectSheet(sel, title) {
    if (!sel || sel.dataset.mSheetPick === "1" || !window.PhoneUI?.sheet) return;
    sel.dataset.mSheetPick = "1";
    const openPicker = () => {
      if (sel.disabled) return;
      const items = [...sel.options].map((o) => ({
        label: (o.textContent || "").trim() || o.value || "—",
        selected: o.value === sel.value,
        onPick: () => {
          sel.value = o.value;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          sel.dispatchEvent(new Event("input", { bubbles: true }));
        },
      }));
      if (!items.length) return;
      PhoneUI.sheet(title || "Choose", items);
    };
    // Block the native select on press, but open the custom sheet on click.
    // Opening on pointerdown lets the same tap's click hit the new backdrop and
    // immediately dismiss the picker (feels like "must click and hold").
    const blockNative = (e) => {
      if (e.type === "mousedown" && e.button !== 0) return;
      e.preventDefault();
    };
    sel.addEventListener("pointerdown", blockNative);
    sel.addEventListener("mousedown", blockNative);
    sel.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPicker();
    });
    sel.addEventListener("focus", () => {
      sel.blur();
    });
    sel.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
        e.preventDefault();
        openPicker();
      }
    });
  }

  function bindSelectSheetPicker(sel, title) {
    if (!sel) return;
    if (sel.closest("#dprLineSheet")) {
      bindDprLineSelectSheet(sel, title);
      return;
    }
    if (window.PhoneUI?.bindSelectMenu) {
      PhoneUI.bindSelectMenu(sel, title);
      return;
    }
    if (sel.dataset.mSheetPick === "1" || !window.PhoneUI?.sheet) return;
    sel.dataset.mSheetPick = "1";
    const openPicker = () => {
      const items = [...sel.options].map((o) => ({
        label: (o.textContent || "").trim() || o.value || "(blank)",
        selected: o.selected,
        onPick: () => {
          sel.value = o.value;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          sel.dispatchEvent(new Event("input", { bubbles: true }));
        },
      }));
      if (!items.length) return;
      PhoneUI.sheet(title || "Choose", items);
    };
    sel.addEventListener("pointerdown", (e) => e.preventDefault());
    sel.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPicker();
    });
  }

  function paintDprLineShift(row) {
    const shiftSel = document.getElementById("dprLineShift");
    if (!shiftSel || !row) return;
    const label = document.querySelector('label[for="dprLineShift"]');
    if (label) label.hidden = false;
    shiftSel.hidden = false;
    shiftSel.parentElement?.querySelector(".ti-dpr-shift-multi--sheet")?.remove();
    const code = normalizeShiftCode(row.shiftCode || (row.shiftCodes && row.shiftCodes[0]) || seedShiftCode());
    row.shiftCode = code;
    row.shiftCodes = [code];
    normalizeRowShifts(row);
    shiftSel.innerHTML = "";
    SHIFT_OPTIONS.forEach((s) => {
      const opt = document.createElement("option");
      opt.value = s.code;
      opt.textContent = shiftShortLabel(s.code);
      opt.title = shiftOptionLabel(s.code);
      shiftSel.appendChild(opt);
    });
    shiftSel.value = code;
    bindSelectSheetPicker(shiftSel, "Shift");
  }

  function isBlankUnsavedPhoneLine(row) {
    if (!row || row.id != null) return false;
    const hasIdByShift =
      row.idByShift && Object.values(row.idByShift).some((id) => id != null && id !== "");
    if (hasIdByShift) return false;
    return !String(row.machineId || "").trim() && !String(row.partNo || "").trim();
  }

  function closeDprLineSheet() {
    const idx = phoneLineEditIdx;
    phoneLineEditIdx = null;
    phoneLineTools = [];
    phoneLinePartFetchGen += 1;
    if (window.PhoneUI?.closeTextSuggest) PhoneUI.closeTextSuggest();
    closeSheet(document.getElementById("dprLineSheet"));
    // Closing Add line without a machine/part should drop the draft card.
    if (idx != null && isBlankUnsavedPhoneLine(pendingRows[idx])) {
      pendingRows.splice(idx, 1);
      render();
    }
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
    paintDprLineShift(row);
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
    bindSelectSheetPicker(document.getElementById("dprLineMachine"), "Machine");
    bindSelectSheetPicker(document.getElementById("dprLineOperator"), "Operator");
    const statusSel = document.getElementById("dprLineMachineStatus");
    fillMachineStatusSelect(statusSel, row.machineStatus);
    bindSelectSheetPicker(statusSel, "Machine status");
    bindSelectSheetPicker(document.getElementById("dprLineTool"), "Tool");
    const otCb = document.getElementById("dprLineOt");
    const otTiming = document.getElementById("dprLineOtTiming");
    const otFrom = document.getElementById("dprLineOtFrom");
    const otTo = document.getElementById("dprLineOtTo");
    if (otCb) otCb.checked = rowHasOt(row);
    const guardSheetOtRange = (which, next, btn) => {
      const from = which === "from" ? next : readOtTimeHost(otFrom);
      const to = which === "to" ? next : readOtTimeHost(otTo);
      if (assertOtFromBeforeTo(from, to)) {
        syncDprLineSheetOtGate();
        return;
      }
      const revert = which === "from" ? row.otFrom : row.otTo;
      paintOtTimeTrigger(btn, revert);
      if (which === "from" && otFrom) otFrom.dataset.otValue = normalizeOtTimeInput(revert) || "";
      if (which === "to" && otTo) otTo.dataset.otValue = normalizeOtTimeInput(revert) || "";
      syncDprLineSheetOtGate();
    };
    mountOtTimeHost(otFrom, row.otFrom, "OT from", (v, btn) => guardSheetOtRange("from", v, btn));
    mountOtTimeHost(otTo, row.otTo, "OT to", (v, btn) => guardSheetOtRange("to", v, btn));
    if (otTiming) otTiming.hidden = !rowHasOt(row);
    if (otCb && otCb.dataset.bound !== "1") {
      otCb.dataset.bound = "1";
      otCb.addEventListener("change", () => {
        if (!otCb.checked) closeOtTimePopover({ skipCommit: true });
        syncDprLineSheetOtGate();
      });
    }
    syncDprLineSheetOtGate();
    const partInput = document.getElementById("dprLinePart");
    if (partInput) partInput.value = row.partNo || "";
    const partName = row.partName || partNameFor(row.partNo);
    setLineSheetHint(document.getElementById("dprLinePartName"), partName || "");
    const remarks = document.getElementById("dprLineRemarks");
    if (remarks) remarks.value = row.remarks || "";
    const qtyHost = document.getElementById("dprLineShiftQty");
    const syncLinePct = () => {
      const pctEl = document.getElementById("dprLineProducedPct");
      if (!pctEl) return;
      pctEl.textContent = `Produced % ${formatProducedPercent(row.plannedQty, row.producedQty)}`;
      const tot = qtyHost?.querySelector(".ti-dpr-shift-qty-total");
      if (tot) {
        tot.textContent = `Total ${formatCellNumber(row.producedQty)} / ${formatCellNumber(row.plannedQty)} · ${formatProducedPercent(row.plannedQty, row.producedQty)}`;
      }
    };
    paintShiftQtySheetHost(qtyHost, row, {
      editable: true,
      onChange: () => {
        syncLinePct();
        scheduleRefreshDerived(idx);
        updateKpiStrip();
      },
    });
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
    const machineSel = document.getElementById("dprLineMachine");
    const opSel = document.getElementById("dprLineOperator");
    const partInput = document.getElementById("dprLinePart");
    const toolSel = document.getElementById("dprLineTool");
    const remarks = document.getElementById("dprLineRemarks");
    const qtyHost = document.getElementById("dprLineShiftQty");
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
    const statusSel = document.getElementById("dprLineMachineStatus");
    if (statusSel) {
      pendingRows[idx].machineStatus = normalizeMachineStatus(statusSel.value);
    }
    const otCb = document.getElementById("dprLineOt");
    const otFrom = document.getElementById("dprLineOtFrom");
    const otTo = document.getElementById("dprLineOtTo");
    if (otCb) {
      const on = !!otCb.checked;
      pendingRows[idx].otFlag = on ? "Y" : "N";
      const nextFrom = on ? readOtTimeHost(otFrom) : null;
      const nextTo = on ? readOtTimeHost(otTo) : null;
      if (on && (!nextFrom || !nextTo)) {
        syncDprLineSheetOtGate();
        return;
      }
      if (on && !assertOtFromBeforeTo(nextFrom, nextTo)) return;
      pendingRows[idx].otFrom = nextFrom;
      pendingRows[idx].otTo = nextTo;
    }
    if (remarks) pendingRows[idx].remarks = remarks.value;
    readShiftQtySheetHost(qtyHost, pendingRows[idx]);
    const shiftSel = document.getElementById("dprLineShift");
    if (shiftSel && shiftSel.value) {
      const code = normalizeShiftCode(shiftSel.value);
      const prev = normalizeShiftCode(pendingRows[idx].shiftCode);
      if (code !== prev) {
        const q = getShiftQty(pendingRows[idx], prev);
        if (!pendingRows[idx].qtyByShift) pendingRows[idx].qtyByShift = {};
        pendingRows[idx].qtyByShift[code] = {
          plannedQty: q.plannedQty,
          producedQty: q.producedQty,
        };
      }
      pendingRows[idx].shiftCode = code;
      pendingRows[idx].shiftCodes = [code];
      normalizeRowShifts(pendingRows[idx]);
    }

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
    return saveRow(idx, dateVal, { silent: false, keepShift: true });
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

  function makeStepper(input, onBump, plain) {
    const wrap = document.createElement("div");
    wrap.className = "m-stepper";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "m-stepper__btn";
    minus.setAttribute("aria-label", "Decrease");
    if (plain) minus.textContent = "−";
    else minus.innerHTML = DPR_ICO.minus;
    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "m-stepper__btn";
    plus.setAttribute("aria-label", "Increase");
    if (plain) plus.textContent = "+";
    else plus.innerHTML = DPR_ICO.plus;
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
    const cardFocus = Number(row.plannedQty) > 0;
    if (cardFocus) article.classList.add("m-dpr-card--focus");
    const otOn = rowHasOt(row);
    if (otOn) article.classList.add("m-dpr-card--ot");
    const pct = producedPctNumber(row.plannedQty, row.producedQty);
    const tone = dprPctTone(pct);
    const machineText = row.machineLabel || row.machineId || "New line";
    const partBits = [row.partNo, row.partName || partNameFor(row.partNo)].filter(Boolean);
    const operatorText = row.operatorLabel || labelByOperatorId(row.operatorId) || "";
    const toolText = row.toolNo ? `Tool ${row.toolNo}` : "";
    const qinfo = qrByMachine.get(String(row.machineId || ""));

    const top = document.createElement("div");
    top.className = "m-tool-row__top";
    const head = document.createElement("div");
    head.className = "m-dpr-head";
    const dot = document.createElement("span");
    dot.className = `m-dpr-dot m-dpr-dot--${tone === "neutral" ? "idle" : tone}`;
    dot.setAttribute("aria-hidden", "true");
    const titles = document.createElement("div");
    titles.className = "m-dpr-titles";
    const id = document.createElement("div");
    id.className = "m-tool-row__id";
    const machineName = document.createElement("span");
    machineName.textContent = machineText;
    id.appendChild(machineName);
    if (!editable) {
      const shiftPill = document.createElement("span");
      shiftPill.className = "ti-dpr-ot-badge ti-dpr-shift-badge m-dpr-shift-pill";
      shiftPill.textContent = rowShiftCodes(row).map(shiftShortLabel).join("+");
      shiftPill.title = rowShiftCodes(row).map(shiftOptionLabel).join(", ");
      id.appendChild(shiftPill);
    }
    titles.appendChild(id);
    const sub = document.createElement("div");
    sub.className = "m-tool-row__sub";
    const partLine = partBits.join(" · ");
    if (partLine) {
      const partSpan = document.createElement("span");
      partSpan.className = "m-dpr-sub-part";
      partSpan.textContent = partLine;
      sub.appendChild(partSpan);
    }
    if (operatorText) {
      if (partLine) {
        const sep = document.createElement("span");
        sep.className = "m-dpr-sub-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "|";
        sub.appendChild(sep);
      }
      const op = document.createElement("span");
      op.className = "m-dpr-op";
      op.textContent = operatorText;
      sub.appendChild(op);
    }
    if (!sub.childNodes.length) sub.hidden = true;
    titles.appendChild(sub);
    const isSetup = !String(row.machineId || "").trim();
    if (isSetup) {
      const setupHint = document.createElement("p");
      setupHint.className = "m-dpr-setup-hint";
      setupHint.textContent = "Line setup in progress";
      titles.appendChild(setupHint);
    }
    const meta = document.createElement("div");
    meta.className = "m-dpr-meta";
    if (toolText) {
      const toolChip = document.createElement("span");
      toolChip.className = "m-dpr-meta__chip m-dpr-tool-chip";
      toolChip.textContent = toolText;
      meta.appendChild(toolChip);
    }
    if (!meta.childNodes.length) meta.hidden = true;
    titles.appendChild(meta);
    head.appendChild(dot);
    head.appendChild(titles);
    const chip = document.createElement("span");
    chip.className = `m-status m-status--${tone}`;
    chip.textContent = formatProducedPercent(row.plannedQty, row.producedQty);
    chip.hidden = pct == null;
    top.appendChild(head);
    top.appendChild(chip);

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
    const phoneCodes = rowShiftCodes(row);
    let plannedInput = null;
    let producedInput = null;
    let plannedWrap = null;

    function bumpQty(field, delta) {
      const code = phoneCodes[0] || shiftOf(row);
      const cur = getShiftQty(pendingRows[idx], code)[field];
      const n = Number(cur);
      const base = Number.isFinite(n) ? n : 0;
      const next = Math.max(0, base + delta);
      setShiftQtyField(pendingRows[idx], code, field, next);
      if (field === "plannedQty" && plannedInput) plannedInput.value = String(next);
      if (field === "producedQty" && producedInput) producedInput.value = String(next);
      if (field === "plannedQty" && plannedWrap) {
        plannedWrap.classList.toggle("is-target", next > 0);
        const lab = plannedWrap.querySelector(".m-dpr-qty-label");
        if (lab) lab.textContent = next > 0 ? "Planned target" : "Planned";
        article.classList.toggle("m-dpr-card--focus", next > 0);
      }
      refreshMeter();
      updateKpiStrip();
      if (field === "plannedQty") scheduleRefreshDerived(idx);
      if (field === "producedQty") syncBreakdownButton(article, pendingRows[idx]);
      scheduleRowAutoSave(pendingRows[idx], dateVal, 180);
    }

    if (phoneCodes.length > 1) {
      metrics.classList.add("m-dpr-qtys--multi");
      const stack = document.createElement("div");
      stack.className = "ti-dpr-shift-qty-stack ti-dpr-shift-qty-stack--phone";
      phoneCodes.forEach((code) => {
        const q = getShiftQty(row, code);
        const line = document.createElement("div");
        line.className = "ti-dpr-shift-qty-row";
        const lab = document.createElement("span");
        lab.className = "ti-dpr-shift-qty-lab";
        lab.textContent = shiftShortLabel(code);
        line.appendChild(lab);
        if (editable) {
          const pInp = document.createElement("input");
          pInp.type = "number";
          pInp.inputMode = "decimal";
          pInp.step = "any";
          pInp.min = "0";
          pInp.className = "ti-input m-dpr-qty";
          pInp.setAttribute("aria-label", `${shiftShortLabel(code)} planned`);
          pInp.placeholder = "P";
          pInp.value = q.plannedQty == null ? "" : String(q.plannedQty);
          pInp.addEventListener("input", () => {
            setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(pInp));
            refreshMeter();
            updateKpiStrip();
            scheduleRefreshDerived(idx);
          });
          pInp.addEventListener("change", async () => {
            setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(pInp));
            await autoSaveReadyRow(idx, dateVal);
          });
          const qInp = document.createElement("input");
          qInp.type = "number";
          qInp.inputMode = "decimal";
          qInp.step = "any";
          qInp.min = "0";
          qInp.className = "ti-input m-dpr-qty";
          qInp.setAttribute("aria-label", `${shiftShortLabel(code)} produced`);
          qInp.placeholder = "Q";
          qInp.value = q.producedQty == null ? "" : String(q.producedQty);
          qInp.addEventListener("input", () => {
            setShiftQtyField(pendingRows[idx], code, "producedQty", readNumInput(qInp));
            refreshMeter();
            syncBreakdownButton(article, pendingRows[idx]);
            updateKpiStrip();
          });
          qInp.addEventListener("change", () => scheduleRowAutoSave(pendingRows[idx], dateVal, 180));
          const bumpField = (field, inp, delta) => {
            const cur = Number(inp.value);
            const base = Number.isFinite(cur) ? cur : 0;
            const next = Math.max(0, base + delta);
            inp.value = String(next);
            setShiftQtyField(pendingRows[idx], code, field, next);
            refreshMeter();
            updateKpiStrip();
            if (field === "plannedQty") scheduleRefreshDerived(idx);
            if (field === "producedQty") syncBreakdownButton(article, pendingRows[idx]);
            scheduleRowAutoSave(pendingRows[idx], dateVal, 180);
          };
          line.appendChild(makeStepper(pInp, (d) => bumpField("plannedQty", pInp, d), true));
          line.appendChild(makeStepper(qInp, (d) => bumpField("producedQty", qInp, d), true));
        } else {
          const val = document.createElement("b");
          val.textContent = `${formatCellNumber(q.producedQty)}/${formatCellNumber(q.plannedQty)}`;
          line.appendChild(val);
        }
        stack.appendChild(line);
      });
      metrics.appendChild(stack);
    } else {
      const code = phoneCodes[0] || "1";
      const q = getShiftQty(row, code);
      plannedWrap = document.createElement("div");
      plannedWrap.className = "m-dpr-qtycell";
      const producedWrap = document.createElement("div");
      producedWrap.className = "m-dpr-qtycell";
      const plannedLab = document.createElement("span");
      plannedLab.className = "m-dpr-qty-label";
      plannedLab.textContent = Number(q.plannedQty) > 0 ? "Planned target" : "Planned";
      plannedWrap.appendChild(plannedLab);
      const producedLab = document.createElement("span");
      producedLab.className = "m-dpr-qty-label";
      producedLab.textContent = "Produced";
      producedWrap.appendChild(producedLab);
      if (editable) {
        plannedInput = document.createElement("input");
        plannedInput.type = "number";
        plannedInput.inputMode = "decimal";
        plannedInput.step = "any";
        plannedInput.min = "0";
        plannedInput.className = "ti-input m-dpr-qty";
        plannedInput.setAttribute("aria-label", "Planned quantity");
        plannedInput.placeholder = "0";
        plannedInput.value = q.plannedQty == null ? "" : String(q.plannedQty);
        producedInput = document.createElement("input");
        producedInput.type = "number";
        producedInput.inputMode = "decimal";
        producedInput.step = "any";
        producedInput.min = "0";
        producedInput.className = "ti-input m-dpr-qty";
        producedInput.setAttribute("aria-label", "Produced quantity");
        producedInput.placeholder = "0";
        producedInput.value = q.producedQty == null ? "" : String(q.producedQty);
        plannedWrap.appendChild(makeStepper(plannedInput, (d) => bumpQty("plannedQty", d), true));
        producedWrap.appendChild(makeStepper(producedInput, (d) => bumpQty("producedQty", d), true));
        plannedWrap.classList.toggle("is-target", Number(q.plannedQty) > 0);
      } else {
        const pb = document.createElement("b");
        pb.textContent = formatCellNumber(q.plannedQty);
        const qb = document.createElement("b");
        qb.className = "is-accent";
        qb.textContent = formatCellNumber(q.producedQty);
        plannedWrap.appendChild(pb);
        producedWrap.appendChild(qb);
        plannedWrap.classList.toggle("is-target", Number(q.plannedQty) > 0);
      }
      metrics.appendChild(plannedWrap);
      metrics.appendChild(producedWrap);
      const entryWrap = document.createElement("div");
      entryWrap.className = "m-dpr-qtycell";
      const entryLab = document.createElement("span");
      entryLab.className = "m-dpr-qty-label";
      entryLab.textContent = "Production Entry";
      entryWrap.appendChild(entryLab);
      const entryVal = document.createElement("b");
      entryVal.textContent = formatCellNumber(row.productionEntryQty);
      entryWrap.appendChild(entryVal);
      metrics.appendChild(entryWrap);
    }

    const actions = document.createElement("div");
    actions.className = "m-tool-row__actions";
    if (editable) {
      actions.appendChild(makePhoneAct("m-dpr-act m-dpr-act--edit", "pencil", "Edit", () => openDprLineSheet(idx)));
    }
    if (qinfo) {
      actions.appendChild(makePhoneAct("m-dpr-act m-dpr-act--qr", "qr", "QR", () => openQrModal(qinfo)));
    } else if (canGenerateMachineQr && String(row.machineId || "").trim()) {
      actions.appendChild(
        makePhoneAct("m-dpr-act m-dpr-act--qr", "qr", "Gen QR", () => {
          openQrGenerateModal(row.machineId).catch((e) => {
            console.error(e);
            setStatus(e.message || "Could not open QR generator", true);
          });
        })
      );
    }
    if (editable && breakdownAccess) {
      actions.appendChild(
        makePhoneAct("m-dpr-act m-dpr-act--tool dpr-breakdown-btn", "wrench", "Tool down", () => openBreakdownModal(pendingRows[idx]))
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
      ["Production Entry", formatCellNumber(row.productionEntryQty)],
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
      dot.className = `m-dpr-dot m-dpr-dot--${nextTone === "neutral" ? "idle" : nextTone}`;
      chip.className = `m-status m-status--${nextTone}`;
      chip.textContent = formatProducedPercent(pendingRows[idx].plannedQty, pendingRows[idx].producedQty);
      chip.hidden = next == null;
      const w = next == null ? 0 : Math.max(0, Math.min(100, next));
      fill.className = `m-dpr-meter__fill m-dpr-meter__fill--${nextTone}`;
      fill.style.width = `${w}%`;
      meter.setAttribute("aria-valuenow", next == null ? "0" : String(Math.round(w)));
    }

    if (plannedInput) {
      const code = phoneCodes[0] || "1";
      plannedInput.addEventListener("input", () => {
        setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(plannedInput));
        const pv = Number(plannedInput.value);
        if (plannedWrap) {
          plannedWrap.classList.toggle("is-target", pv > 0);
          const lab = plannedWrap.querySelector(".m-dpr-qty-label");
          if (lab) lab.textContent = pv > 0 ? "Planned target" : "Planned";
        }
        article.classList.toggle("m-dpr-card--focus", pv > 0);
        refreshMeter();
        updateKpiStrip();
        scheduleRefreshDerived(idx);
      });
      plannedInput.addEventListener("change", async () => {
        setShiftQtyField(pendingRows[idx], code, "plannedQty", readNumInput(plannedInput));
        await autoSaveReadyRow(idx, dateVal);
      });
    }
    if (producedInput) {
      const code = phoneCodes[0] || "1";
      producedInput.addEventListener("input", () => {
        setShiftQtyField(pendingRows[idx], code, "producedQty", readNumInput(producedInput));
        refreshMeter();
        syncBreakdownButton(article, pendingRows[idx]);
        updateKpiStrip();
      });
      producedInput.addEventListener("change", () => {
        setShiftQtyField(pendingRows[idx], code, "producedQty", readNumInput(producedInput));
        scheduleRowAutoSave(pendingRows[idx], dateVal, 120);
      });
    }
    moreBtn.addEventListener("click", () => {
      const open = !article.classList.contains("is-open");
      article.classList.toggle("is-open", open);
      moreBtn.setAttribute("aria-expanded", open ? "true" : "false");
    });

    article.appendChild(top);
    article.appendChild(meter);
    article.appendChild(metrics);
    article.appendChild(foot);
    article.appendChild(moreWrap);
    if (editable && breakdownAccess) syncBreakdownButton(article, row);
    if (otOn) {
      const otMark = document.createElement("span");
      otMark.className = "m-dpr-ot-corner ti-dpr-ot-badge";
      otMark.textContent = "OT";
      const from = formatOtTime12(row.otFrom);
      const to = formatOtTime12(row.otTo);
      const tip =
        from || to ? `Overtime · ${from || "—"} – ${to || "—"}` : "Overtime";
      otMark.title = tip;
      otMark.setAttribute("aria-label", tip);
      article.appendChild(otMark);
    }
    return article;
  }

  function renderDprPhone(opts = {}) {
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
      list.innerHTML = editable
        ? '<div class="m-list-empty">No lines for this shift. Add a line or pick another shift.</div>'
        : '<div class="m-list-empty">No DPR rows.</div>';
      updateKpiStrip();
      return;
    }
    indexed.forEach(({ row, idx }) => list.appendChild(buildDprPhoneCard(row, idx, editable, dateVal)));
    list.scrollTop = scroll;
    const doStagger = opts.stagger === true || (opts.stagger !== false && dprPhoneStaggerOnce);
    if (doStagger && window.PhoneUI) {
      PhoneUI.stagger(list);
      dprPhoneStaggerOnce = false;
    }
    updateKpiStrip();
  }

  function render() {
    closeShiftQtyPopover();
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
    // actions + shift stay in the DOM (may be visually hidden); colspan counts both.
    const numCols = 22;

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

      const statusCell = document.createElement("td");
      statusCell.dataset.colName = "machine_status";
      if (editable) {
        const sel = document.createElement("select");
        sel.className = "ti-dpr-select dpr-select";
        sel.dataset.field = "machineStatus";
        fillMachineStatusSelect(sel, row.machineStatus);
        sel.addEventListener("change", async () => {
          pendingRows[idx].machineStatus = normalizeMachineStatus(sel.value);
          await autoSaveReadyRow(idx, dateVal);
        });
        statusCell.appendChild(sel);
      } else {
        statusCell.textContent = formatMachineStatus(row.machineStatus) || "—";
      }

      const overtimeCell = document.createElement("td");
      overtimeCell.dataset.colName = "overtime";
      overtimeCell.appendChild(buildOvertimeCell(row, idx, dateVal, editable));

      const shiftCell = document.createElement("td");
      shiftCell.dataset.colName = "shift";
      // Readonly / fullscreen only — edit mode binds shift to the toolbar filter.
      const shiftCodes = rowShiftCodes(row);
      if (!shiftCodes.length) {
        shiftCell.textContent = "—";
      } else {
        const shiftPill = document.createElement("span");
        shiftPill.className = "ti-dpr-ot-badge ti-dpr-shift-badge";
        shiftPill.textContent = shiftCodes.map(shiftShortLabel).join("+");
        shiftPill.title = shiftCodes.map(shiftOptionLabel).join(", ");
        shiftCell.appendChild(shiftPill);
      }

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
      fillQrCell(qrCell, row.machineId);

      const partNoCell = document.createElement("td");
      partNoCell.dataset.colName = "part_no";
      if (editable) {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "ti-dpr-input-text dpr-input-text";
        inp.dataset.field = "partNo";
        inp.placeholder = "Type part no";
        inp.value = row.partNo || "";
        bindDprPartSuggest(inp);
        inp.addEventListener("change", async () => {
          const typed = String(inp.value || "").trim();
          const row = pendingRows[idx];
          if (!row) return;

          // The field blurs before a suggestion click, so the typed search
          // text (for example "860") is committed first. That fragment is not
          // a part and has no tools — ignore it and let the click apply.
          const exact = exactPartRecord(typed);
          if (typed && !exact && !isNpdPart(typed)) {
            inp.value = String(row.partNo || "");
            return;
          }

          const gen = (row._partCommitGen || 0) + 1;
          row._partCommitGen = gen;
          const alive = () => row._partCommitGen === gen && pendingRows.includes(row);
          const at = () => pendingRows.indexOf(row);
          const clearPartFields = () => {
            row.partNo = "";
            row.partName = "";
            row.toolNo = null;
            row.tools = [];
            row.rmIssued = null;
            row.rmAvailable = null;
            row.rmCode = null;
            row.rmCoverageNos = null;
            row.rmAllocated = null;
            row.strokesConsumed = null;
            row.pmDue = null;
          };

          if (!typed) {
            clearPartFields();
            const i = at();
            if (i >= 0) await autoSaveReadyRow(i, dateVal);
            if (alive()) render();
            return;
          }

          const partNo = exact ? String(exact.part_no || "").trim() : typed;
          row.partNo = partNo;
          row.partName = exact ? String(exact.part_name || "").trim() : partNameFor(partNo);
          const i0 = at();
          if (i0 < 0) return;
          await refreshDerived(i0);
          if (!alive()) return;
          if (isNpdPart(partNo)) {
            const i = at();
            if (i >= 0) await autoSaveReadyRow(i, dateVal);
            if (alive()) {
              closeDprWarningModal();
              render();
            }
            return;
          }
          const availableTool = await pickAvailableTool(row);
          if (!alive()) return;
          if (!availableTool) {
            const blockedTool = String(row.toolNo || "").trim();
            clearPartFields();
            openDprWarningModal(
              blockedTool
                ? `All active tools for this part are in an open tooldown (including ${blockedTool}). Please choose a different part number.`
                : "No active tools found for this part."
            );
            render();
            return;
          }
          if (availableTool !== String(row.toolNo || "").trim()) {
            row.toolNo = availableTool;
            const i = at();
            if (i >= 0) await refreshDerived(i, { selectedToolNo: availableTool });
            if (!alive()) return;
          }
          const i = at();
          if (i >= 0) await autoSaveReadyRow(i, dateVal);
          if (alive()) {
            closeDprWarningModal();
            render();
          }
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
      const producedCell = document.createElement("td");
      producedCell.dataset.colName = "produced_qty";
      fillPlannedProducedCells(plannedCell, producedCell, row, idx, dateVal, editable, tr);

      const entryCell = document.createElement("td");
      entryCell.dataset.colName = "production_entry_qty";
      entryCell.textContent = formatCellNumber(row.productionEntryQty);

      const pctCell = document.createElement("td");
      pctCell.dataset.colName = "produced_pct";
      pctCell.textContent = formatProducedPercent(row.plannedQty, row.producedQty);
      const initialPct = Number(row.producedPct);
      if (Number.isFinite(initialPct)) {
        pctCell.classList.toggle("dpr-produced-pct-low", initialPct < 70);
        pctCell.classList.toggle("dpr-produced-pct-good", initialPct >= 70);
      } else {
        const p = Number(row.plannedQty);
        const q = Number(row.producedQty);
        const calcPct = Number.isFinite(p) && p > 0 && Number.isFinite(q) ? (100 * q) / p : null;
        pctCell.classList.toggle("dpr-produced-pct-low", Number.isFinite(calcPct) && calcPct < 70);
        pctCell.classList.toggle("dpr-produced-pct-good", Number.isFinite(calcPct) && calcPct >= 70);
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
      tr.appendChild(statusCell);
      tr.appendChild(overtimeCell);
      tr.appendChild(operatorCell);
      // Always keep Shift in the DOM so edit→fullscreen does not lose cell/order.
      // Edit mode hides it via dpr-layout-hidden in applyDprColumnLayout.
      if (editable) shiftCell.classList.add("dpr-layout-hidden");
      tr.appendChild(shiftCell);
      tr.appendChild(qrCell);
      tr.appendChild(partNoCell);
      tr.appendChild(partNameCell);
      tr.appendChild(producedCell);
      tr.appendChild(entryCell);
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

      if (editable) applyRowOtPendingLock(tr, rowOtTimesPending(row));
      tbody.appendChild(tr);
    });

    if (visibleRows.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = numCols;
      td.className = "ti-dpr-empty";
      td.textContent = editable
        ? "No lines for this shift. Click Add line to create one."
        : "No DPR rows.";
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
    const skipRender = !!opts.skipRender;
    const row = pendingRows[index];
    if (!row) return;
    if (row._rowSaveLock) return row._rowSaveLock;
    if (!silent) setStatus("");
    const run = (async () => {
      try {
        const code = opts.keepShift
          ? normalizeShiftCode(row.shiftCode || shiftOf(row))
          : isDprEditMode()
            ? activeEditShift()
            : shiftOf(row);
        row.shiftCode = code;
        row.shiftCodes = [code];
        normalizeRowShifts(row);
        const prevTool = row.toolNo;
        const prevOtFrom = row.otFrom;
        const prevOtTo = row.otTo;
        const rid = row.idByShift?.[code] || row.id || null;
        const q = getShiftQty(row, code);
        const otOn = rowHasOt(row);
        const otFromVal = otOn ? normalizeOtTimeInput(row.otFrom) : null;
        const otToVal = otOn ? normalizeOtTimeInput(row.otTo) : null;
        if (otOn && (!otFromVal || !otToVal)) return false;
        if (otOn && !assertOtFromBeforeTo(otFromVal, otToVal)) return false;
        const payload = {
          id: rid || null,
          reviewDate: dateVal,
          machineId: row.machineId || "",
          shiftCode: code,
          operatorId:
            row.operatorId === null || row.operatorId === undefined ? null : row.operatorId,
          partNo: row.partNo || "",
          toolNo: row.toolNo || null,
          plannedQty: q.plannedQty === null || q.plannedQty === undefined ? 0 : q.plannedQty,
          producedQty:
            q.producedQty === null || q.producedQty === undefined ? null : q.producedQty,
          remarks: row.remarks || "",
          machineStatus: normalizeMachineStatus(row.machineStatus),
          otFlag: otOn ? "Y" : "N",
          otFrom: otFromVal,
          otTo: otToVal,
        };
        const res = await Api.save(payload);
        if (res.row) {
          Object.assign(row, res.row);
          if (!row.toolNo && prevTool) row.toolNo = prevTool;
          // Keep local OT times if response omitted them (avoid wiping the other field).
          if (otOn && prevOtFrom && !row.otFrom) row.otFrom = prevOtFrom;
          if (otOn && prevOtTo && !row.otTo) row.otTo = prevOtTo;
          upsertRawDprRow(res.row);
        } else if (res.id) {
          row.id = res.id;
        }
        row.shiftCode = code;
        row.shiftCodes = [code];
        row.idByShift = { [code]: row.id };
        row.qtyByShift = {
          [code]: {
            plannedQty: row.plannedQty ?? q.plannedQty ?? null,
            producedQty: row.producedQty ?? q.producedQty ?? null,
            productionEntryQty: row.productionEntryQty ?? q.productionEntryQty ?? null,
          },
        };
        normalizeRowShifts(row);
        suppressRealtimeReloadUntil = Date.now() + 1500;
        setStatus(silent ? "Auto-saved." : "Saved.");
        if (!silent && hubPhone()) window.PhoneUI?.toast("Line saved", { tone: "ok" });
        try {
          monthlyKpi = await Api.summary(dateVal);
        } catch (_) {
          /* keep prior summary */
        }
        if (skipRender) updateKpiStrip();
        else render();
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

  async function autoSaveReadyRow(index, dateVal, opts = {}) {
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
    await saveRow(index, dateVal, { silent: true, skipRender: !!opts.skipRender });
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
      const label = row?.machineLabel || row?.machineId || "";
      if (hubPhone()) {
        openDprDeleteSheet(index, ids[0], label);
        return;
      }
      const ask = window.PhoneUI?.confirm
        ? window.PhoneUI.confirm({
            title: "Delete this line?",
            message: label
              ? `Remove ${label} from today’s list? This can’t be undone.`
              : "This removes the production line for today.",
            okLabel: "Delete",
            cancelLabel: "Keep line",
            danger: true,
          })
        : Promise.resolve(window.confirm("Delete this line?"));
      const ok = await ask;
      if (!ok) return;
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
          if (dprSheetOpen()) {
            dprPollReloadQueued = true;
            return;
          }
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
    if (opts.skeleton) dprPhoneStaggerOnce = true;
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
      rawDprRows = savedRows;
      const editable = applyEditabilityForDate(dateVal);
      monthlyKpi = summaryRes;
      if (monthlyKpi && monthlyKpi.currentShift) currentShiftCode = String(monthlyKpi.currentShift);
      if (monthlyKpi && monthlyKpi.currentReviewDate) {
        currentReviewDate = String(monthlyKpi.currentReviewDate);
      }
      if (editable) {
        // Keep single-shift filter; prefer live current shift when set is stale/empty.
        if (shiftFilterCodes.size !== 1) {
          shiftFilterCodes = new Set([shiftOf({ shiftCode: currentShiftCode })]);
        }
      }
      pendingRows = editable
        ? buildEditorRowsForShift(savedRows, seedShiftCode())
        : explodeShiftSiblingRows(savedRows);
      paintShiftFilter();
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
    OtTime?.setBeforeOpen?.(() => closeShiftQtyPopover());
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
      machineStatusOptions = Array.isArray(opt.machineStatuses)
        ? opt.machineStatuses
            .map((x) => ({
              code: String(x?.code || x?.label || "").trim(),
              label: String(x?.label || x?.code || "").trim(),
            }))
            .filter((x) => x.code)
        : [];
      if (opt.shiftCode) currentShiftCode = String(opt.shiftCode);
      if (opt.reviewDate) {
        currentReviewDate = String(opt.reviewDate);
        dateInput.value = currentReviewDate;
      }
      // Editors start on the live shift (Gen preferred by server on overlap).
      if (window.DPR_EDIT_ALLOWED && !dprFullscreenMode) {
        shiftFilterCodes = new Set([shiftOf({ shiftCode: currentShiftCode })]);
      } else {
        shiftFilterCodes = new Set(ALL_SHIFT_CODES);
      }
      paintShiftFilter();
      ensurePartDatalist();
    } catch (e) {
      console.error(e);
      setStatus("Could not load picklists.", true);
    }

    dateInput.addEventListener("change", () => {
      lastVersionToken = null;
      applyEditabilityForDate(dateInput.value);
      if (isDprEditMode()) {
        shiftFilterCodes = new Set([shiftOf({ shiftCode: currentShiftCode })]);
      }
      loadRows(dateInput.value, { skeleton: true });
      startDprPollingFallback(dateInput.value);
    });

    document.getElementById("dpr-qr-modal-close")?.addEventListener("click", closeQrModal);
    document.getElementById("dpr-qr-modal-backdrop")?.addEventListener("click", closeQrModal);
    document.getElementById("dpr-qr-generate-close")?.addEventListener("click", closeQrGenerateModal);
    document.getElementById("dpr-qr-generate-backdrop")?.addEventListener("click", closeQrGenerateModal);
    document.getElementById("dpr-qr-generate-cancel")?.addEventListener("click", closeQrGenerateModal);
    document.getElementById("dpr-qr-generate-confirm")?.addEventListener("click", () => {
      confirmQrGenerate().catch((e) => {
        console.error(e);
        setStatus(e.message || "Could not generate machine QR", true);
      });
    });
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
      bindDprPartSuggest(partInput);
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
      /** Readonly: delay single-click toggle so dblclick can isolate one shift. */
      let shiftFilterClickTimer = null;
      const SHIFT_FILTER_CLICK_MS = 280;

      const applyReadonlyShiftFilter = async () => {
        await applyShiftFilterChange({ skipFlush: true });
      };

      const toggleReadonlyShift = (code) => {
        if (code === "all") {
          shiftFilterCodes = new Set(ALL_SHIFT_CODES);
          return;
        }
        if (!ALL_SHIFT_CODES.includes(code)) return;
        if (shiftFilterCodes.has(code)) {
          shiftFilterCodes.delete(code);
          if (shiftFilterCodes.size === 0) shiftFilterCodes = new Set(ALL_SHIFT_CODES);
        } else {
          shiftFilterCodes.add(code);
          if (allShiftsSelected()) shiftFilterCodes = new Set(ALL_SHIFT_CODES);
        }
      };

      const isolateReadonlyShift = (code) => {
        if (!ALL_SHIFT_CODES.includes(code)) return;
        shiftFilterCodes = new Set([code]);
      };

      shiftFilterEl.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-shift]");
        if (!btn) return;
        const code = btn.getAttribute("data-shift");
        const editMode = isDprEditMode();
        const run = async () => {
          if (editMode) {
            if (code === "all") return;
            if (!ALL_SHIFT_CODES.includes(code)) return;
            if (shiftFilterCodes.has(code) && shiftFilterCodes.size === 1) return;
            // Flush floor/bottleneck for the shift we are leaving, then switch.
            await flushSnapshotBeforeViewChange();
            shiftFilterCodes = new Set([code]);
            await applyShiftFilterChange({ skipFlush: true });
            return;
          }
          // Readonly All: immediate. Shift chips: wait for possible double-click.
          if (code === "all") {
            if (shiftFilterClickTimer) {
              clearTimeout(shiftFilterClickTimer);
              shiftFilterClickTimer = null;
            }
            toggleReadonlyShift("all");
            await applyReadonlyShiftFilter();
            return;
          }
          if (shiftFilterClickTimer) clearTimeout(shiftFilterClickTimer);
          shiftFilterClickTimer = setTimeout(() => {
            shiftFilterClickTimer = null;
            toggleReadonlyShift(code);
            applyReadonlyShiftFilter().catch((err) => console.error(err));
          }, SHIFT_FILTER_CLICK_MS);
        };
        run().catch((err) => console.error(err));
      });

      shiftFilterEl.addEventListener("dblclick", (e) => {
        if (isDprEditMode()) return;
        const btn = e.target.closest("[data-shift]");
        if (!btn) return;
        const code = btn.getAttribute("data-shift");
        if (code === "all" || !ALL_SHIFT_CODES.includes(code)) return;
        e.preventDefault();
        if (shiftFilterClickTimer) {
          clearTimeout(shiftFilterClickTimer);
          shiftFilterClickTimer = null;
        }
        isolateReadonlyShift(code);
        applyReadonlyShiftFilter().catch((err) => console.error(err));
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
        moreBtn.setAttribute("aria-label", open ? "Hide analytics" : "Show analytics");
        moreBtn.title = open ? "Hide Analytics" : "View Analytics";
        const moreLabel = moreBtn.querySelector(".m-dpr-more__label");
        if (moreLabel) moreLabel.textContent = open ? "Hide Analytics" : "View Analytics";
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
        toggleDprFullscreen(!dprFullscreenMode).catch((err) => {
          console.error(err);
          setStatus(err?.message || "Could not switch fullscreen", true);
        });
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
        const genModal = document.getElementById("dpr-qr-generate-modal");
        const warnModal = document.getElementById("dpr-warning-modal");
        if (genModal && !genModal.classList.contains("dpr-hidden")) {
          closeQrGenerateModal();
          return;
        }
        if (qrModal && !qrModal.classList.contains("dpr-hidden")) {
          closeQrModal();
          return;
        }
        if (warnModal && !warnModal.classList.contains("dpr-hidden")) {
          closeDprWarningModal();
          return;
        }
        if (dprFullscreenMode) {
          toggleDprFullscreen(false).catch((err) => console.error(err));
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
              shiftCode: shiftOf(liveRow),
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
