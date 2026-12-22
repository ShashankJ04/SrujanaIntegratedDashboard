window.MachineDprPage = (() => {
  const token = window.MACHINE_QR_TOKEN || "";
  const OtTime = window.DprOtTime;

  function rememberMachinePath(tok) {
    const cleanTok = String(tok || "").trim();
    if (!cleanTok) return;
    const path = `/machine/${encodeURIComponent(cleanTok)}`;
    try {
      sessionStorage.setItem("sfMachineDprPath", path);
    } catch (_) {
      /* private mode */
    }
    try {
      document.cookie =
        `sf_machine_path=${encodeURIComponent(path)}; path=/; max-age=${30 * 24 * 60 * 60}; SameSite=Lax`;
    } catch (_) {
      /* ignore */
    }
  }

  function todayIso() {
    const t = new Date();
    const y = t.getFullYear();
    const m = String(t.getMonth() + 1).padStart(2, "0");
    const day = String(t.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function isToday(dateStr) {
    const d = String(dateStr || "").trim();
    return d === todayIso();
  }

  function phoneShake(el) {
    if (!el || !isPhone()) return;
    if (window.PhoneUI) PhoneUI.shake(el);
    else {
      el.classList.remove("m-shake");
      void el.offsetWidth;
      el.classList.add("m-shake");
    }
  }

  function setStatus(msg, isError) {
    const el = document.getElementById("machine-dpr-status");
    if (!el) return;
    el.textContent = msg || "";
    el.style.color = isError ? "#b91c1c" : "";
  }

  function phoneToast(msg) {
    if (!window.matchMedia("(max-width: 768px)").matches) return;
    let el = document.getElementById("m-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "m-toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    el.className = "m-toast m-toast--ok";
    el.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path class="m-toast__tick" d="m8 12.5 3 3 5-6.5"/></svg><span></span>';
    el.querySelector("span").textContent = msg;
    void el.offsetWidth;
    el.classList.add("is-in");
    if (navigator.vibrate) navigator.vibrate(10);
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("is-in"), 2500);
  }

  function getSelectedDate() {
    const inp = document.getElementById("mdpr-date");
    const v = inp && inp.value ? String(inp.value).trim() : "";
    return v || todayIso();
  }

  function formatNum(v) {
    if (v === null || v === undefined) return "—";
    const n = Number(v);
    if (Number.isNaN(n)) return "—";
    return n.toLocaleString("en-IN", { maximumFractionDigits: 4, minimumFractionDigits: 0 });
  }

  function formatAny(v) {
    if (v === null || v === undefined) return "—";
    const s = String(v).trim();
    return s === "" ? "—" : s;
  }

  function isNpdPart(partNo) {
    const key = String(partNo || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
    return key === "npd1" || key === "npd001"
      || key === "npd2" || key === "npd002"
      || key === "npd3" || key === "npd003"
      || key === "npd4" || key === "npd004"
      || key === "npdxxx";
  }

  function formatPct(planned, produced) {
    const p = Number(planned);
    if (!Number.isFinite(p) || p <= 0) return { text: "—", low: false, achieved: false };
    if (produced === null || produced === undefined || produced === "")
      return { text: "—", low: false, achieved: false };
    const q = Number(produced);
    if (!Number.isFinite(q)) return { text: "—", low: false, achieved: false };
    const pct = (100 * q) / p;
    const text = `${pct.toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 0 })}%`;
    const low = pct < 70;
    return { text, low, achieved: !low };
  }

  function displayDate(iso) {
    const parts = String(iso || "").split("-");
    if (parts.length !== 3) return iso || "";
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const month = months[Number(parts[1]) - 1] || parts[1];
    return `${Number(parts[2])} ${month} ${parts[0]}`;
  }

  function renderMachineSelect(res) {
    const sel = document.getElementById("mdpr-machine-pick");
    if (!sel) return;
    const pages = Array.isArray(res.machines) ? res.machines : [];
    sel.innerHTML = "";
    if (!pages.length) {
      const opt = document.createElement("option");
      opt.value = token;
      opt.textContent = res.machineLabel || "Machine";
      sel.appendChild(opt);
      return;
    }
    pages.forEach((page) => {
      const opt = document.createElement("option");
      opt.value = page.qrToken || "";
      opt.textContent = page.machineLabel || page.machineId || "Machine";
      if (String(page.qrToken) === token || String(page.machineId) === String(res.machineId)) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    });
    // Open page is not an active press. Leave it out of the list.
    if (token && ![...sel.options].some((o) => o.value === token)) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Select machine";
      opt.selected = true;
      sel.insertBefore(opt, sel.firstChild);
    }
    if (!sel.dataset.bound) {
      sel.dataset.bound = "1";
      sel.addEventListener("change", () => {
        const next = sel.value;
        if (!next || next === token) return;
        rememberMachinePath(next);
        // Through SFUI.go: the picker sheet's history entry must be gone before the page changes.
        const dest = `/machine/${encodeURIComponent(next)}`;
        if (window.SFUI?.go) window.SFUI.go(dest);
        else window.location.assign(dest);
      });
      bindMdprSelectSheet(sel, "Machine");
    }
  }

  function escapeHtml(s) {
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }

  let binCards = [];
  let rejectionTypes = [];
  let binSheetRow = null;
  let binSheetRes = null;
  let binAddInFlight = false;
  /** Reused on Add-to-bin retries until success (maps to dpr_bin_cards.qr_token). */
  let binAddQrToken = "";
  let operatorOptions = null;
  let partOptions = null;
  /** True only after a successful /api/dpr/options load (failed fetches retry). */
  let editListsLoaded = false;
  let editListsInflight = null;
  let machineStatusOptions = null;
  /** Filter shift: "" = All shifts. */
  let activeShift = "";
  let liveReviewDate = "";
  let liveShiftCode = "1";
  let shiftBootstrapped = false;
  /** The one shift selected in the add/edit part sheet. */
  let sheetShiftCodes = ["1"];
  /** Shift the sheet was opened on — used when saving a move. */
  let sheetOpenedShift = "1";
  /** @type {Record<string, { plannedQty: number|null, producedQty: number|null, productionEntryQty: number|null }>} */
  let sheetQtyDraft = {};
  let mdprStaggerOnce = true;
  let mdprPollReloadQueued = false;

  function mdprSheetOpen() {
    return !!(
      document.querySelector(".mdpr-sheet:not([hidden])") ||
      (window.PhoneUI?.anySheetOpen && PhoneUI.anySheetOpen())
    );
  }

  function openMdprSheet(el) {
    if (!el) return;
    // The phone's Back button closes a sheet the same way its Close button does.
    const onBack = el.id === "mdpr-sheet" ? closePartModal : el.id === "mdpr-bin-sheet" ? closeBinSheet : undefined;
    if (window.PhoneUI?.openSheetEl) PhoneUI.openSheetEl(el, { onBack });
    else {
      el.hidden = false;
      document.body.classList.add("m-sheet-open");
    }
  }

  function closeMdprSheet(el) {
    if (!el) return;
    const finishQueued = () => {
      if (!mdprPollReloadQueued) return;
      if (mdprSheetOpen()) return;
      mdprPollReloadQueued = false;
      load();
    };
    if (window.PhoneUI?.closeSheetEl) {
      PhoneUI.closeSheetEl(el);
      window.setTimeout(finishQueued, 280);
      return;
    }
    el.hidden = true;
    if (!document.querySelector(".mdpr-sheet:not([hidden])")) {
      document.body.classList.remove("m-sheet-open");
    }
    finishQueued();
  }

  function bindMdprSelectSheet(sel, title) {
    if (window.PhoneUI?.bindSelectMenu) {
      PhoneUI.bindSelectMenu(sel, title);
      return;
    }
    if (!sel || sel.dataset.mSheetPick === "1" || !window.PhoneUI?.sheet) return;
    sel.dataset.mSheetPick = "1";
    const openPicker = () => {
      const items = [...sel.options].map((o) => ({
        label: (o.textContent || "").trim() || o.value || "(blank)",
        selected: o.selected,
        onPick: () => {
          sel.value = o.value;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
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

  function wrapMdprStepper(input, step) {
    if (!input || input.closest(".m-stepper") || !isPhone()) return;
    const delta = Number(step) > 0 ? Number(step) : 1;
    const wrap = document.createElement("div");
    wrap.className = "m-stepper";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "m-stepper__btn";
    minus.setAttribute("aria-label", "Decrease");
    minus.textContent = "−";
    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "m-stepper__btn";
    plus.setAttribute("aria-label", "Increase");
    plus.textContent = "+";
    const bump = (amount) => {
      const cur = Number(input.value);
      const base = Number.isFinite(cur) ? cur : 0;
      input.value = String(Math.max(0, base + amount));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    minus.addEventListener("click", () => bump(-delta));
    plus.addEventListener("click", () => bump(delta));
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(minus);
    wrap.appendChild(input);
    wrap.appendChild(plus);
  }

  const SHIFT_OPTIONS = [
    { code: "1", label: "1st", window: "6am–2pm" },
    { code: "2", label: "2nd", window: "2pm–10pm" },
    { code: "3", label: "3rd", window: "10pm–6am" },
    { code: "G", label: "General", window: "9am–5:30pm" },
  ];
  const ALL_SHIFT_CODES = SHIFT_OPTIONS.map((s) => s.code);

  function normalizeShiftCode(raw) {
    const code = String(raw || "").trim().toUpperCase();
    return ALL_SHIFT_CODES.includes(code) ? code : "1";
  }

  function orderedShiftCodes(codes) {
    const set = new Set((codes || []).map((c) => normalizeShiftCode(c)));
    return ALL_SHIFT_CODES.filter((c) => set.has(c));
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

  function rowShiftCodes(row) {
    if (Array.isArray(row?.shiftCodes) && row.shiftCodes.length) {
      return orderedShiftCodes(row.shiftCodes);
    }
    return [normalizeShiftCode(row?.shiftCode)];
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
    const c = normalizeShiftCode(code);
    const map = ensureQtyByShift(row);
    if (!map[c]) map[c] = emptyShiftQty();
    return map[c];
  }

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
    row.shiftCodes.forEach((c) => {
      const rid = rawMap[c];
      if (rid == null || rid === "") return;
      const n = Number(rid);
      if (!Number.isFinite(n) || seen.has(n)) return;
      nextMap[c] = rid;
      seen.add(n);
    });
    Object.entries(rawMap).forEach(([code, rid]) => {
      const c = normalizeShiftCode(code);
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

  function normalizeOtFlag(raw) {
    if (raw === true) return "Y";
    const s = String(raw || "").trim().toUpperCase();
    return s === "Y" || s === "1" || s === "TRUE" || s === "YES" || s === "ON" ? "Y" : "N";
  }

  function rowIsOt(row) {
    const raw = row?.otFlag ?? row?.ot_flag;
    return normalizeOtFlag(raw) === "Y";
  }

  function formatOtClock(raw) {
    const match = String(raw || "").trim().match(/^(\d{1,2}):(\d{2})/);
    if (!match) return "";
    let hour = Number(match[1]);
    const minute = match[2];
    const meridiem = hour >= 12 ? "PM" : "AM";
    hour = hour % 12;
    if (hour === 0) hour = 12;
    return `${hour}:${minute} ${meridiem}`;
  }

  function otWindowText(row) {
    const from = formatOtClock(row?.otFrom);
    const to = formatOtClock(row?.otTo);
    if (from && to) return `${from} – ${to}`;
    return "Set the window when you add to bin";
  }

  function otRowIds(row) {
    const ids = [];
    const push = (id) => {
      const n = Number(id);
      if (!Number.isFinite(n) || n <= 0 || ids.includes(n)) return;
      ids.push(n);
    };
    Object.values(row?.idByShift || {}).forEach(push);
    push(row?.id);
    return ids;
  }

  function buildOtBanner(row) {
    const banner = document.createElement("div");
    banner.className = "mdpr-ot-banner";
    banner.setAttribute("role", "status");
    const badge = document.createElement("span");
    badge.className = "mdpr-ot-banner__badge";
    badge.textContent = "OT";
    const copy = document.createElement("span");
    copy.className = "mdpr-ot-banner__copy";
    copy.textContent = `Overtime · ${otWindowText(row)}`;
    banner.append(badge, copy);
    return banner;
  }

  /** One card per part — sibling shift rows become shiftCodes + idByShift + qtyByShift. */
  function mergeShiftSiblingRows(rows) {
    const out = [];
    const map = new Map();
    (rows || []).forEach((raw) => {
      const origCode = normalizeShiftCode(raw.shiftCode);
      const qtyByShift = {};
      Object.entries(raw.qtyByShift || {}).forEach(([code, q]) => {
        if (!q || typeof q !== "object") return;
        qtyByShift[normalizeShiftCode(code)] = {
          plannedQty: q.plannedQty ?? null,
          producedQty: q.producedQty ?? null,
          productionEntryQty: q.productionEntryQty ?? null,
        };
      });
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
      const part = String(row.partNo || "").trim().toLowerCase();
      if (!part) {
        out.push(row);
        return;
      }
      const otKey = `${part}|${normalizeOtFlag(row.otFlag)}`;
      const base = map.get(otKey);
      const overlaps =
        base && rowShiftCodes(row).some((code) => rowShiftCodes(base).includes(code));
      // Same part on the same shift is a separate DPR line (regular vs OT, or two saves).
      if (!base || overlaps) {
        map.set(overlaps ? `${otKey}#${row.id ?? out.length}` : otKey, row);
        out.push(row);
        return;
      }
      rowShiftCodes(row).forEach((code) => {
        if (!base.shiftCodes.includes(code)) base.shiftCodes.push(code);
      });
      Object.entries(row.idByShift || {}).forEach(([code, id]) => {
        if (id != null) base.idByShift[code] = id;
      });
      if (row.id != null) base.idByShift[normalizeShiftCode(row.shiftCode)] = row.id;
      ensureQtyByShift(base);
      Object.entries(row.qtyByShift || {}).forEach(([code, q]) => {
        if (!q || typeof q !== "object") return;
        base.qtyByShift[normalizeShiftCode(code)] = {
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
      if (!base.machineStatus && row.machineStatus) base.machineStatus = row.machineStatus;
      if (!base.remarks && row.remarks) base.remarks = row.remarks;
      if (!base.otFrom && row.otFrom) base.otFrom = row.otFrom;
      if (!base.otTo && row.otTo) base.otTo = row.otTo;
      if (!base.partName && row.partName) base.partName = row.partName;
      if (!base.rmCode && row.rmCode) base.rmCode = row.rmCode;
      if ((base.rmIssued == null || base.rmIssued === "") && row.rmIssued != null) {
        base.rmIssued = row.rmIssued;
      }
      normalizeRowShifts(base);
    });
    return out;
  }

  function defaultSheetShift() {
    if (activeShift) return normalizeShiftCode(activeShift);
    return normalizeShiftCode(liveShiftCode);
  }

  function paintShiftFilter() {
    const root = document.getElementById("mdpr-shift-filter");
    if (!root) return;
    const allOn = !activeShift;
    root.querySelectorAll("[data-shift]").forEach((btn) => {
      const code = btn.getAttribute("data-shift");
      const on = code === "all" ? allOn : activeShift === code;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function setActiveShift(code) {
    const raw = String(code || "").trim().toUpperCase();
    activeShift = raw && ALL_SHIFT_CODES.includes(raw) ? raw : "";
    paintShiftFilter();
  }

  function setSheetShift(code) {
    const next = normalizeShiftCode(code);
    const prev = orderedShiftCodes(sheetShiftCodes)[0] || sheetOpenedShift || "1";
    if (next === prev && sheetQtyDraft[next]) {
      sheetShiftCodes = [next];
      return;
    }
    syncSheetQtyDraftFromDom();
    const carried = sheetQtyDraft[prev] || sheetQtyDraft[next] || emptyShiftQty();
    sheetQtyDraft[next] = {
      plannedQty: carried.plannedQty ?? null,
      producedQty: carried.producedQty ?? null,
      productionEntryQty: carried.productionEntryQty ?? null,
    };
    sheetShiftCodes = [next];
  }

  function readNumInput(inp) {
    if (!inp) return null;
    const raw = String(inp.value || "").trim();
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function ensureSheetQtyDraft() {
    if (!sheetQtyDraft || typeof sheetQtyDraft !== "object") sheetQtyDraft = {};
    orderedShiftCodes(sheetShiftCodes).forEach((c) => {
      if (!sheetQtyDraft[c]) sheetQtyDraft[c] = emptyShiftQty();
    });
    return sheetQtyDraft;
  }

  function paintSheetShiftQty() {
    const host = document.getElementById("mdpr-sheet-shift-qty");
    const pair = document.getElementById("mdpr-sheet-qty-pair");
    if (!host) return;
    ensureSheetQtyDraft();
    const codes = orderedShiftCodes(sheetShiftCodes);
    host.replaceChildren();
    host.hidden = false;

    if (codes.length <= 1) {
      host.hidden = true;
      if (pair) pair.hidden = false;
      const code = codes[0] || "1";
      const q = sheetQtyDraft[code] || emptyShiftQty();
      const pEl = document.getElementById("mdpr-sheet-planned");
      const qEl = document.getElementById("mdpr-sheet-produced");
      if (pEl) pEl.value = q.plannedQty == null ? "" : String(q.plannedQty);
      if (qEl) qEl.value = q.producedQty == null ? "" : String(q.producedQty);
      return;
    }

    if (pair) pair.hidden = true;
    host.className = "ti-dpr-shift-qty-sheet is-multi mdpr-shift-qty-sheet";
    const head = document.createElement("div");
    head.className = "ti-dpr-shift-qty-sheet__head";
    head.innerHTML = "<span></span><span>Planned</span><span>Produced</span>";
    host.appendChild(head);
    codes.forEach((code) => {
      const q = sheetQtyDraft[code] || emptyShiftQty();
      const line = document.createElement("div");
      line.className = "ti-dpr-shift-qty-sheet__line";
      const lab = document.createElement("span");
      lab.className = "ti-dpr-shift-qty-lab";
      lab.textContent = shiftShortLabel(code);
      lab.title = shiftOptionLabel(code);
      const pInp = document.createElement("input");
      pInp.type = "number";
      pInp.min = "0";
      pInp.step = "any";
      pInp.inputMode = "decimal";
      pInp.dataset.shiftCode = code;
      pInp.dataset.qtyField = "plannedQty";
      pInp.setAttribute("aria-label", `${shiftShortLabel(code)} planned`);
      pInp.value = q.plannedQty == null ? "" : String(q.plannedQty);
      pInp.addEventListener("input", () => {
        ensureSheetQtyDraft();
        sheetQtyDraft[code].plannedQty = readNumInput(pInp);
      });
      const qInp = document.createElement("input");
      qInp.type = "number";
      qInp.min = "0";
      qInp.step = "any";
      qInp.inputMode = "decimal";
      qInp.dataset.shiftCode = code;
      qInp.dataset.qtyField = "producedQty";
      qInp.setAttribute("aria-label", `${shiftShortLabel(code)} produced`);
      qInp.value = q.producedQty == null ? "" : String(q.producedQty);
      qInp.addEventListener("input", () => {
        ensureSheetQtyDraft();
        sheetQtyDraft[code].producedQty = readNumInput(qInp);
      });
      line.appendChild(lab);
      if (isPhone()) {
        const wrapStep = (inp) => {
          const wrap = document.createElement("div");
          wrap.className = "m-stepper";
          const minus = document.createElement("button");
          minus.type = "button";
          minus.className = "m-stepper__btn";
          minus.setAttribute("aria-label", "Decrease");
          minus.textContent = "−";
          const plus = document.createElement("button");
          plus.type = "button";
          plus.className = "m-stepper__btn";
          plus.setAttribute("aria-label", "Increase");
          plus.textContent = "+";
          const bump = (delta) => {
            const cur = Number(inp.value);
            const base = Number.isFinite(cur) ? cur : 0;
            inp.value = String(Math.max(0, base + delta));
            inp.dispatchEvent(new Event("input", { bubbles: true }));
          };
          minus.addEventListener("click", () => bump(-1));
          plus.addEventListener("click", () => bump(1));
          wrap.appendChild(minus);
          wrap.appendChild(inp);
          wrap.appendChild(plus);
          return wrap;
        };
        line.appendChild(wrapStep(pInp));
        line.appendChild(wrapStep(qInp));
      } else {
        line.appendChild(pInp);
        line.appendChild(qInp);
      }
      host.appendChild(line);
    });
  }

  function syncSheetQtyDraftFromDom() {
    ensureSheetQtyDraft();
    const codes = orderedShiftCodes(sheetShiftCodes);
    if (codes.length <= 1) {
      const code = codes[0] || "1";
      sheetQtyDraft[code] = {
        plannedQty: sheetQty("mdpr-sheet-planned"),
        producedQty: sheetQty("mdpr-sheet-produced"),
      };
      return sheetQtyDraft;
    }
    const host = document.getElementById("mdpr-sheet-shift-qty");
    host?.querySelectorAll("input[data-shift-code][data-qty-field]").forEach((inp) => {
      const code = normalizeShiftCode(inp.getAttribute("data-shift-code"));
      const field = inp.getAttribute("data-qty-field");
      if (!sheetQtyDraft[code]) sheetQtyDraft[code] = emptyShiftQty();
      sheetQtyDraft[code][field] = readNumInput(inp);
    });
    return sheetQtyDraft;
  }

  function closeSheetShiftMenu() {
    if (window.PhoneUI?.closeAnchoredMenu) PhoneUI.closeAnchoredMenu();
  }

  function paintSheetShifts() {
    const sel = document.getElementById("mdpr-sheet-shift");
    if (!sel) return;
    const code = orderedShiftCodes(sheetShiftCodes.length ? sheetShiftCodes : [defaultSheetShift()])[0] || "1";
    sheetShiftCodes = [code];
    if (sel.dataset.filled !== "1") {
      sel.innerHTML = "";
      SHIFT_OPTIONS.forEach((s) => {
        const opt = document.createElement("option");
        opt.value = s.code;
        opt.textContent = shiftShortLabel(s.code);
        opt.title = shiftOptionLabel(s.code);
        sel.appendChild(opt);
      });
      sel.dataset.filled = "1";
      sel.addEventListener("change", () => {
        setSheetShift(sel.value);
        paintSheetShiftQty();
      });
    }
    sel.value = code;
    bindMdprSelectSheet(sel, "Shift");
  }

  function earliestEditableDate() {
    const today = todayIso();
    const live = String(liveReviewDate || today);
    return live < today ? live : today;
  }

  function canFloorEditDate(res) {
    return String(res.date || "") >= earliestEditableDate();
  }

  function canEdit(res) {
    return !!window.DPR_EDIT_ALLOWED && canFloorEditDate(res);
  }

  /** Guest / non-editor: limited floor fields via machine QR token. */
  function canGuestFloorEdit(res) {
    return !window.DPR_EDIT_ALLOWED && canFloorEditDate(res);
  }

  function canBin() {
    return !!(window.MACHINE_BIN_ALLOWED || window.DPR_EDIT_ALLOWED);
  }

  function previousIsoDate(iso) {
    const parts = String(iso || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return "";
    const dt = new Date(parts[0], parts[1] - 1, parts[2]);
    dt.setDate(dt.getDate() - 1);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const day = String(dt.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function canStartBin(res) {
    const d = String(res.date || "");
    if (d === todayIso() || (liveReviewDate && d === liveReviewDate)) return true;
    // DPR+ can still add to a bin on the previous production day, for one extra day.
    return !!window.DPR_EDIT_ALLOWED && d === previousIsoDate(earliestEditableDate());
  }

  async function ensureEditLists() {
    if (editListsLoaded && operatorOptions && partOptions && machineStatusOptions) {
      return;
    }
    if (editListsInflight) return editListsInflight;
    editListsInflight = (async () => {
      try {
        const options = await ApiClient.getDprOptions();
        const parts = Array.isArray(options.parts) ? options.parts : [];
        if (!parts.length) {
          throw new Error("Part list came back empty — try again");
        }
        operatorOptions = options.operators || [];
        partOptions = parts;
        machineStatusOptions = Array.isArray(options.machineStatuses)
          ? options.machineStatuses
          : [];
        // Native <datalist> is skipped on purpose: Android WebView never shows it.
        // Suggestions are rendered by bindPartSuggest() instead.
        document.getElementById("mdpr-parts")?.remove();
        editListsLoaded = true;
      } catch (err) {
        editListsLoaded = false;
        operatorOptions = null;
        partOptions = null;
        machineStatusOptions = null;
        throw err;
      } finally {
        editListsInflight = null;
      }
    })();
    return editListsInflight;
  }

  function closePartSuggest() {
    if (window.PhoneUI?.closeTextSuggest) PhoneUI.closeTextSuggest();
  }

  function bindPartSuggest() {
    const inp = document.getElementById("mdpr-sheet-part");
    if (!inp || !window.PhoneUI?.bindTextSuggest) return;
    PhoneUI.bindTextSuggest(inp, () => partOptions || [], {
      ariaLabel: "Part suggestions",
    });
  }

  function fillOperatorSelect(sel, row) {
    sel.innerHTML = "";
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "Select operator";
    sel.appendChild(blank);
    (operatorOptions || []).forEach((op) => {
      const opt = document.createElement("option");
      opt.value = String(op.id);
      opt.textContent = op.label || String(op.id);
      sel.appendChild(opt);
    });
    sel.value = row.operatorId == null ? "" : String(row.operatorId);
  }

  function formatMachineStatus(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const hit = (machineStatusOptions || []).find((o) => {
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
    const cur = String(selected || "").trim();
    sel.innerHTML = "";
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "—";
    sel.appendChild(blank);
    (machineStatusOptions || []).forEach((opt) => {
      const code = String(opt.code || "").trim();
      if (!code) return;
      const o = document.createElement("option");
      o.value = code;
      o.textContent = String(opt.label || code);
      sel.appendChild(o);
    });
    if (cur && !(machineStatusOptions || []).some((o) => String(o.code).toLowerCase() === cur.toLowerCase())) {
      const extra = document.createElement("option");
      extra.value = cur;
      extra.textContent = cur;
      sel.appendChild(extra);
    }
    sel.value = cur;
  }

  function setSheetFloorMode(floorOnly) {
    const sheet = document.getElementById("mdpr-sheet");
    if (!sheet) return;
    sheet.classList.toggle("mdpr-sheet--floor", !!floorOnly);
    const title = document.getElementById("mdpr-sheet-title");
    if (title && floorOnly) title.textContent = "Edit floor fields";
  }

  function binTagUrl(bin) {
    const params = new URLSearchParams();
    if (bin.status === "posted" && bin.binsCount) params.set("bins", String(bin.binsCount));
    const qs = params.toString();
    return `/bin/${encodeURIComponent(bin.qrToken)}/tag${qs ? `?${qs}` : ""}`;
  }

  const printPath =
    "M7 3h10v4h2a2 2 0 0 1 2 2v6h-4v6H7v-6H3V9a2 2 0 0 1 2-2h2V3zm2 2v2h6V5H9zm6 14v-4H9v4h6zM5 11v2h2v-2H5z";
  const qrPath =
    "M3 3h8v8H3V3zm2 2v4h4V5H5zm8-2h8v8h-8V3zm2 2v4h4V5h-4zM3 13h8v8H3v-8zm2 2v4h4v-4H5zm13-2h3v3h-3v-3zm-5 0h3v3h-3v-3zm2 2h3v3h-3v-3zm3 3h3v3h-3v-3zm-5 0h3v3h-3v-3z";

  function isPhone() {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  function tagIcon(label, path, onClick, glyph) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mdpr-tag-icon" + (isPhone() ? " m-act" : "");
    btn.setAttribute("aria-label", label);
    if (isPhone() && glyph) {
      const word = label.replace(/\s+tag$/i, "");
      btn.innerHTML =
        `<svg class="m-ico" aria-hidden="true"><use href="#i-${glyph}"></use></svg><span>${word}</span>`;
    } else {
      btn.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="${path}"/></svg>`;
    }
    btn.addEventListener("click", onClick);
    return btn;
  }

  function printBinTag(bin) {
    window.SFUI.printUrl(binTagUrl(bin));
  }

  function lossNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function binHasLosses(bin) {
    if (!bin) return false;
    if (
      lossNum(bin.sfRejectNos) > 0 ||
      lossNum(bin.sfRejectKg) > 0 ||
      lossNum(bin.wastageNos) > 0 ||
      lossNum(bin.wastageKg) > 0 ||
      lossNum(bin.scrapKg) > 0
    ) {
      return true;
    }
    return (bin.reasons || []).some((r) => lossNum(r.quantity) > 0);
  }

  function appendBinLosses(parent, bin) {
    if (!binHasLosses(bin)) return;
    const box = document.createElement("div");
    box.className = "mdpr-bin-losses";
    const bits = [];
    if (lossNum(bin.sfRejectNos) > 0 || lossNum(bin.sfRejectKg) > 0) {
      bits.push(
        `SF rej ${formatNum(bin.sfRejectNos)} nos / ${formatNum(bin.sfRejectKg)} kg`
      );
    }
    if (lossNum(bin.wastageNos) > 0 || lossNum(bin.wastageKg) > 0) {
      bits.push(
        `Setup ${formatNum(bin.wastageNos)} nos / ${formatNum(bin.wastageKg)} kg`
      );
    }
    if (lossNum(bin.scrapKg) > 0) {
      bits.push(`Scrap ${formatNum(bin.scrapKg)} kg`);
    }
    if (bits.length) {
      const line = document.createElement("p");
      line.className = "mdpr-bin-losses-line";
      line.textContent = bits.join(" · ");
      box.appendChild(line);
    }
    const reasons = (bin.reasons || []).filter((r) => lossNum(r.quantity) > 0);
    if (reasons.length) {
      const chips = document.createElement("div");
      chips.className = "mdpr-bin-chips";
      reasons.forEach((r) => {
        const chip = document.createElement("span");
        chip.className = "mdpr-bin-chip";
        chip.textContent = `${r.label || "Reason"} · ${formatNum(r.quantity)}`;
        chips.appendChild(chip);
      });
      box.appendChild(chips);
    }
    parent.appendChild(box);
  }

  function binMatchesRow(c, row) {
    if (c.status === "void") return false;
    const ids = new Set();
    if (row.id != null) ids.add(Number(row.id));
    if (row.reviewId != null) ids.add(Number(row.reviewId));
    Object.values(row.idByShift || {}).forEach((id) => {
      if (id != null && id !== "") ids.add(Number(id));
    });
    if (c.reviewId != null && ids.size) {
      return ids.has(Number(c.reviewId));
    }
    return (
      String(c.partNo) === String(row.partNo || "") &&
      String(c.shiftCode || "") === String(row.shiftCode || "") &&
      String(c.otFlag || "N") === String(row.otFlag || "N")
    );
  }

  function appendPartBins(card, row, res) {
    const mine = binCards.filter((c) => binMatchesRow(c, row));
    const reviewId = row.id != null ? Number(row.id) : null;
    const forGate =
      reviewId != null ? mine.filter((c) => Number(c.reviewId) === reviewId) : mine;
    const shiftPlanned =
      activeShift && rowShiftCodes(row).includes(activeShift)
        ? getShiftQty(row, activeShift).plannedQty
        : row.plannedQty;
    const planned = Number(shiftPlanned) || 0;
    const postedSum = forGate
      .filter((c) => c.status === "posted")
      .reduce(
        (sum, c) =>
          sum +
          (Number(c.producedQty) || 0) +
          (Number(c.sfRejectNos) || 0) +
          (Number(c.wastageNos) || 0),
        0
      );
    const underPlan = postedSum < planned;
    const canAdd = canBin() && canStartBin(res) && underPlan;
    const wrap = document.createElement("div");
    wrap.className = "mdpr-add-bin";
    if (canAdd) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mdpr-save";
      btn.innerHTML =
        '<svg class="m-ico mdpr-save-ico" aria-hidden="true"><use href="#i-plus"></use></svg><span>Add to bin</span>';
      btn.addEventListener("click", () => {
        openBinSheet(row, res).catch((err) => setStatus(err.message || "Could not open", true));
      });
      wrap.appendChild(btn);
    }
    mine.forEach((bin) => {
      const line = document.createElement("div");
      line.className = "mdpr-bin-line";
      const copy = document.createElement("div");
      copy.className = "mdpr-bin-line-copy";
      const label = document.createElement("span");
      label.textContent =
        bin.status === "posted"
          ? `${bin.lotNo || "Posted"} · ${formatNum(bin.producedQty)} nos`
          : "Waiting at the scale";
      copy.appendChild(label);
      appendBinLosses(copy, bin);
      line.appendChild(copy);
      if (bin.qrToken) {
        const actions = document.createElement("div");
        actions.className = "mdpr-tag-actions";
        // Same-window navigation keeps PWA history (no splash / no quit-on-back).
        actions.append(
          tagIcon("Bin tag", qrPath, () => {
            window.location.assign(binTagUrl(bin));
          }, "qr")
        );
        actions.append(tagIcon("Print tag", printPath, () => printBinTag(bin), "printer"));
        line.appendChild(actions);
      }
      wrap.appendChild(line);
    });
    if (canAdd || mine.length) card.appendChild(wrap);
  }

  let sheetRow = null;
  let sheetRes = null;

  function setSheetHint(text, isError) {
    const el = document.getElementById("mdpr-sheet-hint");
    if (!el) return;
    el.textContent = text || "";
    el.style.color = isError ? "#b91c1c" : "";
  }

  function sheetQty(id) {
    const el = document.getElementById(id);
    const raw = el ? String(el.value || "").trim() : "";
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function paintSheetTools(tools, selected) {
    const sel = document.getElementById("mdpr-sheet-tool");
    if (!sel) return;
    sel.innerHTML = "";
    const list = (tools || []).map((tool) => String(tool || "").trim()).filter(Boolean);
    if (!list.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No tool";
      sel.appendChild(opt);
      return;
    }
    list.forEach((toolNo) => {
      const opt = document.createElement("option");
      opt.value = toolNo;
      opt.textContent = toolNo;
      if (String(selected || "") === toolNo) opt.selected = true;
      sel.appendChild(opt);
    });
    if (!sel.value) sel.value = list[0];
  }

  function setSheetPartName(text) {
    const nameEl = document.getElementById("mdpr-sheet-name");
    if (!nameEl) return;
    const v = String(text || "").trim();
    nameEl.textContent = v;
    nameEl.hidden = !v;
  }

  async function loadSheetTools() {
    const partNo = document.getElementById("mdpr-sheet-part").value.trim();
    const hit = (partOptions || []).find(
      (part) => String(part.part_no || "").trim().toLowerCase() === partNo.toLowerCase()
    );
    if (hit) setSheetPartName(hit.part_name || "");
    else if (sheetRow && String(sheetRow.partNo || "") === partNo) setSheetPartName(sheetRow.partName || "");
    else setSheetPartName("");
    if (!partNo) {
      paintSheetTools([], null);
      setSheetHint("Choose a part to load tools.");
      return;
    }
    if (isNpdPart(partNo)) {
      paintSheetTools([], null);
      setSheetHint("NPD part — tool not required.");
      return;
    }
    setSheetHint("Loading tools…");
    try {
      syncSheetQtyDraftFromDom();
      const planned = orderedShiftCodes(sheetShiftCodes).reduce((sum, code) => {
        const q = sheetQtyDraft[code];
        const n = q && q.plannedQty != null ? Number(q.plannedQty) : 0;
        return sum + (Number.isFinite(n) ? n : 0);
      }, 0);
      const data = await ApiClient.getDprDerived(
        partNo,
        planned,
        sheetRes && sheetRes.date,
        document.getElementById("mdpr-sheet-tool").value
      );
      const tools = Array.isArray(data.tools) ? data.tools : [];
      paintSheetTools(tools, data.toolNo || (sheetRow && sheetRow.toolNo));
      setSheetHint(tools.length ? "Tool loaded." : "No active tools for this part.");
    } catch (err) {
      setSheetHint(err.message || "Could not load tools.", true);
    }
  }

  async function openPartModal(row, res, opts = {}) {
    const floorOnly = !!opts.floorOnly || (!window.DPR_EDIT_ALLOWED && !!row);
    if (floorOnly && !row) return;
    sheetRow = row;
    sheetRes = res;
    try {
      await ensureEditLists();
    } catch (err) {
      setStatus(err.message || "Could not load edit lists", true);
      return;
    }
    setSheetFloorMode(floorOnly);
    document.getElementById("mdpr-sheet-title").textContent = floorOnly
      ? "Edit floor fields"
      : row
        ? "Edit part"
        : "New part";
    document.getElementById("mdpr-sheet-part").value = row ? row.partNo || "" : "";
    setSheetPartName(row ? row.partName || "" : "");
    closeSheetShiftMenu();
    const openedCodes = row ? rowShiftCodes(normalizeRowShifts(row)) : [defaultSheetShift()];
    const preferred =
      activeShift && openedCodes.includes(normalizeShiftCode(activeShift))
        ? normalizeShiftCode(activeShift)
        : openedCodes[0] || defaultSheetShift();
    sheetOpenedShift = preferred;
    sheetShiftCodes = [preferred];
    sheetQtyDraft = {};
    if (row) {
      normalizeRowShifts(row);
      Object.entries(row.qtyByShift || {}).forEach(([code, q]) => {
        sheetQtyDraft[normalizeShiftCode(code)] = {
          plannedQty: q?.plannedQty ?? null,
          producedQty: q?.producedQty ?? null,
          productionEntryQty: q?.productionEntryQty ?? null,
        };
      });
      sheetShiftCodes.forEach((c) => {
        if (!sheetQtyDraft[c]) sheetQtyDraft[c] = emptyShiftQty();
      });
    } else {
      sheetShiftCodes.forEach((c) => {
        sheetQtyDraft[c] = emptyShiftQty();
      });
    }
    paintSheetShifts();
    paintSheetShiftQty();
    const op = document.getElementById("mdpr-sheet-op");
    fillOperatorSelect(op, row || {});
    document.getElementById("mdpr-sheet-remarks").value = row ? row.remarks || "" : "";
    const floorTools = Array.isArray(row && row.tools) ? row.tools.slice() : [];
    if (row && row.toolNo && !floorTools.some((t) => String(t) === String(row.toolNo))) {
      floorTools.unshift(row.toolNo);
    }
    paintSheetTools(floorOnly ? floorTools : row && row.tools, row && row.toolNo);
    fillMachineStatusSelect(document.getElementById("mdpr-sheet-status"), row && row.machineStatus);
    setSheetHint(
      floorOnly
        ? "Update operator, tool, or machine status."
        : row && row.partNo
          ? ""
          : "Choose a part to load tools."
    );
    bindMdprSelectSheet(document.getElementById("mdpr-sheet-op"), "Operator");
    bindMdprSelectSheet(document.getElementById("mdpr-sheet-tool"), "Tool");
    bindMdprSelectSheet(document.getElementById("mdpr-sheet-status"), "Machine status");
    if (!floorOnly) {
      wrapMdprStepper(document.getElementById("mdpr-sheet-planned"), 1000);
      wrapMdprStepper(document.getElementById("mdpr-sheet-produced"), 1);
    }
    openMdprSheet(document.getElementById("mdpr-sheet"));
    // Floor edit uses tools already on the row. /dpr/derived requires a login and would redirect.
    if (!floorOnly && row && row.partNo) loadSheetTools();
  }

  function closePartModal() {
    closeSheetShiftMenu();
    closePartSuggest();
    closeMdprSheet(document.getElementById("mdpr-sheet"));
    setSheetFloorMode(false);
    sheetRow = null;
    sheetRes = null;
  }

  async function saveSheet() {
    if (!sheetRes) return;
    const floorOnly = document.getElementById("mdpr-sheet")?.classList.contains("mdpr-sheet--floor");
    const opRaw = document.getElementById("mdpr-sheet-op").value;
    const toolNo = document.getElementById("mdpr-sheet-tool").value || null;
    const machineStatus = document.getElementById("mdpr-sheet-status")?.value || null;

    if (floorOnly) {
      const openedId = sheetRow
        ? sheetRow.idByShift?.[sheetOpenedShift] || sheetRow.id || null
        : null;
      if (!openedId) {
        setSheetHint("This line cannot be edited.", true);
        return;
      }
      setSheetHint("Saving…");
      try {
        await ApiClient.putMachineProduced(token, {
          reviewDate: sheetRes.date,
          rowId: Number(openedId),
          operatorId: opRaw ? Number(opRaw) : null,
          toolNo,
          updateToolNo: true,
          machineStatus,
        });
        closePartModal();
        await load();
        setStatus("Saved.");
        phoneToast("Saved");
      } catch (err) {
        setSheetHint(err.message || "Could not save", true);
      }
      return;
    }

    const partNo = document.getElementById("mdpr-sheet-part").value.trim();
    if (!partNo) {
      setSheetHint("Enter a part number.", true);
      phoneShake(document.getElementById("mdpr-sheet-part"));
      return;
    }
    const code = orderedShiftCodes(sheetShiftCodes)[0] || "";
    if (!code) {
      setSheetHint("Select a shift.", true);
      phoneShake(document.getElementById("mdpr-sheet-shift"));
      return;
    }
    syncSheetQtyDraftFromDom();
    const baseFields = {
      partNo,
      operatorId: opRaw ? Number(opRaw) : null,
      remarks: document.getElementById("mdpr-sheet-remarks").value,
      toolNo,
      machineStatus,
    };
    setSheetHint("Saving…");
    try {
      const openedId = sheetRow
        ? sheetRow.idByShift?.[sheetOpenedShift] || sheetRow.id || null
        : null;
      const q = sheetQtyDraft[code] || emptyShiftQty();
      const fields = {
        ...baseFields,
        plannedQty: q.plannedQty == null ? 0 : q.plannedQty,
        producedQty: q.producedQty,
      };
      if (openedId) {
        await ApiClient.putMachineProduced(token, {
          reviewDate: sheetRes.date,
          rowId: Number(openedId),
          shiftCode: code,
          updateToolNo: true,
          ...fields,
        });
      } else {
        await ApiClient.saveDprRow({
          id: null,
          reviewDate: sheetRes.date,
          machineId: sheetRes.machineId,
          shiftCode: code,
          ...fields,
        });
      }

      closePartModal();
      await load();
      setStatus("Saved.");
      phoneToast("Saved");
    } catch (err) {
      setSheetHint(err.message || "Could not save", true);
    }
  }

  function setBinSheetHint(text, isError) {
    const el = document.getElementById("mdpr-bin-sheet-hint");
    if (!el) return;
    el.textContent = text || "";
    el.style.color = isError ? "#b91c1c" : "";
  }

  function syncBinSf() {
    const reasonsEl = document.getElementById("mdpr-bin-reasons");
    const sfEl = document.getElementById("mdpr-bin-sf");
    if (!reasonsEl || !sfEl) return;
    let sum = 0;
    reasonsEl.querySelectorAll("[name=reasonQty]").forEach((input) => {
      sum += Number(input.value) || 0;
    });
    sfEl.textContent = String(sum);
  }

  function addBinReason(prefill) {
    const reasonsEl = document.getElementById("mdpr-bin-reasons");
    if (!reasonsEl) return;
    const row = document.createElement("div");
    row.className = "mdpr-reason-row";
    const sel = document.createElement("select");
    sel.name = "reasonType";
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "Rejection type";
    sel.appendChild(blank);
    (rejectionTypes || []).forEach((type) => {
      const opt = document.createElement("option");
      opt.value = String(type.id);
      opt.textContent = type.label || String(type.id);
      sel.appendChild(opt);
    });
    if (prefill && prefill.rejectionTypeId != null) {
      sel.value = String(prefill.rejectionTypeId);
    }
    const qty = document.createElement("input");
    qty.name = "reasonQty";
    qty.type = "number";
    qty.min = "0";
    qty.step = "1";
    qty.value = prefill && prefill.quantity != null ? String(prefill.quantity) : "0";
    qty.setAttribute("aria-label", "Rejection quantity");
    qty.addEventListener("input", syncBinSf);
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mdpr-linkish";
    del.textContent = "Remove";
    del.addEventListener("click", () => {
      row.remove();
      syncBinSf();
    });
    row.append(sel, qty, del);
    reasonsEl.appendChild(row);
    syncBinSf();
  }

  function collectBinLosses() {
    const reasons = [];
    document.querySelectorAll("#mdpr-bin-reasons .mdpr-reason-row").forEach((row) => {
      const rejectionTypeId = Number(row.querySelector("[name=reasonType]")?.value);
      const quantity = Number(row.querySelector("[name=reasonQty]")?.value);
      if (rejectionTypeId > 0 && quantity > 0) reasons.push({ rejectionTypeId, quantity });
    });
    return {
      // ERP production entry locks SF/wastage kg at 0.
      sfRejectKg: 0,
      wastageNos: Number(document.getElementById("mdpr-bin-waste-nos")?.value || 0),
      wastageKg: 0,
      scrapQty: Number(document.getElementById("mdpr-bin-scrap")?.value || 0),
      reasons,
    };
  }

  function defaultBinCategoryEcsId(partNo) {
    const part = String(partNo || "").trim().toUpperCase();
    return part.startsWith("NPD-") ? "6" : "8";
  }

  async function fillBinHeatSelect(partNo, productionDate) {
    const heatSel = document.getElementById("mdpr-bin-heat");
    if (!heatSel) return;
    heatSel.innerHTML = "";
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "Select RM batch";
    heatSel.appendChild(blank);
    try {
      const payload = await ApiClient.getMachineRmBatches(token, partNo, productionDate);
      const heats = payload.heats || [];
      heats.forEach((heat) => {
        const opt = document.createElement("option");
        // ERP Production Entry: heat----nos----kg ; value carries rdId for PD_RDID.
        opt.value = String(heat.rdId || heat.heatNo || "");
        opt.dataset.heatNo = heat.heatNo || "";
        const nos =
          heat.pieces != null && heat.pieces !== ""
            ? String(Math.round(Number(heat.pieces)))
            : "";
        const kg =
          heat.kg != null && heat.kg !== ""
            ? String(Number(heat.kg))
            : "";
        opt.textContent = [heat.heatNo, nos, kg].filter(Boolean).join("----");
        heatSel.appendChild(opt);
      });
      if (heats.length === 1) {
        heatSel.value = String(heats[0].rdId || heats[0].heatNo || "");
        heatSel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if (!heats.length) {
        setBinSheetHint("No RM batch is issued for this part on the schedule.", true);
      }
    } catch (err) {
      setBinSheetHint(err.message || "Could not load RM batches", true);
    }
    bindMdprSelectSheet(heatSel, "RM batch");
  }

  async function openBinSheet(row, res) {
    binSheetRow = row;
    binSheetRes = res;
    binAddQrToken = "";
    binAddInFlight = false;
    const saveBtnOpen = document.getElementById("mdpr-bin-sheet-save");
    if (saveBtnOpen) saveBtnOpen.disabled = false;
    const meta = document.getElementById("mdpr-bin-sheet-meta");
    if (meta) {
      meta.textContent = `${row.partNo || ""}${row.partName ? ` · ${row.partName}` : ""}`;
    }
    const form = document.getElementById("mdpr-bin-sheet-form");
    if (form) form.reset();
    ["mdpr-bin-waste-nos", "mdpr-bin-scrap"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = "0";
    });
    const reasonsEl = document.getElementById("mdpr-bin-reasons");
    if (reasonsEl) reasonsEl.innerHTML = "";
    syncBinSf();

    const otWrap = document.getElementById("mdpr-bin-ot");
    const otFromHost = document.getElementById("mdpr-bin-ot-from");
    const otToHost = document.getElementById("mdpr-bin-ot-to");
    const lineIsOt = rowIsOt(row);
    if (otWrap) {
      otWrap.hidden = !lineIsOt;
      otWrap.toggleAttribute("hidden", !lineIsOt);
      otWrap.setAttribute("aria-hidden", lineIsOt ? "false" : "true");
    }
    if (lineIsOt && OtTime) {
      // Prefill from the DPR line; operator can still change the window per bin.
      OtTime.mountOtTimeHost(otFromHost, row.otFrom || "", "OT from");
      OtTime.mountOtTimeHost(otToHost, row.otTo || "", "OT to");
    } else {
      if (otFromHost) otFromHost.innerHTML = "";
      if (otToHost) otToHost.innerHTML = "";
    }

    const opWrap = document.getElementById("mdpr-bin-op-wrap");
    const opSel = document.getElementById("mdpr-bin-op");
    const needsOperator = !(row.operatorId && Number(row.operatorId) > 0);
    if (opWrap && opSel) {
      try {
        await ensureEditLists();
      } catch (err) {
        setBinSheetHint(err.message || "Could not load operators", true);
      }
      fillOperatorSelect(opSel, row || {});
      opSel.required = true;
      opWrap.hidden = false;
      setBinSheetHint(
        lineIsOt
          ? needsOperator
            ? "This line is overtime. Set the OT window, then an operator and RM batch."
            : "This line is overtime. Set From and To, confirm operator, then pick the RM batch."
          : needsOperator
            ? "Select an operator and RM batch, then enter losses (optional)."
            : "Confirm operator, select the RM batch. Losses are optional."
      );
    } else {
      setBinSheetHint(
        lineIsOt
          ? "This line is overtime. Set From and To, then pick the RM batch."
          : "Select the RM batch. Losses are optional."
      );
    }
    bindMdprSelectSheet(opSel, "Operator");
    const catSel = document.getElementById("mdpr-bin-category");
    if (catSel) {
      catSel.value = defaultBinCategoryEcsId(row.partNo);
      bindMdprSelectSheet(catSel, "Category");
    }
    await fillBinHeatSelect(row.partNo, res.date);
    openMdprSheet(document.getElementById("mdpr-bin-sheet"));
    if (needsOperator && opSel) opSel.focus();
    else document.getElementById("mdpr-bin-heat")?.focus();
  }

  function closeBinSheet() {
    OtTime?.closeOtTimePopover?.({ skipCommit: true });
    closeMdprSheet(document.getElementById("mdpr-bin-sheet"));
    binSheetRow = null;
    binSheetRes = null;
    binAddQrToken = "";
    binAddInFlight = false;
    const saveBtn = document.getElementById("mdpr-bin-sheet-save");
    if (saveBtn) saveBtn.disabled = false;
  }

  function newBinQrToken() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }

  async function confirmAddToBin() {
    if (!binSheetRow || !binSheetRes || binAddInFlight) return;
    const row = binSheetRow;
    const res = binSheetRes;
    const opWrap = document.getElementById("mdpr-bin-op-wrap");
    const opSel = document.getElementById("mdpr-bin-op");
    const saveBtn = document.getElementById("mdpr-bin-sheet-save");
    let operatorId = 0;
    if (opSel && opWrap && !opWrap.hidden) {
      operatorId = Number(opSel.value) || 0;
    } else if (row.operatorId) {
      operatorId = Number(row.operatorId) || 0;
    }
    if (!operatorId) {
      setBinSheetHint("Select an operator.", true);
      if (opSel) {
        phoneShake(opSel);
        opSel.focus();
      }
      return;
    }
    const heatSel = document.getElementById("mdpr-bin-heat");
    const rdId = Number(heatSel?.value || 0) || 0;
    const heatNo = String(heatSel?.selectedOptions?.[0]?.dataset?.heatNo || heatSel?.value || "").trim();
    if (!rdId && !heatNo) {
      setBinSheetHint("Select an RM batch.", true);
      if (heatSel) {
        phoneShake(heatSel);
        heatSel.focus();
      }
      return;
    }
    let otPayload = null;
    if (rowIsOt(row)) {
      const from = OtTime?.readOtTimeHost?.(document.getElementById("mdpr-bin-ot-from")) || "";
      const to = OtTime?.readOtTimeHost?.(document.getElementById("mdpr-bin-ot-to")) || "";
      if (!from || !to) {
        setBinSheetHint("Enter overtime From and To.", true);
        phoneShake(document.getElementById("mdpr-bin-ot"));
        return;
      }
      if (from >= to) {
        setBinSheetHint("OT From must be earlier than OT To.", true);
        phoneShake(document.getElementById("mdpr-bin-ot"));
        return;
      }
      const ids = otRowIds(row);
      if (!ids.length) {
        setBinSheetHint("This overtime line is not saved on the DPR yet.", true);
        return;
      }
      otPayload = { otFrom: from, otTo: to, otRowIds: ids };
    }
    const losses = collectBinLosses();
    const ecsId = Number(document.getElementById("mdpr-bin-category")?.value || 0) || undefined;
    if (!binAddQrToken) binAddQrToken = newBinQrToken();
    binAddInFlight = true;
    if (saveBtn) saveBtn.disabled = true;
    setBinSheetHint("Adding to bin…");
    try {
      await ApiClient.postMachineBinCard(token, {
        productionDate: res.date,
        operatorId,
        partNo: row.partNo,
        heatNo,
        rdId: rdId || undefined,
        ecsId,
        reviewId: Number(row.id) || undefined,
        qrToken: binAddQrToken,
        shiftCode: normalizeShiftCode(
          (activeShift && rowShiftCodes(row).includes(activeShift) && activeShift) ||
            row.shiftCode ||
            activeShift ||
            liveShiftCode
        ),
        machineQty: row.plannedQty,
        ...losses,
        ...(otPayload || {}),
      });
      binAddQrToken = "";
      closeBinSheet();
      await load();
      setStatus("Added to bin. Print the tag and drop it in.");
      phoneToast("Added to bin");
    } catch (e) {
      setBinSheetHint(e.message || "Could not add to the bin", true);
      if (saveBtn) saveBtn.disabled = false;
    } finally {
      binAddInFlight = false;
    }
  }

  function render(res) {
    const cards = document.getElementById("machine-dpr-cards");
    if (!cards) return;

    cards.innerHTML = "";
    renderMachineSelect(res);
    const dayTotal = document.getElementById("mdpr-day-total");
    if (dayTotal) {
      dayTotal.hidden = false;
      dayTotal.replaceChildren();
      const plannedBit = document.createElement("span");
      plannedBit.className = "mdpr-day-planned";
      plannedBit.textContent = `Day · Planned ${formatNum(res.dayPlanned)}`;
      const producedBit = document.createElement("span");
      producedBit.className = "mdpr-day-produced";
      producedBit.textContent = `Produced ${formatNum(res.dayProduced)}`;
      dayTotal.append(plannedBit, producedBit);
    }
    const main = document.querySelector(".mdpr-toolbar-main");
    const board = document.querySelector(".mdpr-toolbar");
    (main || board)?.querySelector(".mdpr-part-actions")?.remove();
    if (canEdit(res)) {
      const actions = document.createElement("div");
      actions.className = "mdpr-part-actions";
      const add = document.createElement("button");
      add.type = "button";
      add.className = "mdpr-add-part mdpr-add-part--icon";
      add.setAttribute("aria-label", "Add new");
      add.title = "Add new";
      add.innerHTML = '<svg class="m-ico" aria-hidden="true"><use href="#i-plus"></use></svg>';
      add.addEventListener("click", () => {
        openPartModal(null, res).catch((err) => setStatus(err.message || "Could not open edit", true));
      });
      actions.appendChild(add);
      (main || board || cards).appendChild(actions);
    }
    paintShiftFilter();

    const rows = res.rows || [];
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "mdpr-empty";
      const shown = displayDate(res.date);
      const scope = activeShift ? "this shift" : "any shift";
      if (isPhone()) {
        empty.innerHTML =
          '<svg class="m-ico m-ico--40" aria-hidden="true"><use href="#i-inbox"></use></svg>' +
          `<p>No parts saved for ${scope} on ${shown}.</p>`;
      } else {
        empty.textContent = `No parts saved for ${scope} on ${shown}.`;
      }
      const latest = String(res.latestDate || "");
      if (latest && latest !== String(res.date || "")) {
        if (!isPhone()) empty.appendChild(document.createElement("br"));
        const note = document.createElement(isPhone() ? "p" : "span");
        note.textContent = `Parts for this machine were last saved on ${displayDate(latest)}.`;
        empty.appendChild(note);
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "mdpr-empty-jump";
        jump.textContent = `Show ${displayDate(latest)}`;
        jump.addEventListener("click", () => {
          const dateInp = document.getElementById("mdpr-date");
          if (dateInp) dateInp.value = latest;
          load();
        });
        empty.appendChild(document.createElement("br"));
        empty.appendChild(jump);
      }
      cards.appendChild(empty);
      return;
    }

    const editing = canEdit(res);
    const guestEdit = canGuestFloorEdit(res);
    const cardRows = mergeShiftSiblingRows(rows);
    cardRows.forEach((row) => {
      normalizeRowShifts(row);
      const card = document.createElement("article");
      card.className = "mdpr-card mdpr-card--line";

      const titleText = row.partName || "Part";
      const partNoText = row.partNo || "—";
      const codes = rowShiftCodes(row);

      const top = document.createElement("div");
      top.className = "mdpr-line-top";
      const titleBlock = document.createElement("div");
      titleBlock.className = "mdpr-line-title-wrap";
      const overline = document.createElement("div");
      overline.className = "mdpr-line-overline";
      overline.textContent = "Component";
      const h = document.createElement("h2");
      h.className = "mdpr-line-title";
      h.textContent = titleText;
      const sub = document.createElement("div");
      sub.className = "mdpr-line-subrow";
      const partChip = document.createElement("span");
      partChip.className = "mdpr-line-chip";
      partChip.textContent = partNoText;
      sub.appendChild(partChip);
      // Show shift chips when All, or whenever a part spans more than one shift.
      if (!activeShift || codes.length > 1) {
        codes.forEach((code) => {
          const shiftChip = document.createElement("span");
          shiftChip.className = "mdpr-line-chip mdpr-line-chip--shift";
          shiftChip.textContent = shiftShortLabel(code);
          shiftChip.title = shiftOptionLabel(code);
          sub.appendChild(shiftChip);
        });
      }
      titleBlock.appendChild(overline);
      titleBlock.appendChild(h);
      titleBlock.appendChild(sub);

      const badgeRow = document.createElement("div");
      badgeRow.className = "mdpr-badge-row";
      const lbl = document.createElement("span");
      lbl.className = "mdpr-badge-label";
      lbl.textContent = "Produced %";
      const badge = document.createElement("span");
      badge.className = "mdpr-pct-badge";
      badgeRow.appendChild(lbl);
      badgeRow.appendChild(badge);

      top.appendChild(titleBlock);
      top.appendChild(badgeRow);
      if (editing || guestEdit) {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "mdpr-edit";
        edit.innerHTML =
          '<svg class="m-ico mdpr-save-ico" aria-hidden="true"><use href="#i-pencil"></use></svg><span>Edit</span>';
        edit.addEventListener("click", () => {
          openPartModal(row, res, { floorOnly: guestEdit && !editing }).catch((err) =>
            setStatus(err.message || "Could not open edit", true)
          );
        });
        if (isPhone()) badgeRow.appendChild(edit);
        else top.appendChild(edit);
      }

      function syncBadge() {
        const v = row.producedQty;
        const pct = formatPct(row.plannedQty, v);
        badge.textContent = isPhone()
          ? pct.text
          : pct.text === "—"
            ? "—"
            : pct.low
              ? `${pct.text} Below target`
              : `${pct.text} Achieved`;
        badge.className =
          pct.text === "—"
            ? "mdpr-pct-badge mdpr-pct-badge--muted"
            : pct.low
              ? "mdpr-pct-badge mdpr-pct-badge--bad"
              : "mdpr-pct-badge mdpr-pct-badge--ok";
      }

      const primaryMetrics = document.createElement("div");
      primaryMetrics.className = "mdpr-primary-metrics";

      const plannedBox = document.createElement("div");
      plannedBox.className = "mdpr-stat-card mdpr-stat-card--planned";
      const plannedLabel = document.createElement("span");
      plannedLabel.className = "mdpr-stat-label";
      plannedLabel.textContent = "Planned";
      plannedBox.appendChild(plannedLabel);
      const plannedValue = document.createElement("span");
      plannedValue.className = "mdpr-stat-value";
      plannedValue.textContent = formatNum(row.plannedQty);
      plannedBox.appendChild(plannedValue);
      if (codes.length > 1) {
        const pBreak = document.createElement("span");
        pBreak.className = "mdpr-stat-note";
        pBreak.textContent = codes
          .map((c) => `${shiftShortLabel(c)} ${formatNum(getShiftQty(row, c).plannedQty)}`)
          .join(" · ");
        plannedBox.appendChild(pBreak);
      }

      const producedBox = document.createElement("div");
      producedBox.className = "mdpr-stat-card mdpr-stat-card--produced";
      const cap = document.createElement("span");
      cap.className = "mdpr-stat-label";
      cap.textContent = "Produced";
      producedBox.appendChild(cap);
      const num = document.createElement("span");
      num.className = "mdpr-stat-value";
      num.textContent = formatNum(row.producedQty);
      producedBox.appendChild(num);
      const note = document.createElement("span");
      note.className = "mdpr-stat-note";
      note.textContent =
        codes.length > 1
          ? codes
              .map((c) => `${shiftShortLabel(c)} ${formatNum(getShiftQty(row, c).producedQty)}`)
              .join(" · ")
          : "Manual DPR entry";
      producedBox.appendChild(note);

      const entryBox = document.createElement("div");
      entryBox.className = "mdpr-stat-card mdpr-stat-card--entry";
      const entryCap = document.createElement("span");
      entryCap.className = "mdpr-stat-label";
      entryCap.textContent = "Production Entry";
      entryBox.appendChild(entryCap);
      const entryNum = document.createElement("span");
      entryNum.className = "mdpr-stat-value";
      entryNum.textContent = formatNum(row.productionEntryQty);
      entryBox.appendChild(entryNum);
      const entryNote = document.createElement("span");
      entryNote.className = "mdpr-stat-note";
      entryNote.textContent =
        codes.length > 1
          ? codes
              .map((c) => `${shiftShortLabel(c)} ${formatNum(getShiftQty(row, c).productionEntryQty)}`)
              .join(" · ")
          : "From posted bin cards";
      entryBox.appendChild(entryNote);

      primaryMetrics.appendChild(plannedBox);
      primaryMetrics.appendChild(producedBox);
      primaryMetrics.appendChild(entryBox);

      const auxMetrics = document.createElement("div");
      auxMetrics.className = "mdpr-detail-grid";
      auxMetrics.innerHTML = `
        <div class="mdpr-detail-card">
          <span class="mdpr-detail-label">RM Code</span>
          <span class="mdpr-detail-value mdpr-detail-value--text">${escapeHtml(formatAny(row.rmCode))}</span>
        </div>
        <div class="mdpr-detail-card mdpr-detail-card--issued">
          <span class="mdpr-detail-label">RM Issued</span>
          <span class="mdpr-detail-value">${escapeHtml(formatNum(row.rmIssued))}</span>
        </div>
        <div class="mdpr-detail-card" data-tool-slot="1">
          <span class="mdpr-detail-label">Tool No</span>
          <span class="mdpr-detail-value mdpr-detail-value--text">${escapeHtml(formatAny(row.toolNo))}</span>
        </div>
      `;
      auxMetrics.querySelectorAll(".mdpr-detail-card").forEach((tile) => {
        const v = tile.querySelector(".mdpr-detail-value")?.textContent.trim();
        if (!v || v === "—" || v === "-") tile.classList.add("is-empty");
      });

      const statusRemarks = document.createElement("div");
      statusRemarks.className = "mdpr-status-remarks";
      const statusLabel = formatMachineStatus(row.machineStatus) || formatAny(row.machineStatus);
      const statusCard = document.createElement("div");
      statusCard.className = "mdpr-detail-card mdpr-detail-card--status";
      statusCard.innerHTML = `
          <span class="mdpr-detail-label">Machine status</span>
          <span class="mdpr-detail-value mdpr-detail-value--text">${escapeHtml(statusLabel)}</span>
        `;
      if (!statusLabel || statusLabel === "—" || statusLabel === "-") {
        statusCard.classList.add("is-empty");
      }
      statusRemarks.appendChild(statusCard);

      const remWrap = document.createElement("div");
      remWrap.className = "mdpr-remarks-box";
      const remHead = document.createElement("div");
      remHead.className = "mdpr-remarks-head";
      remHead.textContent = "Remarks";
      remWrap.appendChild(remHead);
      const remField = document.createElement("div");
      remField.className = "mdpr-remarks-read";
      remField.textContent = row.remarks ? String(row.remarks) : "—";
      remWrap.appendChild(remField);
      if (!row.remarks) remWrap.classList.add("is-empty");
      statusRemarks.appendChild(remWrap);

      const opField = document.createElement("label");
      opField.className = "mdpr-field";
      const opSpan = document.createElement("span");
      opSpan.textContent = "Operator";
      opField.appendChild(opSpan);
      const opRead = document.createElement("div");
      opRead.className = "mdpr-remarks-read";
      opRead.textContent = row.operatorLabel || "—";
      opField.appendChild(opRead);

      if (rowIsOt(row)) {
        card.classList.add("mdpr-card--ot");
        card.appendChild(buildOtBanner(row));
      }
      card.appendChild(top);
      card.appendChild(opField);
      card.appendChild(primaryMetrics);
      card.appendChild(auxMetrics);
      card.appendChild(statusRemarks);
      appendPartBins(card, row, res);

      syncBadge();
      cards.appendChild(card);
    });
    if (mdprStaggerOnce && window.PhoneUI) {
      PhoneUI.stagger(cards, ".mdpr-card");
      mdprStaggerOnce = false;
    }
  }

  function applyViewOnlyStatus(res) {
    if (!window.DPR_EDIT_ALLOWED) {
      if (canBin() && !canStartBin(res)) {
        setStatus("Bins can be added on today’s date.");
      } else {
        setStatus("");
      }
      return;
    }
    if (String(res.date || "") < earliestEditableDate()) {
      setStatus(
        canBin() && canStartBin(res) ? "" : "View only — past dates stay as they were."
      );
    } else if (!canStartBin(res)) {
      setStatus("You can update this date. Bins can be added on today’s date.");
    } else {
      setStatus("");
    }
  }

  async function load(opts = {}) {
    const cards = document.getElementById("machine-dpr-cards");
    const showSkel = opts.skeleton !== false && isPhone() && window.PhoneUI?.skeleton && cards;
    if (showSkel && !mdprSheetOpen()) {
      PhoneUI.skeleton(cards, 3);
      setStatus("");
      mdprStaggerOnce = true;
    } else {
      setStatus("Loading…");
    }
    const dateVal = getSelectedDate();
    try {
      const shiftParam = activeShift || null;
      const res = await ApiClient.getMachineDprToday(token, dateVal, shiftParam);
      if (res.currentShift) liveShiftCode = normalizeShiftCode(res.currentShift);
      if (!shiftBootstrapped && res.currentReviewDate && res.currentShift) {
        shiftBootstrapped = true;
        liveReviewDate = String(res.currentReviewDate);
        const dateInp = document.getElementById("mdpr-date");
        const needsDate = dateInp && dateInp.value !== liveReviewDate;
        // First visit: land on the live shift (not All) so the floor matches the clock.
        const nextShift = normalizeShiftCode(res.currentShift);
        const needsShift = activeShift !== nextShift;
        if (needsDate || needsShift) {
          if (dateInp) dateInp.value = liveReviewDate;
          setActiveShift(nextShift);
          return load();
        }
      }
      if (res.currentReviewDate) liveReviewDate = String(res.currentReviewDate);
      if (
        (canBin() && (window.DPR_EDIT_ALLOWED ? String(dateVal) >= earliestEditableDate() : canStartBin(res))) ||
        canGuestFloorEdit(res)
      ) {
        try {
          await ensureEditLists();
        } catch (listErr) {
          console.error(listErr);
          setStatus("Could not load operators and parts", true);
        }
      }
      try {
        const bins = await ApiClient.getMachineBinCards(token, dateVal, shiftParam);
        binCards = (bins && bins.cards) || [];
        rejectionTypes = (bins && bins.rejectionTypes) || [];
      } catch (binErr) {
        console.error(binErr);
        binCards = [];
        rejectionTypes = [];
      }
      render(res);
      applyViewOnlyStatus(res);
    } catch (e) {
      console.error(e);
      setStatus(e.message || "Failed to load.", true);
    }
  }

  function startMachinePolling() {
    /** @see backend/config.py DPR_POLL_INTERVAL_MS_DEFAULT; machine_dpr.html sets window.DPR_POLL_INTERVAL_MS */
    const FALLBACK_MS = 500000;
    const POLL_MS = Number(
      window.DPR_POLL_INTERVAL_MS != null ? window.DPR_POLL_INTERVAL_MS : FALLBACK_MS
    );
    let pollTimer = null;
    let lastToken = null;
    const loop = async () => {
      const dateVal = getSelectedDate();
      if (!isToday(dateVal) && dateVal !== liveReviewDate) return;
      try {
        const ver = await ApiClient.getDprVersion(dateVal);
        const token = ver && ver.version ? String(ver.version) : "";
        if (!token) return;
        if (lastToken === null) {
          lastToken = token;
          return;
        }
        if (token !== lastToken) {
          lastToken = token;
          if (mdprSheetOpen()) {
            mdprPollReloadQueued = true;
            return;
          }
          await load({ skeleton: false });
        }
      } catch (e) {
        console.warn("Machine DPR version poll failed:", e);
      }
    };
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = window.setInterval(loop, POLL_MS);
  }

  /** A machine QR opens that machine; any other shop-floor code opens its tracking page. */
  function openScannedQr(raw) {
    setStatus("");
    window.ShopFloorScan.follow(raw, "mdpr", {
      local: (parsed) => {
        if (String(parsed.token) === String(token)) {
          setStatus("Already on this machine.");
          return;
        }
        // Remember the path only after that machine page actually opens.
        window.SFUI.go(`/machine/${encodeURIComponent(parsed.token)}`);
      },
      unknown: (text) => {
        const q = String(text || "").trim();
        window.SFUI.go(q ? `/track?q=${encodeURIComponent(q)}` : "/track");
      },
    });
  }

  /** Narrow the part cards to the typed text. Returns how many are still shown. */
  function applyPartSearch() {
    const queryEl = document.getElementById("mdpr-query");
    const query = String(queryEl?.value || "").trim().toLowerCase();
    let shown = 0;
    document.querySelectorAll("#machine-dpr-cards .mdpr-card").forEach((card) => {
      const hit = !query || (card.textContent || "").toLowerCase().includes(query);
      card.style.display = hit ? "" : "none";
      if (hit) shown += 1;
    });
    return shown;
  }

  function wireMdprScan() {
    const form = document.getElementById("mdpr-scan");
    const queryEl = document.getElementById("mdpr-query");
    const camBtn = document.getElementById("mdpr-cam");
    const cards = document.getElementById("machine-dpr-cards");
    if (!form || !queryEl) return;

    // Typing narrows the parts on screen; Enter looks the text up as a code.
    queryEl.addEventListener("input", () => {
      setStatus("");
      applyPartSearch();
    });
    // Cards are redrawn on every load and poll: keep the search applied.
    if (cards && "MutationObserver" in window) {
      new MutationObserver(() => {
        if (queryEl.value.trim()) applyPartSearch();
      }).observe(cards, { childList: true });
    }
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const raw = queryEl.value.trim();
      if (!raw) {
        phoneShake(queryEl);
        return;
      }
      if (applyPartSearch() > 0) {
        setStatus("");
        return;
      }
      queryEl.value = "";
      applyPartSearch();
      openScannedQr(raw);
    });
    camBtn?.addEventListener("click", async () => {
      try {
        const text = await window.ShopFloorScan.capture({ hint: "Hold a machine QR inside the frame" });
        if (text) openScannedQr(text);
      } catch (err) {
        setStatus(err.message || "Could not scan.", true);
      }
    });
  }

  // —— Date and shift survive leaving the page and coming back ——————————————
  const VIEW_KEY = `mdpr:${token}`;

  function savedView() {
    const saved = window.SFNav?.view.load(VIEW_KEY);
    if (!saved || !saved.date) return null;
    let navType = "";
    try {
      navType = performance.getEntriesByType("navigation")[0]?.type || "";
    } catch (_) {
      navType = "";
    }
    // Back, Forward and reload restore the view; a fresh visit does too while it is recent.
    // An older visit starts on the live shift again, so the screen matches the clock.
    const recent = Date.now() - (Number(saved.at) || 0) < 30 * 60 * 1000;
    return navType === "back_forward" || navType === "reload" || recent ? saved : null;
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (!token) return;
    rememberMachinePath(token);
    wireMdprScan();
    const dateInp = document.getElementById("mdpr-date");
    const saved = savedView();
    if (saved) {
      // Skip the jump to the live shift: the user already chose what to look at.
      shiftBootstrapped = true;
      setActiveShift(saved.shift || "");
    }
    const queryEl = document.getElementById("mdpr-query");
    if (saved?.query && queryEl) queryEl.value = saved.query;
    window.SFNav?.view.autosave(VIEW_KEY, () => ({
      date: getSelectedDate(),
      shift: activeShift,
      query: queryEl?.value || "",
      scrollY: Math.round(window.scrollY || 0),
      at: Date.now(),
    }));
    if (saved?.scrollY) {
      // Put the page back where it was once the first set of cards is on screen.
      const cardsEl = document.getElementById("machine-dpr-cards");
      if (cardsEl && "MutationObserver" in window) {
        const once = new MutationObserver(() => {
          if (!cardsEl.querySelector(".mdpr-card")) return;
          once.disconnect();
          requestAnimationFrame(() => window.scrollTo(0, saved.scrollY));
        });
        once.observe(cardsEl, { childList: true });
        window.setTimeout(() => once.disconnect(), 8000);
      }
    }
    if (dateInp) {
      dateInp.removeAttribute("max");
      dateInp.value = saved?.date || todayIso();
      dateInp.addEventListener("change", () => {
        load();
      });
      // Open native picker from a tap anywhere on the field (icon sits on the right).
      dateInp.addEventListener("click", () => {
        if (typeof dateInp.showPicker !== "function") return;
        try {
          dateInp.showPicker();
        } catch (_) {
          /* ignore — older browsers / non-gesture */
        }
      });
    }
    const shiftFilter = document.getElementById("mdpr-shift-filter");
    if (shiftFilter && !shiftFilter.dataset.bound) {
      shiftFilter.dataset.bound = "1";
      shiftFilter.addEventListener("click", (ev) => {
        const btn = ev.target.closest("[data-shift]");
        if (!btn || !shiftFilter.contains(btn)) return;
        const code = btn.getAttribute("data-shift");
        setActiveShift(code === "all" ? "" : code);
        load();
      });
    }
    paintShiftFilter();
    load();
    startMachinePolling();
    document.getElementById("mdpr-sheet-close")?.addEventListener("click", closePartModal);
    document.getElementById("mdpr-sheet")?.addEventListener("click", (ev) => {
      if (ev.target.id === "mdpr-sheet") closePartModal();
    });
    document.getElementById("mdpr-sheet-save")?.addEventListener("click", () => {
      saveSheet().catch((err) => setSheetHint(err.message || "Could not save", true));
    });
    document.getElementById("mdpr-sheet-part")?.addEventListener("change", () => {
      loadSheetTools().catch((err) => setSheetHint(err.message || "Could not load tools.", true));
    });
    bindPartSuggest();
    document.getElementById("mdpr-bin-sheet-close")?.addEventListener("click", closeBinSheet);
    document.getElementById("mdpr-bin-sheet")?.addEventListener("click", (ev) => {
      if (ev.target.id === "mdpr-bin-sheet") closeBinSheet();
    });
    document.getElementById("mdpr-bin-add-reason")?.addEventListener("click", () => addBinReason());
    document.getElementById("mdpr-bin-sheet-form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      confirmAddToBin().catch((err) =>
        setBinSheetHint(err.message || "Could not add to the bin", true)
      );
    });
  });

  return { load };
})();
