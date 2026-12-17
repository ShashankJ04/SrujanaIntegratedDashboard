(() => {
  const statusEl = document.getElementById("dsp-status");
  const queryEl = document.getElementById("dsp-query");
  const scanForm = document.getElementById("dsp-scan");
  const camBtn = document.getElementById("dsp-cam");
  const layoutEl = document.getElementById("dsp-layout");
  const railEl = document.getElementById("dsp-rail");
  const unitsEl = document.getElementById("dsp-units");
  const pendingEl = document.getElementById("dsp-pending");
  const postedEl = document.getElementById("dsp-posted");
  const pendingCountEl = document.getElementById("dsp-pending-count");
  const postedCountEl = document.getElementById("dsp-posted-count");
  const dateEl = document.getElementById("dsp-filter-date");
  const dateCapEl = document.getElementById("dsp-date-cap");
  const detailEl = document.getElementById("dsp-detail");
  const detailBodyEl = document.getElementById("dsp-detail-body");
  const postedDetailEl = document.getElementById("dsp-posted-detail");
  const priorEl = document.getElementById("dsp-prior");
  const footEl = document.getElementById("dsp-foot");
  const detailSub = document.getElementById("dsp-detail-sub");
  const modeDispatch = document.getElementById("dsp-mode-dispatch");
  const modeShort = document.getElementById("dsp-mode-short");
  const lotsEl = document.getElementById("dsp-lots");
  const lotsEmptyEl = document.getElementById("dsp-lots-empty");
  const lotCountEl = document.getElementById("dsp-lot-count");
  const lotSizeEl = document.getElementById("dsp-lotsize");
  const cardsEl = document.getElementById("dsp-cards");
  const controlEl = document.getElementById("dsp-control");
  const unitWtEl = document.getElementById("dsp-unitwt");
  const ssWrap = document.getElementById("dsp-ss-wrap");
  const ssEl = document.getElementById("dsp-ss");
  const ssFullEl = document.getElementById("dsp-ss-full");
  const submitBtn = document.getElementById("dsp-submit");
  const switchShortBtn = document.getElementById("dsp-switch-short");
  const switchDispatchBtn = document.getElementById("dsp-switch-dispatch");
  const emptyScanBtn = document.getElementById("dsp-empty-scan");
  const emptyBrowseBtn = document.getElementById("dsp-empty-browse");
  const addLotBtn = document.getElementById("dsp-add-lot");
  const addSheet = document.getElementById("dsp-add-sheet");
  const addHintEl = document.getElementById("dsp-add-sheet-hint");
  const addScanPane = document.getElementById("dsp-add-scan-pane");
  const addBrowsePane = document.getElementById("dsp-add-browse-pane");
  const addQueryEl = document.getElementById("dsp-add-query");
  const browseLotSel = document.getElementById("dsp-browse-lot-sel");
  const browseAvailEl = document.getElementById("dsp-browse-avail");
  const browseAddBtn = document.getElementById("dsp-browse-add");
  const backBtn = document.getElementById("dsp-back");

  const SFUI = window.SFUI;
  const SFNav = window.SFNav;
  const Scan = window.ShopFloorScan;

  /** @type {"scan"|"browse"} */
  let addMode = "scan";
  const sheetBack = new Map();

  /** @type {{ plants: Array<{id:number,name:string}>, shortSupplyReasons: Array<{id:number,name:string}>, bufferDays: number, today?: string }} */
  let options = { plants: [], shortSupplyReasons: [], bufferDays: 7 };
  /** @type {Array<Record<string, any>>} */
  let pendingItems = [];
  /** @type {Array<Record<string, any>>} */
  let postedItems = [];
  /** @type {Record<string, any>|null} */
  let current = null;
  /** @type {Array<{lotNo:string,qtyNo:number}>} */
  let fgLots = [];
  /** @type {Array<{lotNo:string, qty:number, avail:number, qdId?:number|null}>} */
  let lotRows = [];
  /** @type {number[]|null} */
  let scanFilterCsIds = null;
  let listTab = "pending"; // pending | posted
  let dateRange = "month"; // day | month
  let mode = "dispatch"; // dispatch | short
  let submitting = false;
  let resolving = false;
  let plantId = 1;
  let priorToken = 0;

  function esc(s) {
    if (SFUI && typeof SFUI.esc === "function") return SFUI.esc(s);
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtNum(n) {
    return (Number(n) || 0).toLocaleString("en-IN");
  }

  function isPhone() {
    return SFNav && typeof SFNav.isPhone === "function"
      ? SFNav.isPhone()
      : window.matchMedia("(max-width: 768px)").matches;
  }

  function todayIso() {
    return options.today || new Date().toISOString().slice(0, 10);
  }

  function filterDate() {
    return String(dateEl?.value || todayIso()).slice(0, 10);
  }

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", kind === "error" && !!msg);
    statusEl.classList.toggle("is-ok", kind === "ok" && !!msg);
  }

  async function api(path, opts) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(opts && opts.body ? { "Content-Type": "application/json" } : {}),
      },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || data.message || res.statusText || "Request failed");
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function fillReasonSelect(sel, { allowZero } = {}) {
    if (!sel) return;
    const opts = [];
    opts.push(allowZero ? `<option value="0">— Select —</option>` : `<option value="">— Select —</option>`);
    for (const r of options.shortSupplyReasons || []) {
      opts.push(`<option value="${r.id}">${esc(r.name)}</option>`);
    }
    sel.innerHTML = opts.join("");
  }

  function setDetailOpen(open, { posted = false } = {}) {
    const phone = isPhone();
    document.body.classList.toggle("dsp-detail-open", open);
    layoutEl?.classList.toggle("is-card", open && phone);
    detailEl?.classList.toggle("is-open", open);
    if (detailBodyEl) detailBodyEl.hidden = !(open && !posted);
    if (postedDetailEl) postedDetailEl.hidden = !(open && posted);
    if (footEl) footEl.hidden = !(open && !posted);
    if (backBtn) backBtn.hidden = !(open && phone);
    if (railEl) railEl.hidden = false;
    /* Phone detail modal: drop search/scan chrome; Scan QR in FG lots remains. */
    if (scanForm) scanForm.hidden = !!(open && phone);
  }

  function showList() {
    current = null;
    mode = "dispatch";
    lotRows = [];
    fgLots = [];
    priorToken += 1;
    if (priorEl) {
      priorEl.hidden = true;
      priorEl.innerHTML = "";
    }
    closeAddSheet();
    setDetailOpen(false);
    markSelected(null);
    if (SFNav) SFNav.item.clear();
  }

  function markSelected(key) {
    document.querySelectorAll(".dsp-pick.is-on").forEach((el) => el.classList.remove("is-on"));
    if (key == null) return;
    document.querySelector(`.dsp-pick[data-key="${key}"]`)?.classList.add("is-on");
  }

  function renderUnits() {
    if (!unitsEl) return;
    unitsEl.innerHTML = (options.plants || [])
      .map(
        (p) =>
          `<button type="button" class="dsp-unit-btn${Number(p.id) === plantId ? " is-on" : ""}" data-plant="${p.id}" role="tab" aria-selected="${Number(p.id) === plantId}">${esc(p.name)}</button>`
      )
      .join("");
  }

  function setListTab(tab) {
    listTab = tab === "posted" ? "posted" : "pending";
    document.querySelectorAll(".dsp-list-tab").forEach((btn) => {
      const on = btn.getAttribute("data-list") === listTab;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (pendingEl) pendingEl.hidden = listTab !== "pending";
    if (postedEl) postedEl.hidden = listTab !== "posted";
    showList();
    void loadLists();
  }

  function setDateRange(range) {
    dateRange = range === "day" ? "day" : "month";
    document.querySelectorAll(".dsp-range-btn").forEach((btn) => {
      const on = btn.getAttribute("data-range") === dateRange;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
    if (dateCapEl) dateCapEl.textContent = dateRange === "day" ? "Day of" : "Month of";
    void loadLists();
  }

  function searchBlob(it) {
    return `${it.custName || ""} ${it.partNo || ""} ${it.partName || ""} ${it.statusLabel || ""} ${it.invoice || ""}`.toLowerCase();
  }

  function filteredPending() {
    let rows = pendingItems;
    if (scanFilterCsIds && scanFilterCsIds.length) {
      const set = new Set(scanFilterCsIds.map(Number));
      rows = rows.filter((it) => set.has(Number(it.csId)));
    }
    const q = String(queryEl?.value || "").trim().toLowerCase();
    if (!q || (Scan && Scan.parse(q))) return rows;
    return rows.filter((it) => searchBlob(it).includes(q));
  }

  function filteredPosted() {
    const q = String(queryEl?.value || "").trim().toLowerCase();
    if (!q || (Scan && Scan.parse(q))) return postedItems;
    return postedItems.filter((it) => searchBlob(it).includes(q));
  }

  function renderPending() {
    const rows = filteredPending();
    if (pendingCountEl) pendingCountEl.textContent = String(pendingItems.length);
    if (!pendingEl) return;
    if (!rows.length) {
      pendingEl.innerHTML = `<div class="dsp-list-empty"><span class="material-symbols-outlined" aria-hidden="true">inbox</span><strong>No pending schedules</strong><span>Nothing open for this unit and date.</span></div>`;
      return;
    }
    pendingEl.innerHTML = rows
      .map((it) => {
        const on = current && !current.sdId && current.view !== "schedule" && Number(current.csId) === Number(it.csId) ? " is-on" : "";
        const short = String(it.shortReason || "").trim();
        const warnCls = short ? " dsp-pick--warn" : "";
        return `<button type="button" class="dsp-pick sf-pick--enter${warnCls}${on}" data-key="cs-${it.csId}" data-cs="${it.csId}">
          <div class="dsp-pick__body">
            <div class="dsp-pick__top">
              <span class="dsp-pick__cust">${esc(it.custName)}</span>
              <span class="dsp-pick__date">${esc(it.sdate)}</span>
            </div>
            <div class="dsp-pick__part"><b>${esc(it.partNo)}</b> · ${esc(it.partName)}</div>
            <div class="dsp-pick__kpis">
              <div class="dsp-pick__kpi"><span class="dsp-pick__kpi-l">Req</span><span class="dsp-pick__kpi-v">${esc(fmtNum(it.csQty))}</span></div>
              <div class="dsp-pick__kpi"><span class="dsp-pick__kpi-l">FG</span><span class="dsp-pick__kpi-v">${esc(fmtNum(it.fgQty))}</span></div>
              <div class="dsp-pick__kpi"><span class="dsp-pick__kpi-l">Left</span><span class="dsp-pick__kpi-v dsp-pick__kpi-v--accent">${esc(fmtNum(it.aqty))}</span></div>
            </div>
            ${short ? `<div class="dsp-pick__warn"><span class="material-symbols-outlined" aria-hidden="true">warning</span><span>${esc(short)}</span></div>` : ""}
          </div>
          <span class="dsp-pick__trail" aria-hidden="true"><span class="material-symbols-outlined">chevron_right</span></span>
        </button>`;
      })
      .join("");
    if (SFUI?.waveEnter) SFUI.waveEnter(pendingEl, ".sf-pick--enter");
  }

  function renderPosted() {
    const rows = filteredPosted();
    if (postedCountEl) postedCountEl.textContent = String(postedItems.length);
    if (!postedEl) return;
    if (!rows.length) {
      postedEl.innerHTML = `<div class="dsp-list-empty"><span class="material-symbols-outlined" aria-hidden="true">check_circle</span><strong>No posted dispatches</strong><span>Nothing submitted for this unit and date.</span></div>`;
      return;
    }
    postedEl.innerHTML = rows
      .map((it) => {
        const on = current && Number(current.sdId) === Number(it.sdId) ? " is-on" : "";
        const short = String(it.shortReason || "").trim();
        const tone = pickTone(it);
        const shortCls = ` dsp-pick--${tone}`;
        const statusVal = esc(it.statusLabel || "Posted");
        const statusCls = tone === "void" ? " dsp-pick__kpi-v--void" : tone === "return" ? "" : " dsp-pick__kpi-v--ok";
        const voidBanner = tone === "void"
          ? `<div class="dsp-void-banner" role="status"><span class="material-symbols-outlined" aria-hidden="true">cancel</span><span>${statusVal}</span></div>`
          : "";
        const statusKpi = tone === "void"
          ? ""
          : `<div class="dsp-pick__kpi"><span class="dsp-pick__kpi-l">Status</span><span class="dsp-pick__kpi-v${statusCls}">${statusVal}</span></div>`;
        return `<button type="button" class="dsp-pick sf-pick--enter${shortCls}${on}" data-key="sd-${it.sdId}" data-sd="${it.sdId}">
          <div class="dsp-pick__body">
            ${voidBanner}
            <div class="dsp-pick__top">
              <span class="dsp-pick__cust">${esc(it.custName)}</span>
              <span class="dsp-pick__date">${esc(it.ddate || it.sdate)}</span>
            </div>
            <div class="dsp-pick__part"><b>${esc(it.partNo)}</b> · ${esc(it.partName)}</div>
            <div class="dsp-pick__kpis dsp-pick__kpis--2">
              ${statusKpi}
              <div class="dsp-pick__kpi"><span class="dsp-pick__kpi-l">Qty</span><span class="dsp-pick__kpi-v">${esc(fmtNum(it.lotSize))}</span></div>
            </div>
            ${short ? `<div class="dsp-pick__warn"><span class="material-symbols-outlined" aria-hidden="true">warning</span><span>${esc(short)}</span></div>` : ""}
          </div>
          <span class="dsp-pick__trail" aria-hidden="true"><span class="material-symbols-outlined">chevron_right</span></span>
        </button>`;
      })
      .join("");
    if (SFUI?.waveEnter) SFUI.waveEnter(postedEl, ".sf-pick--enter");
  }

  function availFor(lotNo) {
    const row = lotRows.find((l) => l.lotNo === lotNo);
    if (row && row.avail != null) return Number(row.avail) || 0;
    const hit = fgLots.find((l) => l.lotNo === lotNo);
    return hit ? Number(hit.qtyNo) || 0 : 0;
  }

  function syncLotSize() {
    const total = lotRows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
    if (lotSizeEl) lotSizeEl.value = String(total || "");
    if (lotCountEl) lotCountEl.textContent = String(lotRows.length);
    const remaining = Number(current?.aqty) || 0;
    const partial = total > 0 && total < remaining;
    if (ssWrap) ssWrap.hidden = !partial;
    if (!partial && ssEl) ssEl.value = "0";
    return total;
  }

  function remainingHeadroom() {
    const remaining = Number(current?.aqty) || 0;
    const used = lotRows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
    return Math.max(0, remaining - used);
  }

  function renderLots() {
    const hasLots = lotRows.length > 0;
    if (lotsEmptyEl) lotsEmptyEl.hidden = hasLots;
    if (addLotBtn) addLotBtn.hidden = !hasLots || !current || !!current.sdId;
    if (!lotsEl) return;
    lotsEl.innerHTML = lotRows
      .map((row, idx) => {
        const avail = row.avail != null ? row.avail : availFor(row.lotNo);
        return `<div class="dsp-lot-row" data-idx="${idx}">
          <button type="button" class="dsp-lot-del" data-del="${idx}" aria-label="Remove lot">
            <span class="material-symbols-outlined" aria-hidden="true">delete</span>
          </button>
          <div class="dsp-lot-row__meta">
            <div class="dsp-lot-row__lot">${esc(row.lotNo)}</div>
            <div class="dsp-lot-row__avail">Available ${fmtNum(avail)}</div>
          </div>
          <label class="dsp-lot-row__qty">
            <span>Qty</span>
            <input type="number" inputmode="numeric" min="1" size="6" data-qty="${idx}" value="${row.qty || ""}" aria-label="Qty" />
          </label>
        </div>`;
      })
      .join("");
    syncLotSize();
  }

  function openSheet(el) {
    if (!el) return;
    el.classList.add("m-sheet");
    el.querySelector(".dsp-sheet__panel")?.classList.add("m-sheet__panel");
    if (window.PhoneUI?.openSheetEl) window.PhoneUI.openSheetEl(el, { onBack: sheetBack.get(el) });
    else {
      el.hidden = false;
      el.classList.add("is-open");
      document.body.classList.add("m-sheet-open");
    }
  }

  function closeSheet(el) {
    if (!el) return;
    if (window.PhoneUI?.closeSheetEl) window.PhoneUI.closeSheetEl(el);
    else {
      el.hidden = true;
      el.classList.remove("is-open", "is-closing");
      document.body.classList.remove("m-sheet-open");
    }
  }

  function setAddMode(mode) {
    addMode = mode === "browse" ? "browse" : "scan";
    document.querySelectorAll(".dsp-add-mode").forEach((btn) => {
      const on = btn.getAttribute("data-mode") === addMode;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (addScanPane) addScanPane.hidden = addMode !== "scan";
    if (addBrowsePane) addBrowsePane.hidden = addMode !== "browse";
    if (addHintEl) {
      addHintEl.textContent =
        addMode === "browse" ? "Pick an FG lot for this part" : "Scan a QR or enter a lot code";
    }
  }

  function syncBrowseControls() {
    const lotNo = String(browseLotSel?.value || "");
    const hit = fgLots.find((l) => l.lotNo === lotNo);
    if (browseAddBtn) browseAddBtn.disabled = !hit;
    if (browseAvailEl) {
      if (hit) {
        browseAvailEl.hidden = false;
        browseAvailEl.innerHTML = `Available <span class="dsp-mono">${esc(fmtNum(hit.qtyNo))}</span> Nos`;
      } else {
        browseAvailEl.hidden = true;
        browseAvailEl.textContent = "";
      }
    }
  }

  function fillBrowseLots() {
    if (!browseLotSel) return;
    const taken = new Set(lotRows.map((r) => String(r.lotNo).toUpperCase()));
    const available = (fgLots || []).filter((l) => {
      const qty = Number(l.qtyNo) || 0;
      return qty > 0 && !taken.has(String(l.lotNo).toUpperCase());
    });
    browseLotSel.innerHTML = "";
    const opt0 = document.createElement("option");
    opt0.value = "";
    opt0.textContent = available.length ? "— select lot —" : "No FG lots available";
    browseLotSel.appendChild(opt0);
    for (const l of available) {
      const opt = document.createElement("option");
      opt.value = l.lotNo;
      opt.textContent = `${l.lotNo} (${fmtNum(l.qtyNo)} avail)`;
      browseLotSel.appendChild(opt);
    }
    browseLotSel.disabled = !available.length;
    syncBrowseControls();
  }

  function openAddSheet(mode) {
    if (!current || current.sdId) {
      setStatus("Open a pending schedule line first", "error");
      return;
    }
    setAddMode(mode || "scan");
    if (addQueryEl) addQueryEl.value = "";
    fillBrowseLots();
    openSheet(addSheet);
    if (addMode === "browse") browseLotSel?.focus();
    else addQueryEl?.focus();
  }

  function closeAddSheet() {
    closeSheet(addSheet);
  }

  function pickBrowseLot() {
    const lotNo = String(browseLotSel?.value || "").trim();
    if (!lotNo) return;
    const hit = fgLots.find((l) => l.lotNo === lotNo);
    if (!hit) {
      setStatus("That lot is not in FG stock", "error");
      return;
    }
    closeAddSheet();
    addResolvedLot({ lotNo: hit.lotNo, qtyNo: hit.qtyNo, qdId: null });
  }

  async function addFromQuery() {
    const text = String(addQueryEl?.value || "").trim();
    if (!text) {
      setStatus("Enter a lot or return code", "error");
      return;
    }
    closeAddSheet();
    await handleLotScan(text);
  }

  function setMode(next) {
    mode = next;
    const isShort = mode === "short";
    if (modeDispatch) modeDispatch.hidden = isShort;
    if (modeShort) modeShort.hidden = !isShort;
    if (switchShortBtn) switchShortBtn.hidden = isShort;
    if (switchDispatchBtn) switchDispatchBtn.hidden = !isShort;
    if (submitBtn) submitBtn.textContent = isShort ? "Submit short supply" : "Submit";
  }

  function fillPendingDetail(it, markedSd) {
    current = it;
    const setText = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val ?? "";
    };
    setText("dsp-cust", it.custName);
    setText("dsp-part", it.partNo);
    setText("dsp-pname", it.partName);
    setText("dsp-sdate", it.sdate);
    setText("dsp-cqty", fmtNum(it.csQty));
    setText("dsp-aqty", fmtNum(it.aqty));
    setText("dsp-fg", fmtNum(it.fgQty));
    setText("dsp-unit-label", `Unit ${it.csPlantId}`);
    if (detailSub) {
      detailSub.textContent = `${it.sdate} · Unit ${it.csPlantId}`;
    }
    if (cardsEl) cardsEl.value = "";
    if (controlEl) controlEl.value = "";
    if (unitWtEl) unitWtEl.value = "";
    fillReasonSelect(ssEl, { allowZero: true });
    fillReasonSelect(ssFullEl, { allowZero: false });
    lotRows = [];
    setMode("dispatch");
    renderLots();
    markSelected(`cs-${it.csId}`);
    setDetailOpen(true, { posted: false });
    if (SFNav) SFNav.item.set({ cs: String(it.csId) });
    void loadPrior(it.csId, markedSd);
  }

  function pickTone(it) {
    const tone = String(it?.tone || "");
    if (tone === "void" || tone === "return" || tone === "short") return tone;
    if (Number(it?.status) === 1 || String(it?.shortReason || "").trim()) return "short";
    return "posted";
  }

  function hasPrintCards(it) {
    const raw = String(it?.noCards || "").trim();
    return !!raw && raw !== "0";
  }

  function nestRowHtml(it, marked) {
    const tone = pickTone(it);
    const invoice = String(it.invoice || "").trim();
    const short = String(it.shortReason || "").trim();
    const extra = invoice || short;
    const lots = (it.lots || []).map((l) => `${l.lotNo} ${fmtNum(l.qty)}`).join(" · ");
    const qr = SFUI
      ? SFUI.qrButton({
          title: `Dispatch ${it.sdId}`,
          sub: [it.partNo, it.custName].filter(Boolean).join(" · "),
          img: it.qr || `/api/dispatch/${encodeURIComponent(it.sdId)}/qr.png`,
          code: String(it.sdId),
          printHref: hasPrintCards(it) ? `/dispatch/cards/${encodeURIComponent(it.sdId)}` : "",
          pageHref: hasPrintCards(it) ? `/dispatch/cards/${encodeURIComponent(it.sdId)}` : "",
          trackHref: window.SF_PERMS && window.SF_PERMS.track ? it.path || `/sd/${encodeURIComponent(it.sdId)}` : "",
        })
      : "";
    return `<article class="dsp-nest dsp-nest--${tone}${marked ? " is-on" : ""}" data-open-sd="${esc(it.sdId)}"${marked ? ' aria-current="true"' : ""}>
      <button type="button" class="dsp-nest__main">
        <span class="dsp-nest__top">
          <span class="dsp-nest__date">${esc(it.ddate || it.sdate)}</span>
          <span class="dsp-nest__status">${esc(it.statusLabel || "Posted")}</span>
        </span>
        <span class="dsp-nest__qty">${esc(fmtNum(it.lotSize))} nos</span>
        ${extra ? `<span class="dsp-nest__extra">${esc(extra)}</span>` : ""}
        ${lots ? `<span class="dsp-nest__lots">${esc(lots)}</span>` : ""}
      </button>
      <span class="dsp-nest__acts">${qr}</span>
    </article>`;
  }

  function nestListHtml(rows, markedSd) {
    const list = rows || [];
    const marked = Number(markedSd) || 0;
    const body = list.length
      ? list.map((it) => nestRowHtml(it, Number(it.sdId) === marked)).join("")
      : `<div class="dsp-list-empty"><span>No dispatches on this schedule yet.</span></div>`;
    return `<div class="dsp-lots-head">
        <h2 class="dsp-h"><span class="material-symbols-outlined" aria-hidden="true">account_tree</span><span>Dispatches</span></h2>
        <span class="dsp-count">${list.length}</span>
      </div>
      ${body}`;
  }

  function scrollMarkedNest(root) {
    root?.querySelector(".dsp-nest.is-on")?.scrollIntoView({ block: "nearest" });
  }

  async function fetchSchedule(csId) {
    return api(`/api/dispatch/schedule/${encodeURIComponent(csId)}`);
  }

  function scheduleFact(label, value) {
    const text = String(value ?? "").trim();
    if (!text) return "";
    return `<div class="dsp-fact"><span>${esc(label)}</span><strong>${esc(text)}</strong></div>`;
  }

  function fillScheduleDetail(data, markedSd) {
    current = { view: "schedule", csId: data.csId, sdateIso: data.sdateIso || "" };
    const marked = Number(markedSd) || 0;
    const open = Number(data.aqty) > 0;
    const qr = SFUI
      ? SFUI.qrButton({
          title: data.scheduleName || `Schedule ${data.csId}`,
          sub: [data.partNo, data.custName].filter(Boolean).join(" · "),
          img: data.qr || `/api/dispatch/schedule/${encodeURIComponent(data.csId)}/qr.png`,
          code: String(data.csId),
          trackHref: data.path || `/cs/${encodeURIComponent(data.csId)}`,
        })
      : "";
    const dispatchBtn = open
      ? `<button type="button" class="dsp-sched-go" data-dispatch-cs="${esc(data.csId)}">
          <span class="material-symbols-outlined" aria-hidden="true">local_shipping</span>
          <span>Dispatch</span>
        </button>`
      : "";
    const facts = [
      scheduleFact("Customer date", data.custDate),
      scheduleFact("Customer qty", Number(data.custQty) ? fmtNum(data.custQty) : ""),
      scheduleFact("PO part", data.custPOPartNo),
      scheduleFact("Unit wt", data.partWt),
      scheduleFact("Dispatch", data.plantName),
      scheduleFact("Make at", data.mfgPlantName),
      scheduleFact("Remarks", data.remarks),
      scheduleFact("Customer note", data.custRemarks),
      scheduleFact("Production note", data.prodRemarks),
      data.npd ? scheduleFact("NPD", "Yes") : "",
    ].join("");
    if (postedDetailEl) {
      postedDetailEl.innerHTML = `
        <section class="dsp-identity" aria-label="Customer schedule">
          <div class="dsp-identity__head">
            <div class="dsp-identity__title">
              <span class="dsp-uplink__k">${esc(data.scheduleName || "Schedule")}</span>
              <h1 class="dsp-identity__cust">${esc(data.custName)}</h1>
            </div>
            <div class="dsp-identity__tools">${dispatchBtn}${qr}<span class="dsp-badge dsp-badge--${open ? "short" : "posted"}">${open ? "Open" : "Done"}</span></div>
          </div>
          <p class="dsp-identity__part">
            <b class="dsp-mono">${esc(data.partNo)}</b>
            <span class="dsp-identity__dot" aria-hidden="true">·</span>
            <span>${esc(data.partName)}</span>
          </p>
          <p class="dsp-identity__meta">${esc(data.sdate)}${data.plantName ? ` · ${esc(data.plantName)}` : ""}</p>
          <div class="dsp-kpis" aria-label="Schedule quantities">
            <div class="dsp-kpi"><span class="dsp-kpi__l">Req</span><span class="dsp-kpi__v dsp-mono">${esc(fmtNum(data.csQty))}</span></div>
            <div class="dsp-kpi"><span class="dsp-kpi__l">Dispatched</span><span class="dsp-kpi__v dsp-mono">${esc(fmtNum(data.dispatchedQty))}</span></div>
            <div class="dsp-kpi"><span class="dsp-kpi__l">Left</span><span class="dsp-kpi__v dsp-kpi__v--accent dsp-mono">${esc(fmtNum(data.aqty))}</span></div>
          </div>
          ${facts ? `<div class="dsp-facts" aria-label="Schedule details">${facts}</div>` : ""}
        </section>
        <section class="dsp-nest-block" aria-label="Dispatches on this schedule">
          ${nestListHtml(data.dispatches, marked)}
        </section>`;
    }
    markSelected(marked ? `sd-${marked}` : null);
    setDetailOpen(true, { posted: true });
    const params = { schedule: String(data.csId) };
    if (marked) params.sd = String(marked);
    if (SFNav) SFNav.item.set(params);
    scrollMarkedNest(postedDetailEl);
  }

  async function openSchedule(csId, markedSd) {
    setStatus("");
    try {
      const data = await fetchSchedule(csId);
      fillScheduleDetail(data, markedSd);
    } catch (err) {
      setStatus(err.message || "Could not load schedule", "error");
    }
  }

  async function loadPrior(csId, markedSd) {
    const token = ++priorToken;
    if (priorEl) {
      priorEl.hidden = true;
      priorEl.innerHTML = "";
    }
    try {
      const data = await fetchSchedule(csId);
      if (token !== priorToken || !current || current.sdId || current.view === "schedule") return;
      if (Number(current.csId) !== Number(csId)) return;
      const rows = data.dispatches || [];
      if (!priorEl || !rows.length) return;
      priorEl.innerHTML = nestListHtml(rows, markedSd);
      priorEl.hidden = false;
      scrollMarkedNest(priorEl);
    } catch (err) {
      if (token === priorToken) setStatus(err.message || "Could not load dispatches on this schedule", "error");
    }
  }

  function dispatchIdFromClick(ev) {
    if (ev.target.closest("[data-sf-qr], a, [data-dsp-print]")) return "";
    const row = ev.target.closest("[data-open-sd]");
    return row ? String(row.getAttribute("data-open-sd") || "") : "";
  }

  function fillPostedDetail(it) {
    current = it;
    const tone = pickTone(it);
    const badgeIcon = tone === "void" ? "cancel" : tone === "return" ? "undo" : "check_circle";
    const invoice = String(it.invoice || "").trim();
    const cardsHref = `/dispatch/cards/${encodeURIComponent(it.sdId)}`;
    const trackHref = window.SF_PERMS && window.SF_PERMS.track ? it.path || `/sd/${encodeURIComponent(it.sdId)}` : "";
    const qrBtn = SFUI
      ? SFUI.qrButton({
          title: `Dispatch ${it.sdId}`,
          sub: [it.partNo, it.custName].filter(Boolean).join(" · "),
          img: it.qr || `/api/dispatch/${encodeURIComponent(it.sdId)}/qr.png`,
          code: String(it.sdId),
          printHref: hasPrintCards(it) ? cardsHref : "",
          pageHref: hasPrintCards(it) ? cardsHref : "",
          trackHref,
        })
      : "";
    const lots = (it.lots || [])
      .map((l) => {
        const released = l.active === false;
        const lotHref = window.SF_PERMS && window.SF_PERMS.track && l.lotNo ? `/lot/${encodeURIComponent(l.lotNo)}` : "";
        const lotLabel = lotHref
          ? `<a class="sf-lot-link" href="${esc(lotHref)}">${esc(l.lotNo)}</a>`
          : esc(l.lotNo);
        return `<div class="dsp-posted-lot${released ? " dsp-posted-lot--off" : ""}"><span>${lotLabel}${released ? " · released" : ""}</span><span>${esc(fmtNum(l.qty))}</span></div>`;
      })
      .join("");
    const voided = tone === "void";
    const statusText = esc(it.statusLabel || "Posted");
    const voidBanner = voided
      ? `<div class="dsp-void-banner dsp-void-banner--detail" role="status"><span class="material-symbols-outlined" aria-hidden="true">${badgeIcon}</span><span>${statusText}</span></div>`
      : "";
    const cornerBadge = voided
      ? ""
      : `<span class="dsp-badge dsp-badge--${tone}"><span class="material-symbols-outlined" aria-hidden="true">${badgeIcon}</span>${statusText}</span>`;
    const leftBit = it.aqty != null && it.aqty !== "" ? `${fmtNum(it.aqty)} left` : "";
    const uplinkMeta = [it.sdate, it.partNo, leftBit].filter(Boolean).join(" · ");
    const uplink = `<button type="button" class="dsp-uplink" data-schedule="${esc(it.csId)}">
          <span class="dsp-uplink__ico" aria-hidden="true"><span class="material-symbols-outlined">calendar_month</span></span>
          <span class="dsp-uplink__body">
            <span class="dsp-uplink__k">Schedule</span>
            <strong class="dsp-uplink__name">${esc(it.scheduleName || it.partNo || "Customer schedule")}</strong>
            ${uplinkMeta ? `<span class="dsp-uplink__meta">${esc(uplinkMeta)}</span>` : ""}
          </span>
          <span class="material-symbols-outlined dsp-uplink__chev" aria-hidden="true">chevron_right</span>
        </button>`;
    if (postedDetailEl) {
      postedDetailEl.innerHTML = `
        ${uplink}
        <section class="dsp-identity${voided ? " dsp-identity--void" : ""}" aria-label="Posted dispatch">
          ${voidBanner}
          <div class="dsp-identity__head">
            <h1 class="dsp-identity__cust">${esc(it.custName)}</h1>
            <div class="dsp-identity__tools">${qrBtn}${cornerBadge}</div>
          </div>
          <p class="dsp-identity__part">
            <b class="dsp-mono">${esc(it.partNo)}</b>
            <span class="dsp-identity__dot" aria-hidden="true">·</span>
            <span>${esc(it.partName)}</span>
          </p>
          <p class="dsp-identity__meta">${esc(it.ddate || it.sdate)} · Unit ${esc(it.csPlantId)}${invoice ? ` · ${esc(invoice)}` : ""}</p>
          <div class="dsp-kpis dsp-kpis--posted" aria-label="Dispatch summary">
            <div class="dsp-kpi"><span class="dsp-kpi__l">Qty</span><span class="dsp-kpi__v dsp-mono">${esc(fmtNum(it.lotSize))}</span></div>
            <div class="dsp-kpi"><span class="dsp-kpi__l">Cards</span><span class="dsp-kpi__v">${esc(it.noCards || "—")}</span></div>
            <div class="dsp-kpi"><span class="dsp-kpi__l">Control</span><span class="dsp-kpi__v">${esc(it.controlNo || "—")}</span></div>
          </div>
          ${it.unitWt || it.shortReason ? `<p class="dsp-identity__meta">${it.unitWt ? `Unit wt ${esc(it.unitWt)}` : ""}${it.unitWt && it.shortReason ? " · " : ""}${it.shortReason ? esc(it.shortReason) : ""}</p>` : ""}
        </section>
        <section class="dsp-lots-block">
          <div class="dsp-lots-head">
            <h2 class="dsp-h"><span class="material-symbols-outlined" aria-hidden="true">list_alt</span><span>FG lots</span></h2>
            <span class="dsp-count">${(it.lots || []).length}</span>
          </div>
          <div class="dsp-posted-lots">${lots || `<div class="dsp-list-empty"><span>No lot lines</span></div>`}</div>
        </section>`;
    }
    markSelected(`sd-${it.sdId}`);
    setDetailOpen(true, { posted: true });
    if (SFNav) SFNav.item.set({ sd: String(it.sdId) });
  }

  async function openPending(csId, markedSd) {
    const it = pendingItems.find((x) => Number(x.csId) === Number(csId));
    if (!it) {
      setStatus("That schedule line is not in the list", "error");
      return;
    }
    setStatus("");
    try {
      const data = await api(`/api/dispatch/fg-lots?compId=${it.compId}&plantId=${it.csPlantId}`);
      fgLots = data.lots || [];
      fillPendingDetail(it, markedSd);
      setStatus("");
    } catch (err) {
      setStatus(err.message || "Could not load FG lots", "error");
    }
  }

  async function openPosted(sdId) {
    setStatus("");
    try {
      const data = await api(`/api/dispatch/posted/${encodeURIComponent(sdId)}`);
      fillPostedDetail(data);
      setStatus("");
    } catch (err) {
      setStatus(err.message || "Could not load dispatch", "error");
    }
  }

  function addResolvedLot(resolved) {
    const lotNo = String(resolved.lotNo || "").trim();
    if (!lotNo || !current || current.sdId || current.view === "schedule") return;
    const avail = Number(resolved.qtyNo) || 0;
    if (avail < 1) {
      setStatus(`${lotNo} has no available FG qty`, "error");
      return;
    }
    if (lotRows.some((r) => r.lotNo.toUpperCase() === lotNo.toUpperCase())) {
      setStatus(`${lotNo} is already on this dispatch`, "error");
      return;
    }
    const headroom = remainingHeadroom();
    if (headroom < 1) {
      setStatus("Remaining schedule qty is already covered", "error");
      return;
    }
    const qty = Math.min(avail, headroom);
    lotRows.push({ lotNo, qty, avail, qdId: resolved.qdId || null });
    if (!fgLots.some((l) => l.lotNo === lotNo)) fgLots.push({ lotNo, qtyNo: avail });
    renderLots();
    const via = resolved.qdId ? `return ${resolved.qdId}` : "LN";
    setStatus(`Added ${lotNo} (${fmtNum(qty)}) via ${via}`, "ok");
  }

  async function resolveScan(raw) {
    if (window.ApiClient?.resolveDispatchLot) {
      return window.ApiClient.resolveDispatchLot(raw, plantId, current && !current.sdId && current.view !== "schedule" ? current.csId : undefined);
    }
    return api("/api/dispatch/resolve-lot", {
      method: "POST",
      body: JSON.stringify({
        scan: raw,
        plantId,
        csId: current && !current.sdId && current.view !== "schedule" ? current.csId : undefined,
      }),
    });
  }

  async function handleLotScan(raw) {
    if (resolving || submitting) return;
    const text = String(raw || "").trim();
    if (!text) return;
    if (current?.view === "schedule" || listTab === "posted" || (current && current.sdId)) {
      setStatus("Switch to Pending to add lots by scan", "error");
      return;
    }
    resolving = true;
    setStatus("Resolving lot…");
    try {
      if (current && !current.sdId) {
        const resolved = await resolveScan(text);
        addResolvedLot(resolved);
        if (queryEl) queryEl.value = "";
        return;
      }
      const resolved = await resolveScan(text);
      const matches = (resolved.matchingCsIds || []).map(Number).filter((n) => n > 0);
      if (!matches.length) {
        scanFilterCsIds = null;
        renderPending();
        setStatus(`No open schedule for ${resolved.partNo || resolved.lotNo}`, "error");
        return;
      }
      if (matches.length === 1) {
        scanFilterCsIds = null;
        if (queryEl) queryEl.value = "";
        await openPending(matches[0]);
        if (current && !current.sdId) addResolvedLot(resolved);
        return;
      }
      scanFilterCsIds = matches;
      if (queryEl) queryEl.value = "";
      if (listTab !== "pending") setListTab("pending");
      else renderPending();
      setStatus(`${matches.length} schedule lines match ${resolved.partNo || resolved.lotNo} — pick one, then scan again`);
    } catch (err) {
      setStatus(err.message || "Could not resolve lot", "error");
    } finally {
      resolving = false;
    }
  }

  async function handleScanText(raw) {
    const text = String(raw || "").trim();
    if (!text) return;
    if (!Scan?.follow) {
      await handleLotScan(text);
      return;
    }
    Scan.follow(text, "dispatch", {
      local: (_p, source) => void handleLotScan(source || text),
      unknown: (q) => {
        scanFilterCsIds = null;
        if (queryEl) queryEl.value = q;
        const hits = listTab === "posted" ? filteredPosted() : filteredPending();
        if (hits.length === 1) {
          if (listTab === "posted") void openPosted(hits[0].sdId);
          else void openPending(hits[0].csId);
          return;
        }
        if (listTab === "posted") renderPosted();
        else renderPending();
        if (!hits.length && Scan.globalSearch) {
          Scan.globalSearch(q);
          return;
        }
        setStatus(hits.length ? "Pick one from the list." : "No matching lines");
      },
    });
  }

  async function loadLists() {
    const qs = `plant=${plantId}&date=${encodeURIComponent(filterDate())}&range=${encodeURIComponent(dateRange)}`;
    setStatus("Loading…");
    try {
      const [pending, posted] = await Promise.all([
        api(`/api/dispatch/queue?${qs}`),
        api(`/api/dispatch/posted?${qs}`),
      ]);
      pendingItems = pending.items || [];
      postedItems = posted.items || [];
      renderPending();
      renderPosted();
      setStatus("");
    } catch (err) {
      pendingItems = [];
      postedItems = [];
      renderPending();
      renderPosted();
      setStatus(err.message || "Could not load list", "error");
    }
  }

  async function askConfirm(message, title) {
    if (SFUI?.confirm) return SFUI.confirm({ title: title || "Confirm", message, okLabel: "Submit" });
    return window.confirm(message);
  }

  async function submitDispatch() {
    if (!current || current.sdId || submitting) return;
    const total = syncLotSize();
    const cards = String(cardsEl?.value || "").trim();
    if (!cards) {
      setStatus("No. of cards is required", "error");
      cardsEl?.focus();
      return;
    }
    if (!lotRows.length || total < 1) {
      setStatus("Scan at least one FG lot", "error");
      return;
    }
    const remaining = Number(current.aqty) || 0;
    if (total > remaining) {
      setStatus(`Total qty (${total}) cannot exceed remaining (${remaining})`, "error");
      return;
    }
    const lots = [];
    const seen = new Set();
    for (const row of lotRows) {
      const lotNo = String(row.lotNo || "").trim();
      const qty = Number(row.qty) || 0;
      if (!lotNo || qty < 1) {
        setStatus("Every scanned lot needs a qty", "error");
        return;
      }
      const key = lotNo.toUpperCase();
      if (seen.has(key)) {
        setStatus(`Duplicate lot ${lotNo}`, "error");
        return;
      }
      seen.add(key);
      if (qty > availFor(lotNo)) {
        setStatus(`Qty for ${lotNo} exceeds available`, "error");
        return;
      }
      lots.push({ lotNo, qty });
    }
    let shortSupplyId = 0;
    if (total < remaining) {
      shortSupplyId = Number(ssEl?.value) || 0;
      if (shortSupplyId < 1) {
        setStatus("Short supply reason is required when qty is less than remaining", "error");
        ssEl?.focus();
        return;
      }
    }
    if (!(await askConfirm("Submit dispatch? This moves the line to PDIR.", "Submit dispatch"))) return;
    submitting = true;
    if (submitBtn) submitBtn.disabled = true;
    setStatus("Submitting…");
    try {
      const result = await api("/api/dispatch/submit", {
        method: "POST",
        body: JSON.stringify({
          csId: current.csId,
          noCards: cards,
          controlNo: String(controlEl?.value || "").trim(),
          unitWt: String(unitWtEl?.value || "").trim(),
          shortSupplyId,
          lots,
        }),
      });
      const csId = current.csId;
      const sdId = result.sdId;
      const message = result.message || "Dispatch submitted";
      await loadLists();
      if (pendingItems.some((x) => Number(x.csId) === Number(csId))) await openPending(csId, sdId);
      else await openSchedule(csId, sdId);
      setStatus(message, "ok");
    } catch (err) {
      setStatus(err.message || "Submit failed", "error");
    } finally {
      submitting = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  async function submitShort() {
    if (!current || current.sdId || submitting) return;
    const shortSupplyId = Number(ssFullEl?.value) || 0;
    if (shortSupplyId < 1) {
      setStatus("Choose a short supply reason", "error");
      ssFullEl?.focus();
      return;
    }
    if (!(await askConfirm("Record 100% short supply for this line?", "Short supply"))) return;
    submitting = true;
    if (submitBtn) submitBtn.disabled = true;
    setStatus("Saving short supply…");
    try {
      const result = await api("/api/dispatch/short-supply", {
        method: "POST",
        body: JSON.stringify({ csId: current.csId, shortSupplyId }),
      });
      const csId = current.csId;
      const sdId = result.sdId;
      const message = result.message || "Short supply saved";
      await loadLists();
      if (pendingItems.some((x) => Number(x.csId) === Number(csId))) await openPending(csId, sdId);
      else await openSchedule(csId, sdId);
      setStatus(message, "ok");
    } catch (err) {
      setStatus(err.message || "Short supply failed", "error");
    } finally {
      submitting = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  function backToList() {
    scanFilterCsIds = null;
    showList();
    if (listTab === "posted") renderPosted();
    else renderPending();
    setStatus("");
  }

  async function startCam() {
    if (!Scan?.capture) {
      setStatus("Scanner not available", "error");
      return;
    }
    try {
      const text = await Scan.capture({ hint: "Hold a return or LN QR inside the frame" });
      if (text) void handleScanText(text);
    } catch (err) {
      setStatus(err.message || "Could not scan", "error");
    }
  }

  unitsEl?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-plant]");
    if (!btn) return;
    plantId = Number(btn.getAttribute("data-plant")) || 1;
    renderUnits();
    showList();
    void loadLists();
  });

  document.getElementById("dsp-tab-pending")?.addEventListener("click", () => setListTab("pending"));
  document.getElementById("dsp-tab-posted")?.addEventListener("click", () => setListTab("posted"));
  document.getElementById("dsp-range-day")?.addEventListener("click", () => setDateRange("day"));
  document.getElementById("dsp-range-month")?.addEventListener("click", () => setDateRange("month"));
  dateEl?.addEventListener("change", () => void loadLists());

  pendingEl?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-cs]");
    if (!btn) return;
    scanFilterCsIds = null;
    void openPending(btn.getAttribute("data-cs"));
  });
  postedEl?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-sd]");
    if (!btn) return;
    void openPosted(btn.getAttribute("data-sd"));
  });
  async function dispatchThisSchedule(csId) {
    const onIso = current && current.sdateIso ? String(current.sdateIso) : "";
    const hasLine = () => pendingItems.some((x) => Number(x.csId) === Number(csId));
    if (!hasLine() && dateEl && onIso) {
      dateEl.value = onIso;
      await loadLists();
    }
    if (!hasLine()) {
      setStatus("Nothing left to dispatch on this schedule", "error");
      return;
    }
    if (listTab !== "pending") {
      listTab = "pending";
      document.querySelectorAll(".dsp-list-tab").forEach((btn) => {
        const on = btn.getAttribute("data-list") === "pending";
        btn.classList.toggle("is-on", on);
        btn.setAttribute("aria-selected", on ? "true" : "false");
      });
      if (pendingEl) pendingEl.hidden = false;
      if (postedEl) postedEl.hidden = true;
    }
    await openPending(csId);
  }

  function onNestClick(ev) {
    const goDispatch = ev.target.closest("[data-dispatch-cs]");
    if (goDispatch) {
      ev.preventDefault();
      void dispatchThisSchedule(goDispatch.getAttribute("data-dispatch-cs"));
      return true;
    }
    const up = ev.target.closest("[data-schedule]");
    if (up && !ev.target.closest("[data-sf-qr], a, [data-dsp-print]")) {
      ev.preventDefault();
      void openSchedule(up.getAttribute("data-schedule"), current && current.sdId);
      return true;
    }
    const sd = dispatchIdFromClick(ev);
    if (!sd) return false;
    ev.preventDefault();
    void openPosted(sd);
    return true;
  }

  postedDetailEl?.addEventListener("click", (ev) => {
    if (onNestClick(ev)) return;
    const printBtn = ev.target.closest("[data-dsp-print]");
    if (printBtn) {
      ev.preventDefault();
      window.SFUI?.printUrl(printBtn.getAttribute("data-dsp-print"));
      return;
    }
    const go = ev.target.closest("a[href]");
    if (go && window.SFUI) {
      ev.preventDefault();
      window.SFUI.go(go.getAttribute("href"));
    }
  });
  detailBodyEl?.addEventListener("click", (ev) => {
    onNestClick(ev);
  });

  lotsEl?.addEventListener("click", (ev) => {
    const del = ev.target.closest("[data-del]");
    if (!del) return;
    lotRows.splice(Number(del.getAttribute("data-del")), 1);
    renderLots();
  });
  lotsEl?.addEventListener("input", (ev) => {
    const t = ev.target;
    if (!(t instanceof HTMLElement) || !t.hasAttribute("data-qty")) return;
    const idx = Number(t.getAttribute("data-qty"));
    if (!lotRows[idx]) return;
    lotRows[idx].qty = Number(/** @type {HTMLInputElement} */ (t).value) || 0;
    syncLotSize();
  });

  queryEl?.addEventListener("input", () => {
    const q = String(queryEl.value || "").trim();
    if (!q || !(Scan && Scan.parse(q))) {
      if (!q) scanFilterCsIds = null;
      if (listTab === "posted") renderPosted();
      else renderPending();
    }
  });
  switchShortBtn?.addEventListener("click", () => setMode("short"));
  switchDispatchBtn?.addEventListener("click", () => setMode("dispatch"));
  submitBtn?.addEventListener("click", () => {
    if (mode === "short") void submitShort();
    else void submitDispatch();
  });
  scanForm?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void handleScanText(queryEl?.value || "");
  });
  camBtn?.addEventListener("click", () => void startCam());
  emptyScanBtn?.addEventListener("click", () => openAddSheet("scan"));
  emptyBrowseBtn?.addEventListener("click", () => openAddSheet("browse"));
  addLotBtn?.addEventListener("click", () => openAddSheet("scan"));
  backBtn?.addEventListener("click", () => backToList());

  sheetBack.set(addSheet, () => closeAddSheet());
  document.getElementById("dsp-add-backdrop")?.addEventListener("click", () => closeAddSheet());
  document.getElementById("dsp-add-close")?.addEventListener("click", () => closeAddSheet());
  document.getElementById("dsp-add-mode-scan")?.addEventListener("click", () => setAddMode("scan"));
  document.getElementById("dsp-add-mode-browse")?.addEventListener("click", () => {
    setAddMode("browse");
    fillBrowseLots();
  });
  document.getElementById("dsp-add-scan-cta")?.addEventListener("click", () => {
    closeAddSheet();
    void startCam();
  });
  document.getElementById("dsp-add-query-go")?.addEventListener("click", () => void addFromQuery());
  addQueryEl?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void addFromQuery();
    }
  });
  browseLotSel?.addEventListener("change", () => syncBrowseControls());
  browseAddBtn?.addEventListener("click", () => pickBrowseLot());

  window.addEventListener("resize", () => {
    if (current) setDetailOpen(true, { posted: !!(current.sdId || current.view === "schedule") });
    else setDetailOpen(false);
  });

  async function boot() {
    if (Scan?.wireMachineDprTab) void Scan.wireMachineDprTab();
    setDetailOpen(false);

    const deep = new URLSearchParams(window.location.search);
    const wantedOn = /^\d{4}-\d{2}-\d{2}$/.test(deep.get("on") || "") ? deep.get("on") : "";
    const openFromUrl = (p) => {
      if (p?.schedule) {
        void openSchedule(p.schedule, p.sd);
        return;
      }
      if (p?.sd) {
        if (listTab !== "posted") {
          listTab = "posted";
          document.querySelectorAll(".dsp-list-tab").forEach((btn) => {
            const on = btn.getAttribute("data-list") === "posted";
            btn.classList.toggle("is-on", on);
            btn.setAttribute("aria-selected", on ? "true" : "false");
          });
          if (pendingEl) pendingEl.hidden = true;
          if (postedEl) postedEl.hidden = false;
        }
        void openPosted(p.sd);
      } else if (p?.cs) void openPending(p.cs);
    };
    const start = SFNav
      ? SFNav.item.init({ keys: ["cs", "sd", "schedule"], open: openFromUrl, close: backToList })
      : null;

    try {
      options = await api("/api/dispatch/options");
    } catch (err) {
      setStatus(err.message || "Could not load options", "error");
      return;
    }

    plantId = Number(options.plants?.[0]?.id) || 1;
    renderUnits();
    if (dateEl) dateEl.value = wantedOn || todayIso();
    fillReasonSelect(ssEl, { allowZero: true });
    fillReasonSelect(ssFullEl, { allowZero: false });
    await loadLists();

    const wantedCs = start?.cs ? Number(start.cs) : 0;
    const hasCs = () => wantedCs > 0 && pendingItems.some((x) => Number(x.csId) === wantedCs);
    if ((wantedCs ? !hasCs() : !pendingItems.length) && (options.plants || []).length > 1) {
      for (const p of options.plants) {
        if (Number(p.id) === plantId) continue;
        plantId = Number(p.id);
        renderUnits();
        await loadLists();
        if (wantedCs ? hasCs() : pendingItems.length || postedItems.length) break;
      }
    }

    if (start?.schedule) await openSchedule(start.schedule, start.sd);
    else if (start?.sd) await openPosted(start.sd);
    else if (start?.cs) await openPending(start.cs);
  }

  void boot();
})();
