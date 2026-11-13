window.MachineDprPage = (() => {
  const token = window.MACHINE_QR_TOKEN || "";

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
    if (!sel.dataset.bound) {
      sel.dataset.bound = "1";
      sel.addEventListener("change", () => {
        const next = sel.value;
        if (!next || next === token) return;
        window.location.assign(`/machine/${encodeURIComponent(next)}`);
      });
    }
  }

  function escapeHtml(s) {
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }

  let binCards = [];
  let operatorOptions = null;
  let partOptions = null;
  /** Filter shift: "" = All shifts. */
  let activeShift = "";
  let liveReviewDate = "";
  let liveShiftCode = "1";
  let shiftBootstrapped = false;
  /** Shifts selected in the add/edit part sheet. */
  let sheetShiftCodes = ["1"];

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
    return row;
  }

  /** One card per part — sibling shift rows become shiftCodes + idByShift. */
  function mergeShiftSiblingRows(rows) {
    const out = [];
    const map = new Map();
    (rows || []).forEach((raw) => {
      const row = normalizeRowShifts({ ...raw, idByShift: { ...(raw.idByShift || {}) } });
      const part = String(row.partNo || "").trim().toLowerCase();
      if (!part) {
        out.push(row);
        return;
      }
      if (!map.has(part)) {
        map.set(part, row);
        out.push(row);
        return;
      }
      const base = map.get(part);
      rowShiftCodes(row).forEach((code) => {
        if (!base.shiftCodes.includes(code)) base.shiftCodes.push(code);
      });
      Object.entries(row.idByShift || {}).forEach(([code, id]) => {
        if (id != null) base.idByShift[code] = id;
      });
      if (row.id != null) base.idByShift[normalizeShiftCode(row.shiftCode)] = row.id;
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

  function toggleSheetShift(code) {
    const target = normalizeShiftCode(code);
    const set = new Set(sheetShiftCodes);
    if (set.has(target)) {
      if (set.size <= 1) return;
      set.delete(target);
    } else {
      set.add(target);
    }
    sheetShiftCodes = orderedShiftCodes([...set]);
  }

  function sheetShiftSummary() {
    const codes = orderedShiftCodes(sheetShiftCodes);
    if (!codes.length) return "Select shifts";
    if (codes.length === ALL_SHIFT_CODES.length) return "All shifts";
    return codes.map((c) => shiftShortLabel(c)).join(", ");
  }

  function closeSheetShiftMenu() {
    const root = document.getElementById("mdpr-sheet-shifts");
    if (!root) return;
    root.classList.remove("is-open");
    const btn = root.querySelector(".mdpr-shift-dd__btn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function paintSheetShifts() {
    const root = document.getElementById("mdpr-sheet-shifts");
    if (!root) return;
    const wasOpen = root.classList.contains("is-open");
    sheetShiftCodes = orderedShiftCodes(sheetShiftCodes.length ? sheetShiftCodes : [defaultSheetShift()]);
    root.className = "mdpr-shift-dd" + (wasOpen ? " is-open" : "");
    root.innerHTML = "";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mdpr-shift-dd__btn";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", wasOpen ? "true" : "false");
    btn.setAttribute("aria-label", "Shifts");
    btn.innerHTML =
      `<span class="mdpr-shift-dd__value">${escapeHtml(sheetShiftSummary())}</span>` +
      '<span class="mdpr-shift-dd__chev" aria-hidden="true"></span>';
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const open = !root.classList.contains("is-open");
      document.querySelectorAll(".mdpr-shift-dd.is-open").forEach((el) => {
        if (el !== root) el.classList.remove("is-open");
      });
      root.classList.toggle("is-open", open);
      btn.setAttribute("aria-expanded", open ? "true" : "false");
    });

    const menu = document.createElement("div");
    menu.className = "mdpr-shift-dd__menu";
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-multiselectable", "true");
    SHIFT_OPTIONS.forEach((s) => {
      const on = sheetShiftCodes.includes(s.code);
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = "mdpr-shift-dd__opt" + (on ? " is-on" : "");
      opt.setAttribute("role", "option");
      opt.setAttribute("aria-selected", on ? "true" : "false");
      opt.innerHTML =
        `<span class="mdpr-shift-dd__check" aria-hidden="true"></span>` +
        `<span class="mdpr-shift-dd__opt-text">` +
        `<strong>${escapeHtml(shiftShortLabel(s.code))}</strong>` +
        `<small>${escapeHtml(s.window)}</small>` +
        `</span>`;
      opt.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        toggleSheetShift(s.code);
        paintSheetShifts();
      });
      menu.appendChild(opt);
    });

    root.appendChild(btn);
    root.appendChild(menu);
    if (!root.dataset.boundDoc) {
      root.dataset.boundDoc = "1";
      document.addEventListener("click", (ev) => {
        if (!root.contains(ev.target)) closeSheetShiftMenu();
      });
    }
  }

  function earliestEditableDate() {
    const today = todayIso();
    const live = String(liveReviewDate || today);
    return live < today ? live : today;
  }

  function canEdit(res) {
    return !!window.DPR_EDIT_ALLOWED && String(res.date || "") >= earliestEditableDate();
  }

  function canStartBin(res) {
    const d = String(res.date || "");
    return d === todayIso() || (liveReviewDate && d === liveReviewDate);
  }

  async function ensureEditLists() {
    if (operatorOptions && partOptions) return;
    const options = await ApiClient.getDprOptions();
    operatorOptions = options.operators || [];
    partOptions = options.parts || [];
    let list = document.getElementById("mdpr-parts");
    if (!list) {
      list = document.createElement("datalist");
      list.id = "mdpr-parts";
      document.body.appendChild(list);
    }
    list.innerHTML = "";
    partOptions.forEach((part) => {
      const opt = document.createElement("option");
      opt.value = part.part_no || "";
      if (part.part_name) opt.label = part.part_name;
      list.appendChild(opt);
    });
  }

  function fillOperatorSelect(sel, row) {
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

  const printPath = "M7 3h10v4h2a2 2 0 0 1 2 2v6h-4v6H7v-6H3V9a2 2 0 0 1 2-2h2V3zm2 2v2h6V5H9zm6 14v-4H9v4h6zM5 11v2h2v-2H5z";
  const qrPath = "M3 3h8v8H3V3zm2 2v4h4V5H5zm8-2h8v8h-8V3zm2 2v4h4V5h-4zM3 13h8v8H3v-8zm2 2v4h4v-4H5zm13-2h3v3h-3v-3zm-5 0h3v3h-3v-3zm2 2h3v3h-3v-3zm3 3h3v3h-3v-3zm-5 0h3v3h-3v-3z";

  function binTagUrl(bin) {
    const params = new URLSearchParams();
    if (bin.status === "posted" && bin.binsCount) params.set("bins", String(bin.binsCount));
    const qs = params.toString();
    return `/bin/${encodeURIComponent(bin.qrToken)}/tag${qs ? `?${qs}` : ""}`;
  }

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
    let frame = document.getElementById("mdpr-print-frame");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "mdpr-print-frame";
      frame.setAttribute("aria-hidden", "true");
      frame.style.cssText = "position:fixed;left:-10000px;top:0;width:480px;height:1200px;border:0;";
      document.body.appendChild(frame);
    }
    frame.onload = () => {
      const win = frame.contentWindow;
      const doc = frame.contentDocument;
      if (!win || !doc) return;
      const pending = [...doc.images].filter((img) => !img.complete);
      const go = () => {
        win.focus();
        win.print();
      };
      if (!pending.length) {
        go();
        return;
      }
      let left = pending.length;
      pending.forEach((img) => {
        const done = () => {
          left -= 1;
          if (left === 0) go();
        };
        img.addEventListener("load", done, { once: true });
        img.addEventListener("error", done, { once: true });
      });
    };
    const url = binTagUrl(bin);
    frame.src = `${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`;
  }

  function appendPartBins(card, row, res) {
    const mine = binCards.filter(
      (c) => String(c.partNo) === String(row.partNo || "") && c.status !== "void"
    );
    const canAdd = !!window.DPR_EDIT_ALLOWED && canStartBin(res) && mine.length === 0;
    const wrap = document.createElement("div");
    wrap.className = "mdpr-add-bin";
    if (canAdd) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mdpr-save";
      btn.textContent = "Add to bin";
      btn.addEventListener("click", () => addToBin(row, res));
      wrap.appendChild(btn);
    }
    mine.forEach((bin) => {
      const line = document.createElement("div");
      line.className = "mdpr-bin-line";
      const label = document.createElement("span");
      label.textContent =
        bin.status === "posted"
          ? `${bin.lotNo || "Posted"} · ${formatNum(bin.producedQty)} nos`
          : "Waiting at the scale";
      line.appendChild(label);
      if (bin.qrToken) {
        const actions = document.createElement("div");
        actions.className = "mdpr-tag-actions";
        actions.append(tagIcon("Bin tag", qrPath, () => window.open(binTagUrl(bin), "_blank", "noopener"), "qr"));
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
      const planned = sheetQty("mdpr-sheet-planned");
      const data = await ApiClient.getDprDerived(
        partNo,
        planned == null ? 0 : planned,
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

  function openPartModal(row, res) {
    sheetRow = row;
    sheetRes = res;
    document.getElementById("mdpr-sheet-title").textContent = row ? "Edit part" : "New part";
    document.getElementById("mdpr-sheet-part").value = row ? row.partNo || "" : "";
    setSheetPartName(row ? row.partName || "" : "");
    closeSheetShiftMenu();
    sheetShiftCodes = row
      ? rowShiftCodes(normalizeRowShifts(row))
      : [defaultSheetShift()];
    paintSheetShifts();
    const op = document.getElementById("mdpr-sheet-op");
    op.innerHTML = "";
    fillOperatorSelect(op, row || {});
    document.getElementById("mdpr-sheet-planned").value =
      row && row.plannedQty != null ? String(row.plannedQty) : "";
    document.getElementById("mdpr-sheet-produced").value =
      row && row.producedQty != null ? String(row.producedQty) : "";
    document.getElementById("mdpr-sheet-remarks").value = row ? row.remarks || "" : "";
    paintSheetTools(row && row.tools, row && row.toolNo);
    setSheetHint(row && row.partNo ? "" : "Choose a part to load tools.");
    document.getElementById("mdpr-sheet").hidden = false;
    if (row && row.partNo) loadSheetTools();
  }

  function closePartModal() {
    closeSheetShiftMenu();
    const sheet = document.getElementById("mdpr-sheet");
    if (sheet) sheet.hidden = true;
    sheetRow = null;
    sheetRes = null;
  }

  async function saveSheet() {
    if (!sheetRes) return;
    const partNo = document.getElementById("mdpr-sheet-part").value.trim();
    if (!partNo) {
      setSheetHint("Enter a part number.", true);
      phoneShake(document.getElementById("mdpr-sheet-part"));
      return;
    }
    const codes = orderedShiftCodes(sheetShiftCodes);
    if (!codes.length) {
      setSheetHint("Select at least one shift.", true);
      phoneShake(document.getElementById("mdpr-sheet-shifts"));
      return;
    }
    const opRaw = document.getElementById("mdpr-sheet-op").value;
    const fields = {
      partNo,
      operatorId: opRaw ? Number(opRaw) : null,
      plannedQty: sheetQty("mdpr-sheet-planned"),
      producedQty: sheetQty("mdpr-sheet-produced"),
      remarks: document.getElementById("mdpr-sheet-remarks").value,
      toolNo: document.getElementById("mdpr-sheet-tool").value || null,
    };
    setSheetHint("Saving…");
    try {
      const prevMap = {};
      if (sheetRow) {
        normalizeRowShifts(sheetRow);
        Object.entries(sheetRow.idByShift || {}).forEach(([code, id]) => {
          if (id != null && id !== "") prevMap[normalizeShiftCode(code)] = id;
        });
        if (sheetRow.id != null && !Object.values(prevMap).some((id) => Number(id) === Number(sheetRow.id))) {
          prevMap[normalizeShiftCode(sheetRow.shiftCode)] = sheetRow.id;
        }
      }

      for (const code of codes) {
        const rid = prevMap[code] || null;
        if (rid) {
          await ApiClient.putMachineProduced(token, {
            reviewDate: sheetRes.date,
            rowId: Number(rid),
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
            plannedQty: fields.plannedQty == null ? 0 : fields.plannedQty,
          });
        }
      }

      for (const [code, rid] of Object.entries(prevMap)) {
        if (codes.includes(code) || !rid) continue;
        try {
          await ApiClient.deleteDprRow(Number(rid));
        } catch (delErr) {
          const msg = String(delErr?.message || "");
          if (!/not found/i.test(msg)) throw delErr;
        }
      }

      closePartModal();
      await load();
      setStatus("Saved.");
      phoneToast("Saved");
    } catch (err) {
      setSheetHint(err.message || "Could not save", true);
    }
  }

  async function addToBin(row, res) {
    const operatorId = row.operatorId ? Number(row.operatorId) : 0;
    if (!operatorId) {
      setStatus("Select this part's operator before adding to a bin", true);
      return;
    }
    setStatus("Adding to bin…");
    try {
      await ApiClient.postMachineBinCard(token, {
        productionDate: res.date,
        operatorId,
        partNo: row.partNo,
        shiftCode: normalizeShiftCode(
          (activeShift && rowShiftCodes(row).includes(activeShift) && activeShift) ||
            row.shiftCode ||
            activeShift ||
            liveShiftCode
        ),
        machineQty: row.producedQty,
      });
      await load();
      setStatus("Added to bin. Print the tag and drop it in.");
      phoneToast("Added to bin");
    } catch (e) {
      setStatus(e.message || "Could not add to the bin", true);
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
      dayTotal.textContent = `Day · Planned ${formatNum(res.dayPlanned)} · Produced ${formatNum(res.dayProduced)}`;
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
      add.setAttribute("aria-label", "Add part");
      add.title = "Add part";
      add.innerHTML = '<svg class="m-ico" aria-hidden="true"><use href="#i-plus"></use></svg>';
      add.addEventListener("click", () => openPartModal(null, res));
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
      if (editing) {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "mdpr-edit";
        edit.textContent = "Edit";
        edit.addEventListener("click", () => openPartModal(row, res));
        top.appendChild(edit);
      }

      function syncBadge() {
        const v = row.producedQty;
        const pct = formatPct(row.plannedQty, v);
        badge.textContent =
          pct.text === "—"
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
      note.textContent = "From posted bin cards";
      producedBox.appendChild(note);

      primaryMetrics.appendChild(plannedBox);
      primaryMetrics.appendChild(producedBox);

      const auxMetrics = document.createElement("div");
      auxMetrics.className = "mdpr-detail-grid";
      auxMetrics.innerHTML = `
        <div class="mdpr-detail-card">
          <span class="mdpr-detail-label">RM Code</span>
          <span class="mdpr-detail-value mdpr-detail-value--text">${escapeHtml(formatAny(row.rmCode))}</span>
        </div>
        <div class="mdpr-detail-card">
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

      const opField = document.createElement("label");
      opField.className = "mdpr-field";
      const opSpan = document.createElement("span");
      opSpan.textContent = "Operator";
      opField.appendChild(opSpan);
      const opRead = document.createElement("div");
      opRead.className = "mdpr-remarks-read";
      opRead.textContent = row.operatorLabel || "—";
      opField.appendChild(opRead);

      card.appendChild(top);
      card.appendChild(opField);
      card.appendChild(primaryMetrics);
      card.appendChild(auxMetrics);
      card.appendChild(remWrap);
      appendPartBins(card, row, res);

      syncBadge();
      cards.appendChild(card);
    });
    if (window.PhoneUI) PhoneUI.stagger(cards, ".mdpr-card");
  }

  function applyViewOnlyStatus(res) {
    if (!window.DPR_EDIT_ALLOWED) {
      setStatus("");
      return;
    }
    if (String(res.date || "") < earliestEditableDate()) {
      setStatus("View only — past dates stay as they were.");
    } else if (!canStartBin(res)) {
      setStatus("You can update this date. Bins can be added on today’s date.");
    } else {
      setStatus("");
    }
  }

  async function load() {
    setStatus("Loading…");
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
      if (window.DPR_EDIT_ALLOWED && String(dateVal) >= earliestEditableDate()) {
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
      } catch (binErr) {
        console.error(binErr);
        binCards = [];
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
          await load();
        }
      } catch (e) {
        console.warn("Machine DPR version poll failed:", e);
      }
    };
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = window.setInterval(loop, POLL_MS);
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (!token) return;
    const dateInp = document.getElementById("mdpr-date");
    if (dateInp) {
      dateInp.removeAttribute("max");
      dateInp.value = todayIso();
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
  });

  return { load };
})();
