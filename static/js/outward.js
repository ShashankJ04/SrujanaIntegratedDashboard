(() => {
  const statusEl = document.getElementById("out-status");
  const layoutEl = document.getElementById("out-layout");
  const railEl = document.getElementById("out-rail");
  const draftsEl = document.getElementById("out-drafts");
  const postedEl = document.getElementById("out-posted");
  const draftCountEl = document.getElementById("out-draft-count");
  const postedCountEl = document.getElementById("out-posted-count");
  const filterDateEl = document.getElementById("out-filter-date");
  const dateCapEl = document.getElementById("out-date-cap");
  const scanForm = document.getElementById("out-scan");
  const detailEl = document.getElementById("out-detail");
  const detailPlaceholderEl = document.getElementById("out-detail-placeholder");
  const detailBodyEl = document.getElementById("out-detail-body");
  const detailFootEl = document.getElementById("out-foot-detail");
  const postedDetailEl = document.getElementById("out-posted-detail");
  const linesEl = document.getElementById("out-lines");
  const emptyEl = document.getElementById("out-empty");
  const countEl = document.getElementById("out-line-count");
  const confirmBtn = document.getElementById("out-confirm");
  const dateEl = document.getElementById("out-date");
  const plantEl = document.getElementById("out-plant");
  const supplierEl = document.getElementById("out-supplier");
  const deliverEl = document.getElementById("out-deliver");
  const totalWtEl = document.getElementById("out-total-wt");
  const totalValEl = document.getElementById("out-total-val");
  const hdrStrip = document.getElementById("out-hdr-strip");
  const hdrSummary = document.getElementById("out-hdr-summary");
  const hdrSheet = document.getElementById("out-hdr-sheet");
  const hdrTitle = document.getElementById("out-hdr-sheet-title");
  const hdrDone = document.getElementById("out-hdr-done");
  const lineSheet = document.getElementById("out-line-sheet");
  const linePartEl = document.getElementById("out-line-sheet-part");
  const lineLotEl = document.getElementById("out-line-sheet-lot");
  const lineStageEl = document.getElementById("out-line-stage");
  const lineAvailEl = document.getElementById("out-line-avail");
  const lineQtyEl = document.getElementById("out-line-qty");
  const lineKgEl = document.getElementById("out-line-kg");
  const lineValueEl = document.getElementById("out-line-value");
  const lineTargetEl = document.getElementById("out-line-target");
  const lineRemarksEl = document.getElementById("out-line-remarks");
  const addSheet = document.getElementById("out-add-sheet");
  const addLineBtn = document.getElementById("out-add-line");
  const addHintEl = document.getElementById("out-add-sheet-hint");
  const addScanPane = document.getElementById("out-add-scan-pane");
  const addBrowsePane = document.getElementById("out-add-browse-pane");
  const browseStageSel = document.getElementById("out-browse-stage-sel");
  const browsePartSel = document.getElementById("out-browse-part-sel");
  const browseLotSel = document.getElementById("out-browse-lot-sel");
  const browseAvailEl = document.getElementById("out-browse-avail");
  const browseAddBtn = document.getElementById("out-browse-add");
  const addQueryEl = document.getElementById("out-add-query");

  /** @type {Record<string, any>} */
  let options = { suppliers: [], plants: [], stages: [], today: "" };
  /** @type {Array<Record<string, any>>} */
  let drafts = [];
  /** @type {Array<Record<string, any>>} */
  let posted = [];
  /** @type {Record<string, any>|null} */
  let draft = null;
  /** @type {string|null} */
  let openReportNo = null;
  let listTab = "drafts";
  let dateFilter = "";
  let pendingRange = "month";
  /** @type {"all"|"eway"|"security"|"dispatched"} */
  let postedStageFilter = "all";
  let kind = "supplier";
  const KIND_KEY = "sf-outward-kind";
  let submitting = false;
  let editIdx = -1;
  let hdrMode = "create"; // create | edit
  let pendingNewLine = null;
  /** @type {Set<number>} */
  let lineErrorIdxs = new Set();
  /** @type {string|null} lot/bin query to add after creating a draft from list scan */
  let pendingScanQuery = null;
  /** Issue plant fixed after scan-until-draft flow until lines are cleared or user leaves draft */
  let lockIssuePlant = false;
  /** @type {(() => void)|null} */
  let startScanFn = null;
  let addMode = "scan"; // scan | browse
  /** @type {Array<Record<string, any>>} */
  let browseStages = [];
  /** @type {Array<Record<string, any>>} */
  let browseParts = [];
  /** @type {Array<Record<string, any>>} */
  let browseLots = [];
  let browseReq = 0;

  function todayIso() {
    return options.today || new Date().toISOString().slice(0, 10);
  }

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isError && !!msg);
  }

  function clearLineErrors() {
    if (!lineErrorIdxs.size) return;
    lineErrorIdxs = new Set();
    linesEl?.querySelectorAll(".out-line.is-error").forEach((el) => {
      el.classList.remove("is-error");
      el.removeAttribute("aria-invalid");
    });
  }

  function markLineErrors(idxs) {
    lineErrorIdxs = new Set(
      (idxs || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0),
    );
    if (!linesEl) return;
    linesEl.querySelectorAll(".out-line").forEach((el) => {
      const idx = Number(el.getAttribute("data-idx"));
      const on = lineErrorIdxs.has(idx);
      el.classList.toggle("is-error", on);
      if (on) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
    });
    const first = linesEl.querySelector(".out-line.is-error");
    if (first && typeof first.scrollIntoView === "function") {
      first.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  function indexesForLot(lotNo) {
    const want = String(lotNo || "").trim();
    if (!want) return [];
    const hits = [];
    (draft?.lines || []).forEach((ln, idx) => {
      if (String(ln.lotNo || "").trim() === want) hits.push(idx);
    });
    return hits;
  }

  /** Map server/client error text to line indexes (lot mentioned in the message). */
  function lineErrorIndexes(msg) {
    const lines = draft?.lines || [];
    const text = String(msg || "").trim();
    if (!text || !lines.length) return [];

    const patterns = [
      /for lot\s+(.+?)\s*\.?$/i,
      /Lot Stock Not Available(?:\s+for\s+(.+?))?\s*\.?$/i,
      /\blot\s+(LN\/[^\s.,;]+)/i,
      /\b(LN\/[0-9A-Za-z./_-]+)\b/,
    ];
    for (const re of patterns) {
      const m = text.match(re);
      const lotHint = String(m?.[1] || "").trim().replace(/[.,;]+$/, "");
      if (!lotHint) continue;
      const hits = indexesForLot(lotHint);
      if (hits.length) return hits;
    }

    const over = [];
    lines.forEach((ln, idx) => {
      const avail = Number(ln.availableQty);
      const qty = Number(ln.qty);
      if (Number.isFinite(avail) && Number.isFinite(qty) && qty > avail) over.push(idx);
    });
    return over;
  }

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
    );
  }

  /** One sprite icon, drawn by SFUI.icon. */
  function ico(name, size = 20, cls = "") {
    return window.SFUI ? window.SFUI.icon(name, { size, cls }) : "";
  }

  function money(n) {
    const x = Number(n);
    if (!Number.isFinite(x)) return 0;
    return Math.round(x * 100) / 100;
  }

  /** ERP ``Math.round(kg * grade)`` for line / DC value. */
  function roundDcValue(n) {
    const x = Number(n);
    if (!Number.isFinite(x)) return 0;
    return Math.round(x);
  }

  function nameById(items, id) {
    const hit = (items || []).find((x) => String(x.id) === String(id));
    return hit ? hit.name || `Unit ${hit.id}` : "";
  }

  function fillSelect(el, items, placeholder) {
    if (!el) return;
    const cur = el.value;
    el.innerHTML = "";
    if (placeholder != null) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = placeholder;
      el.appendChild(opt);
    }
    for (const item of items || []) {
      const opt = document.createElement("option");
      opt.value = String(item.id);
      opt.textContent = item.name || `Unit ${item.id}`;
      el.appendChild(opt);
    }
    if ([...el.options].some((o) => o.value === cur)) el.value = cur;
  }

  function stageOptionsHtml(selectedId, stagesFromLot) {
    const pool =
      stagesFromLot && stagesFromLot.length ? stagesFromLot : options.stages || [];
    return pool
      .map((s) => {
        const sel = Number(s.id) === Number(selectedId) ? " selected" : "";
        const avail = s.availableQty != null ? ` (${s.availableQty} avail)` : "";
        return `<option value="${esc(s.id)}"${sel}>${esc(s.name)}${esc(avail)}</option>`;
      })
      .join("");
  }

  function stageName(line) {
    const pool = line.stages && line.stages.length ? line.stages : options.stages || [];
    const hit = pool.find((s) => Number(s.id) === Number(line.stageId));
    return hit?.name || "Operation";
  }

  const POSTED_STAGES = window.SFUI.DC_STAGES.slice(0, 3);

  /** ERP CM_EWAYBILLSTATUS → card highlight (AP e-way, SP security, SS dispatched). */
  function isInternal() {
    return kind === "internal";
  }

  function applyKindUi() {
    document.querySelectorAll(".out-kind-btn").forEach((btn) => {
      const on = btn.getAttribute("data-kind") === kind;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    const supplierField = supplierEl?.closest(".out-field");
    if (supplierField) supplierField.hidden = isInternal();
    if (supplierEl) supplierEl.required = !isInternal();
    const deliverLabel = document.querySelector('label[for="out-deliver"] .out-field__label span:last-child');
    if (deliverLabel) deliverLabel.textContent = isInternal() ? "To unit" : "Receiving plant";
    const plantLabel = document.querySelector('label[for="out-plant"] .out-field__label span:last-child');
    if (plantLabel) plantLabel.textContent = isInternal() ? "From unit" : "Issue plant";
    const targetField = lineTargetEl?.closest(".out-field");
    if (targetField) targetField.hidden = isInternal();
    if (lineTargetEl) lineTargetEl.required = !isInternal();
    const newBtn = document.getElementById("out-new");
    const newLabel = newBtn?.querySelector("span");
    if (newLabel) newLabel.textContent = isInternal() ? "New transfer" : "New DC";
    if (newBtn) newBtn.setAttribute("aria-label", isInternal() ? "New stock transfer" : "New delivery challan");
    const confirmLabel = confirmBtn?.querySelector("span");
    if (confirmLabel) confirmLabel.textContent = isInternal() ? "Create transfer" : "Create DC";
    const hdrHint = document.querySelector("#out-hdr-sheet .out-sheet__hint");
    if (hdrHint) hdrHint.textContent = isInternal() ? "Set from unit and to unit" : "Set plants and supplier";
    const stripTitle = document.querySelector(".out-strip__title");
    if (stripTitle) stripTitle.textContent = isInternal() ? "Stock transfer" : "Delivery challan";
  }

  async function setKind(next, { reload = true } = {}) {
    const wanted = next === "internal" ? "internal" : "supplier";
    if (kind === wanted && reload) {
      applyKindUi();
      return;
    }
    kind = wanted;
    try {
      localStorage.setItem(KIND_KEY, kind);
    } catch (_) {
      /* private mode */
    }
    applyKindUi();
    if (!reload) return;
    draft = null;
    openReportNo = null;
    showList();
    try {
      options = await ApiClient.getOutwardOptions(kind);
      fillSelect(plantEl, options.plants, "-- select --");
      fillSelect(supplierEl, options.suppliers, "-- select --");
      fillSelect(deliverEl, options.plants, "-- select --");
    } catch (err) {
      setStatus(err.message || "Could not load options", true);
    }
    await refreshLists();
  }

  function postedDispatchStage(p) {
    return window.SFUI.dcStage(p);
  }

  function postedStageCounts() {
    const counts = { all: posted.length, eway: 0, security: 0, dispatched: 0 };
    for (const p of posted) {
      const key = postedDispatchStage(p).key;
      if (counts[key] != null) counts[key] += 1;
    }
    return counts;
  }

  function filteredPosted() {
    if (postedStageFilter === "all") return posted;
    return posted.filter((p) => postedDispatchStage(p).key === postedStageFilter);
  }

  function syncStageFilterPill(animate) {
    const filterEl = document.getElementById("out-stage-filter");
    const track = document.querySelector(".out-stage-filter__track");
    const pill = document.getElementById("out-stage-pill");
    const active = track?.querySelector('.out-stage-filter__btn[aria-selected="true"]');
    if (!filterEl || filterEl.hidden || !track || !pill || !active) return;
    const left = active.offsetLeft;
    const width = active.offsetWidth;
    if (!width) return;
    if (!animate) {
      pill.style.transition = "none";
      pill.style.transform = `translateX(${left}px)`;
      pill.style.width = `${width}px`;
      // force reflow so the next transition can run
      void pill.offsetWidth;
      pill.style.transition = "";
      return;
    }
    pill.style.transform = `translateX(${left}px)`;
    pill.style.width = `${width}px`;
  }

  function updateStageFilterUi() {
    const filterEl = document.getElementById("out-stage-filter");
    const show = listTab === "posted" && !isInternal();
    if (filterEl) filterEl.hidden = !show;
    const counts = postedStageCounts();
    const setN = (id, n) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(n);
    };
    setN("out-sf-all", counts.all);
    setN("out-sf-eway", counts.eway);
    setN("out-sf-security", counts.security);
    setN("out-sf-dispatched", counts.dispatched);
    document.querySelectorAll(".out-stage-filter__btn").forEach((btn) => {
      const on = btn.getAttribute("data-stage-filter") === postedStageFilter;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (!show) return;
    requestAnimationFrame(() => syncStageFilterPill(true));
  }

  function postedStageMarkup(stage) {
    return window.SFUI.dcStageChip(stage);
  }

  /** What the phone's Back button does on each sheet: the same as that sheet's X. */
  const sheetBack = new Map();

  function openSheet(el) {
    if (!el) return;
    el.classList.add("m-sheet");
    el.querySelector(".out-sheet__panel")?.classList.add("m-sheet__panel");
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

  function setListTab(tab) {
    listTab = tab === "posted" ? "posted" : "drafts";
    document.querySelectorAll(".out-list-tab").forEach((btn) => {
      const on = btn.getAttribute("data-list") === listTab;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (draftsEl) draftsEl.hidden = listTab !== "drafts";
    if (postedEl) postedEl.hidden = listTab !== "posted";
    updateStageFilterUi();
    if (window.SFUI?.waveEnter) {
      SFUI.waveEnter(listTab === "posted" ? postedEl : draftsEl, ".out-pick");
    }
    if (listTab === "posted") {
      requestAnimationFrame(() => syncStageFilterPill(false));
    }
  }

  function setPendingRange(range) {
    pendingRange = range === "day" ? "day" : "month";
    document.querySelectorAll(".out-range-btn").forEach((btn) => {
      const on = btn.getAttribute("data-range") === pendingRange;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
    if (dateCapEl) dateCapEl.textContent = pendingRange === "month" ? "Month of" : "Day";
  }

  function isPhone() {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  function setDetailChrome(open) {
    const backBtn = document.getElementById("out-back");
    if (backBtn) backBtn.hidden = !open;
    document.body.classList.toggle("out-detail-open", open);
  }

  function markPostedSelected(reportNo) {
    postedEl?.querySelectorAll(".out-pick--posted").forEach((el) => {
      const on = reportNo && el.getAttribute("data-report") === String(reportNo);
      el.classList.toggle("is-on", !!on);
      if (on) el.setAttribute("aria-current", "true");
      else el.removeAttribute("aria-current");
    });
  }

  // The open draft or posted DC is one history entry (?draft= / ?dc=), so the phone's
  // Back button returns to the list and Forward reopens it.
  function setPostedDcQuery(reportNo) {
    const rn = String(reportNo || "").trim();
    if (rn) window.SFNav?.item.set({ dc: rn });
  }

  function setDraftQuery(id) {
    if (id) window.SFNav?.item.set({ draft: String(id) });
  }

  /** Where the list was scrolled before a draft or DC covered it. */
  let listScroll = null;

  function listScrollEls() {
    return [draftsEl, postedEl, railEl];
  }

  function keepListScroll() {
    if (!draft && !openReportNo && window.SFNav) listScroll = window.SFNav.view.readScroll(listScrollEls());
  }

  function restoreListScroll() {
    if (listScroll && window.SFNav) window.SFNav.view.applyScroll(listScroll, listScrollEls());
    listScroll = null;
  }

  function showList() {
    draft = null;
    openReportNo = null;
    editIdx = -1;
    pendingNewLine = null;
    lineErrorIdxs = new Set();
    lockIssuePlant = false;
    window.SFNav?.item.clear();
    const phone = isPhone();
    layoutEl?.classList.remove("is-card");
    detailEl?.classList.remove("is-open", "out-detail--posted");
    if (detailEl) detailEl.hidden = phone;
    if (detailPlaceholderEl) detailPlaceholderEl.hidden = phone;
    if (detailBodyEl) detailBodyEl.hidden = true;
    if (detailFootEl) detailFootEl.hidden = true;
    if (postedDetailEl) {
      postedDetailEl.hidden = true;
      postedDetailEl.innerHTML = "";
    }
    markPostedSelected(null);
    if (railEl) railEl.hidden = false;
    if (scanForm) scanForm.hidden = false;
    setDetailChrome(false);
    restoreListScroll();
  }

  function showDetail() {
    keepListScroll();
    openReportNo = null;
    setDraftQuery(draft?.id);
    markPostedSelected(null);
    const phone = isPhone();
    layoutEl?.classList.toggle("is-card", phone);
    detailEl?.classList.add("is-open");
    detailEl?.classList.remove("out-detail--posted");
    if (detailEl) detailEl.hidden = false;
    if (detailPlaceholderEl) detailPlaceholderEl.hidden = true;
    if (postedDetailEl) {
      postedDetailEl.hidden = true;
      postedDetailEl.innerHTML = "";
    }
    if (detailBodyEl) {
      detailBodyEl.hidden = false;
      detailBodyEl.scrollTop = 0;
    }
    if (detailFootEl) detailFootEl.hidden = false;
    // Phone: list-only search; desktop keeps find/scan like Weighing
    if (scanForm) scanForm.hidden = phone;
    setDetailChrome(phone);
  }

  function showPostedPane() {
    draft = null;
    editIdx = -1;
    pendingNewLine = null;
    lineErrorIdxs = new Set();
    const phone = isPhone();
    layoutEl?.classList.toggle("is-card", phone);
    detailEl?.classList.add("is-open", "out-detail--posted");
    if (detailEl) detailEl.hidden = false;
    if (detailPlaceholderEl) detailPlaceholderEl.hidden = true;
    if (detailBodyEl) detailBodyEl.hidden = true;
    if (detailFootEl) detailFootEl.hidden = true;
    if (postedDetailEl) postedDetailEl.hidden = false;
    if (scanForm) scanForm.hidden = phone;
    setDetailChrome(phone);
  }

  function postedFact(label, value) {
    const v = value == null || value === "" ? "—" : value;
    return `<div class="out-posted-desk__fact"><span>${esc(label)}</span><strong>${esc(String(v))}</strong></div>`;
  }

  function postedRecordHtml(report) {
    const sf = window.SFUI;
    const perms = window.SF_PERMS || {};
    const stage = sf.dcStage(report);
    const stageLabels = ["E-Way", "Gate", "Out"];
    const stageIcons = ["file-text", "shield", "truck"];
    const activeI = Math.max(0, Math.min(stage.index, 2));
    const statusTone = activeI === 0 ? " sf-rec__status--warn" : activeI === 1 ? " sf-rec__status--go" : "";
    const steps = stageLabels
      .map((label, i) => {
        const cls = i < activeI ? "is-done" : i === activeI ? "is-now" : "";
        const glyph = i < activeI ? "check" : stageIcons[i];
        const node = `<div class="sf-rec__step ${cls}"><span class="sf-rec__dot">${ico(glyph, 16)}</span><span>${label}</span></div>`;
        const bar = i < stageLabels.length - 1 ? `<span class="sf-rec__bar${i < activeI ? " is-done" : ""}"></span>` : "";
        return node + bar;
      })
      .join("");
    const lines = report.lines || [];
    const lineCount = lines.length;
    const eway = report.eWayBillNo && report.eWayBillNo !== "NA" ? report.eWayBillNo : "";
    const ewayDate = report.eWayDate && report.eWayDate !== "NA" ? report.eWayDate : "";
    const dcPath = report.path || sf.paths.dc(report.reportNo);
    const printPath = report.printPath || `${dcPath}/print`;
    const trackHref = perms.track ? dcPath : "";
    const ewayCaption = eway ? `E-Way: ${eway}` : "";
    const hasNum = (v) => v != null && v !== "";
    const kpi = (glyph, label, value, unit) => `<div class="sf-rec__kpi">
        <div class="sf-rec__kpi-k">${ico(glyph, 16)}<span>${esc(label)}</span></div>
        <p class="sf-rec__kpi-v">${esc(value)}${unit ? ` <span>${esc(unit)}</span>` : ""}</p>
      </div>`;
    const lotRows = lines.length
      ? lines
          .map((line) => {
            const lot = String(line.lotNo || "").trim();
            const lotHtml = lot
              ? perms.track
                ? `<a href="${esc(sf.paths.lot(lot))}">${esc(lot)}</a>`
                : esc(lot)
              : "";
            const sub = [lotHtml, line.process ? esc(line.process) : ""].filter(Boolean).join(" · ");
            return `<div class="sf-rec__lot">
              <div>
                <div class="sf-rec__lot-top">
                  <span class="sf-rec__lot-part">${esc(line.partNo || "—")}</span>
                  <span class="sf-rec__kg">${esc(line.kgQty)} kg</span>
                </div>
                ${sub ? `<p class="sf-rec__lot-sub">${sub}</p>` : ""}
              </div>
              <span class="sf-rec__nos">${esc(line.qty)} nos</span>
            </div>`;
          })
          .join("")
      : `<p class="sf-rec__empty">No lots</p>`;
    return `<div class="sf-rec">
      <section class="sf-rec__hero" aria-label="Delivery challan">
        <div class="sf-rec__idrow">
          <div class="sf-rec__id">
            ${ico("truck")}
            <h2>${esc(report.reportNo)}</h2>
            <span class="sf-rec__status${statusTone}">${sf.icon(esc(stage.icon || "truck"), { size: 16 })}${esc(stage.label)}</span>
          </div>
          <button type="button" class="sf-rec__trigger" data-sf-qr aria-label="Show QR code"
            data-qr-title="${esc(report.reportNo)}"
            data-qr-sub="${esc(report.supplierName || "")}"
            data-qr-caption="${esc(ewayCaption)}"
            data-qr-img="${esc(`/api/outward/dc/${report.reportNo}/qr.png`)}"
            data-qr-printhref="${esc(printPath)}"
            data-qr-pagehref="${esc(printPath)}"
            ${trackHref ? `data-qr-trackhref="${esc(trackHref)}"` : ""}>
            ${ico("qr")}
          </button>
        </div>
        <div class="sf-rec__supplier">
          <p>${ico("store", 16)}<span>${esc(report.supplierName || "—")}</span></p>
          <span class="sf-rec__chip">${ico("calendar", 16)}${esc(report.date || "—")}</span>
        </div>
        <div class="sf-rec__route">
          <span>${ico("send", 16)}Issue: ${esc(report.fromPlantName || "—")}</span>
          ${ico("arrow-right", 16)}
          <span>${ico("inbox", 16)}Recv: ${esc(report.returnPlantName || "—")}</span>
        </div>
        ${report.internal ? "" : `<div class="sf-rec__steps" aria-label="Stage: ${esc(stage.label)}">${steps}</div>`}
      </section>
      <section class="sf-rec__kpis" aria-label="Challan totals">
        ${kpi("scale", "Weight", hasNum(report.totalWt) ? report.totalWt : "—", hasNum(report.totalWt) ? "kg" : "")}
        ${kpi("banknote", "Value", hasNum(report.totalValue) ? report.totalValue : "—", "")}
        ${kpi("layers", "Lots", lineCount, lineCount === 1 ? "lot" : "lots")}
      </section>
      ${
        eway
          ? `<section class="sf-rec__strip" aria-label="E-Way bill">
              <div class="sf-rec__split">
                <div class="sf-rec__cell">
                  <div class="sf-rec__kpi-k">${ico("file-text", 16)}<span>E-Way bill</span></div>
                  <p>${esc(eway)}</p>
                </div>
                <div class="sf-rec__cell">
                  <div class="sf-rec__kpi-k">${ico("calendar", 16)}<span>E-Way date</span></div>
                  <p>${esc(ewayDate || "—")}</p>
                </div>
              </div>
            </section>`
          : ""
      }
      <section class="sf-rec__lots-card">
        <button type="button" class="sf-rec__lots-btn" data-sf-rec-lots aria-expanded="true" aria-controls="out-rec-lots">
          <span>${ico("list", 16)}Lots <span class="sf-rec__lots-n">${lineCount}</span></span>
          ${ico("chevron-up", 16, "sf-rec__chev")}
        </button>
        <div class="sf-rec__lots" id="out-rec-lots">${lotRows}</div>
      </section>
    </div>`;
  }

  function renderPostedDc(report) {
    if (!postedDetailEl) return;
    postedDetailEl.className = "out-posted-detail out-posted-detail--desk";
    if (isPhone()) {
      postedDetailEl.className = "out-posted-detail weigh-detail weigh-detail--posted";
      postedDetailEl.innerHTML = postedRecordHtml(report);
      return;
    }
    const sf = window.SFUI;
    const perms = window.SF_PERMS || {};
    const block = sf.dcStageBlock(report);

    const lines = (report.lines || [])
      .map((line) => {
        const lot = String(line.lotNo || "").trim();
        const lotHtml = lot
          ? perms.track
            ? `<a class="sf-lot-link" href="${esc(sf.paths.lot(lot))}">${esc(lot)}</a>`
            : esc(lot)
          : "";
        const sub = [lotHtml ? `# ${lotHtml}` : "", line.process ? esc(line.process) : ""].filter(Boolean).join(" · ");
        return `<li class="out-posted-desk__lot">
          <div class="out-posted-desk__lot-main">
            <div class="out-posted-desk__lot-top">
              <strong class="out-dc-line__part">${esc(line.partNo || "—")}</strong>
              ${line.partName ? `<span class="out-dc-line__name">${esc(line.partName)}</span>` : ""}
            </div>
            ${sub ? `<div class="out-posted-desk__lot-sub">${sub}</div>` : ""}
          </div>
          <span class="out-dc-line__qty">${esc(line.qty)} nos · ${esc(line.kgQty)} kg</span>
        </li>`;
      })
      .join("");

    const dcPath = report.path || sf.paths.dc(report.reportNo);
    const printPath = report.printPath || `${dcPath}/print`;
    const lineCount = (report.lines || []).length;
    const eway = report.eWayBillNo && report.eWayBillNo !== "NA" ? report.eWayBillNo : "";
    const ewayDate = report.eWayDate && report.eWayDate !== "NA" ? report.eWayDate : "";
    const hasNum = (v) => v != null && v !== "";

    const entryStats = [
      ["Date", report.date || "—"],
      ["Weight", hasNum(report.totalWt) ? `${report.totalWt} kg` : "—"],
      ["Value", hasNum(report.totalValue) ? report.totalValue : "—"],
      ["Lots", lineCount],
    ];
    if (eway) {
      entryStats.push(["E-Way bill", eway]);
      if (ewayDate) entryStats.push(["E-Way date", ewayDate]);
    }

    const fromPlant = report.fromPlantName || "—";
    const toPlant = report.returnPlantName || "—";

    const qrHtml = sf.qrButton({
      title: report.reportNo,
      sub: report.supplierName || "",
      img: `/api/outward/dc/${report.reportNo}/qr.png`,
      code: report.reportNo,
    });

    postedDetailEl.innerHTML = `
      <div class="out-posted-desk">
        <header class="out-posted-desk__head">
          <div class="out-posted-desk__id">
            <div class="out-posted-desk__id-line">
              <span class="sf-kicker">Outward DC</span>
              <span class="out-posted-desk__dot" aria-hidden="true">·</span>
              <h2 class="out-dc-id sf-mono">${esc(report.reportNo)}</h2>
            </div>
            ${report.supplierName ? `<p class="out-posted-desk__supplier">${esc(report.supplierName)}</p>` : ""}
            <p class="out-posted-desk__route">
              ${ico("pin", 16)}
              <span>${esc(fromPlant)}</span>
              ${ico("arrow-right", 16)}
              <span>${esc(toPlant)}</span>
            </p>
          </div>
          <div class="out-posted-desk__aside">
            ${block.badge}
            <div class="out-posted-desk__toolbar" role="group" aria-label="DC actions">
              ${qrHtml}
              <button type="button" class="out-posted-desk__tool" data-out-posted-print="${esc(printPath)}">${ico("printer")}Print</button>
              <a class="out-posted-desk__tool" data-out-posted-go href="${esc(printPath)}">${ico("eye")}View</a>
              ${
                perms.track
                  ? `<a class="out-posted-desk__tool out-posted-desk__tool--primary" data-out-posted-go href="${esc(dcPath)}">${ico("route")}Track</a>`
                  : ""
              }
            </div>
          </div>
        </header>
        ${report.internal ? "" : `<div class="out-posted-desk__stage">${block.rail}</div>`}
        <div class="out-posted-desk__facts" aria-label="Challan totals">${entryStats
          .map(([l, v]) => postedFact(l, v))
          .join("")}</div>
        <section class="out-posted-desk__body" aria-label="Lots">
          <h3 class="out-posted-desk__lots-h">Lots (${lineCount})</h3>
          <ul class="out-dc-lines out-dc-lines--desk">${lines || '<li class="out-dc-lines__empty">No lots</li>'}</ul>
        </section>
      </div>`;
  }

  async function openPosted(reportNo) {
    const rn = String(reportNo || "").trim();
    if (!rn) return;
    try {
      setStatus("Loading DC…");
      const report = await ApiClient.getOutwardDc(rn);
      keepListScroll();
      openReportNo = report.reportNo || rn;
      setPostedDcQuery(openReportNo);
      if (listTab !== "posted") setListTab("posted");
      showPostedPane();
      renderPostedDc(report);
      markPostedSelected(openReportNo);
      setStatus("");
    } catch (err) {
      setStatus(err.message || "Could not open DC", true);
      // A DC that would not open must not leave an empty detail pane (or a dead ?dc= entry).
      if (!draft && !openReportNo) showList();
    }
  }

  function updateHeaderStrip() {
    if (!draft || !hdrSummary) return;
    const pretty = draft.dateDisplay || draft.date || "";
    hdrSummary.innerHTML = `
      <span class="out-strip__meta out-strip__meta--mono">
        ${ico("calendar", 16)}
        ${esc(pretty)}
      </span>
      <span class="out-strip__meta out-strip__meta--strong">
        ${ico("store", 16)}
        ${esc(draft.supplierName || "")}
      </span>
      <span class="out-strip__meta">
        ${ico("factory", 16)}
        ${esc(draft.plantName || "")}
        ${ico("arrow-right", 16, "out-pick__arrow")}
        ${esc(draft.deliverPlantName || "")}
      </span>`;
  }

  function renderEmpty() {
    if (!emptyEl) return;
    emptyEl.innerHTML = `
      <div class="out-empty__copy">
        <p class="out-empty__title">Add your first lot</p>
        <p class="out-empty__body">Scan a QR, or pick Stage → Part → Lot from stock.</p>
      </div>
      <div class="out-empty__paths">
        <button type="button" class="out-empty__path out-empty__path--primary" id="out-empty-scan">
          <span class="out-empty__path-ico" aria-hidden="true">
            ${ico("qr-finder")}
          </span>
          <strong>Scan QR</strong>
          <span>Lot or bin tag</span>
        </button>
        <button type="button" class="out-empty__path" id="out-empty-browse">
          <span class="out-empty__path-ico" aria-hidden="true">
            ${ico("layers")}
          </span>
          <strong>Browse stock</strong>
          <span>Stage → Part → Lot</span>
        </button>
      </div>`;
    emptyEl.querySelector("#out-empty-scan")?.addEventListener("click", () => {
      openAddSheet("scan");
    });
    emptyEl.querySelector("#out-empty-browse")?.addEventListener("click", () => {
      openAddSheet("browse");
    });
  }

  function setHdrCta(label, withArrow) {
    if (!hdrDone) return;
    hdrDone.innerHTML = withArrow
      ? `<span>${esc(label)}</span>${ico("arrow-right")}`
      : `<span>${esc(label)}</span>`;
  }

  function recomputeDetail() {
    const lines = draft?.lines || [];
    let wt = 0;
    let val = 0;
    for (const line of lines) {
      wt += Number(line.kgQty) || 0;
      val += Number(line.kgQtyValue) || 0;
    }
    if (totalWtEl) totalWtEl.textContent = String(money(wt));
    if (totalValEl) totalValEl.textContent = String(money(val));
    if (countEl) countEl.textContent = String(lines.length);
    if (emptyEl) {
      emptyEl.hidden = lines.length > 0;
      emptyEl.setAttribute("aria-hidden", lines.length > 0 ? "true" : "false");
    }
    if (linesEl) linesEl.hidden = lines.length === 0;
    if (addLineBtn) addLineBtn.hidden = lines.length === 0;
    updateHeaderStrip();
    if (confirmBtn) confirmBtn.disabled = submitting || !lines.length;
  }

  function renderLines() {
    if (!linesEl || !draft) return;
    const lines = draft.lines || [];
    linesEl.innerHTML = lines
      .map((line, idx) => {
        const bad = lineErrorIdxs.has(idx);
        return `<article class="out-line${bad ? " is-error" : ""}" data-idx="${idx}" tabindex="0" role="button" aria-label="Edit ${esc(line.partNo)}"${bad ? ' aria-invalid="true"' : ""}>
          <div class="out-line__body">
            <div class="out-line__part">${esc(line.partNo)}</div>
            <div class="out-line__name">${esc(line.partName || "")}</div>
            <div class="out-line__lot out-mono">${esc(line.lotNo)}</div>
            <div class="out-line__stage-row">
              <span class="out-line__chip">${esc(stageName(line))}</span>
              <span class="out-line__kg out-mono">${esc(money(line.kgQty))} kg</span>
            </div>
          </div>
          <div class="out-line__metrics">
            <button type="button" class="out-line__trash" data-remove="${idx}" aria-label="Remove line">
              ${ico("trash")}
            </button>
            <div>
              <div class="out-line__qty out-mono">${esc(line.qty)}</div>
              <div class="out-line__qty-unit">Nos</div>
              <div class="out-line__avail">of ${esc(line.availableQty)} avail</div>
            </div>
          </div>
        </article>`;
      })
      .join("");
    if (window.PhoneUI?.stagger && lines.length) window.PhoneUI.stagger(linesEl, ".out-line");
    recomputeDetail();
    syncHdrPlantLock();
  }

  function listEmpty(message, glyph) {
    return `<div class="out-list-empty m-empty">
      ${ico(glyph, 40)}
      <p>${esc(message)}</p>
    </div>`;
  }

  /** Text typed in the search box, used to narrow the two lists. */
  function listQuery() {
    return String(document.getElementById("out-query")?.value || "").trim().toLowerCase();
  }

  function rowMatches(row, query) {
    if (!query) return true;
    return [row.reportNo, row.supplierName, row.plantName, row.deliverPlantName, row.dateDisplay, row.date]
      .join(" ")
      .toLowerCase()
      .includes(query);
  }

  function renderLists() {
    if (draftCountEl) draftCountEl.textContent = String(drafts.length);
    if (postedCountEl) postedCountEl.textContent = String(posted.length);
    const query = listQuery();
    const noMatch = "Nothing here matches. Press Enter to search the floor.";

    if (draftsEl) {
      const draftRows = drafts.filter((d) => rowMatches(d, query));
      if (!drafts.length) {
        draftsEl.innerHTML = listEmpty(`No drafts for this ${pendingRange}.`, "inbox");
      } else if (!draftRows.length) {
        draftsEl.innerHTML = listEmpty(noMatch, "inbox");
      } else {
        draftsEl.innerHTML = draftRows
          .map(
            (d) => `<div class="out-pick out-pick--draft">
              <button type="button" class="out-pick__main" data-draft="${esc(d.id)}" aria-label="Open draft for ${esc(d.supplierName)}">
                <span class="out-pick__body">
                  <span class="out-pick__top">
                    <strong class="out-pick__title">
                      ${ico("pencil", 16, "out-pick__ico")}
                      <span class="out-pick__id">${esc(d.supplierName)}</span>
                    </strong>
                    <span class="out-pick__date">${esc(d.dateDisplay || d.date)}</span>
                  </span>
                  <span class="out-pick__route-row">
                    ${ico("factory", 16)}
                    <span class="out-pick__route-text">${esc(d.plantName)}</span>
                    ${ico("arrow-right", 16, "out-pick__arrow")}
                    <span class="out-pick__route-text">${esc(d.deliverPlantName)}</span>
                  </span>
                  <span class="out-pick__meta">
                    <span class="out-pick__chip out-pick__chip--lines">
                      ${ico("package", 16)}
                      ${esc(d.lineCount)} line${d.lineCount === 1 ? "" : "s"}
                    </span>
                    <span class="out-pick__chip out-pick__chip--wt">
                      ${ico("scale", 16)}
                      ${esc(d.totalWt)} kg · ${esc(d.totalValue)}
                    </span>
                  </span>
                </span>
                <span class="out-pick__chev" aria-hidden="true">
                  ${ico("chevron-right")}
                </span>
              </button>
              <button type="button" class="out-pick__trash" data-delete-draft="${esc(d.id)}" aria-label="Delete draft for ${esc(d.supplierName)}">
                ${ico("trash")}
              </button>
            </div>`
          )
          .join("");
        if (window.SFUI?.waveEnter) window.SFUI.waveEnter(draftsEl, ".out-pick");
        else if (window.PhoneUI?.stagger) window.PhoneUI.stagger(draftsEl, ".out-pick");
      }
    }

    updateStageFilterUi();

    if (postedEl) {
      const staged = filteredPosted();
      const rows = staged.filter((p) => rowMatches(p, query));
      if (!posted.length) {
        postedEl.innerHTML = listEmpty(`No posted DCs for this ${pendingRange}.`, "check-circle");
      } else if (staged.length && !rows.length) {
        postedEl.innerHTML = listEmpty(noMatch, "check-circle");
      } else if (!rows.length) {
        const stageLabel =
          POSTED_STAGES.find((s) => s.key === postedStageFilter)?.label || "this stage";
        postedEl.innerHTML = listEmpty(`No DCs in ${stageLabel} for this ${pendingRange}.`, "check-circle");
      } else {
        postedEl.innerHTML = rows
          .map((p) => {
            const stage = postedDispatchStage(p);
            return `<button type="button" class="out-pick out-pick--posted out-pick--stage-${esc(stage.key)}" data-report="${esc(p.reportNo)}" data-stage="${esc(stage.key)}">
              <span class="out-pick__body">
                <span class="out-pick__top">
                  <strong class="out-pick__title">
                    ${ico("check-circle", 16, "out-pick__ico")}
                    <span class="out-pick__id out-mono">${esc(p.reportNo || "—")}</span>
                  </strong>
                  <span class="out-pick__top-end">
                    ${postedStageMarkup(stage)}
                    <span class="out-pick__date">${esc(p.dateDisplay || p.date)}</span>
                  </span>
                </span>
                ${p.supplierName ? `<span class="out-pick__sub">${esc(p.supplierName)}</span>` : ""}
                <span class="out-pick__route-row">
                  ${ico("factory", 16)}
                  <span class="out-pick__route-text">${esc(p.plantName)}</span>
                  ${ico("arrow-right", 16, "out-pick__arrow")}
                  <span class="out-pick__route-text">${esc(p.deliverPlantName)}</span>
                </span>
                <span class="out-pick__meta">
                  <span class="out-pick__chip out-pick__chip--wt-ok">
                    ${ico("scale", 16)}
                    ${esc(p.totalWt)} kg · ${esc(p.totalValue)}
                  </span>
                </span>
              </span>
              <span class="out-pick__chev" aria-hidden="true">
                ${ico("chevron-right")}
              </span>
            </button>`;
          })
          .join("");
        if (window.SFUI?.waveEnter) window.SFUI.waveEnter(postedEl, ".out-pick");
        else {
          postedEl.querySelectorAll(".out-pick").forEach((el, i) => {
            el.style.setProperty("--out-stagger", `${Math.min(i, 8) * 45}ms`);
            el.classList.remove("m-enter");
            el.classList.add("out-pick--enter");
          });
        }
        markPostedSelected(openReportNo);
      }
    }
  }

  async function refreshLists() {
    if (filterDateEl) dateFilter = filterDateEl.value || todayIso();
    const range = pendingRange;
    setStatus("Loading…");
    try {
      const [d, p] = await Promise.all([
        ApiClient.getOutwardDrafts(dateFilter, range, kind),
        ApiClient.getOutwardPosted(dateFilter, range, kind),
      ]);
      drafts = Array.isArray(d) ? d : [];
      posted = Array.isArray(p) ? p : [];
      renderLists();
      setStatus("");
    } catch (err) {
      setStatus(err.message || "Could not load lists", true);
    }
  }

  async function openDraft(id) {
    try {
      draft = await ApiClient.getOutwardDraft(id);
      showDetail();
      renderEmpty();
      renderLines();
      setStatus("");
    } catch (err) {
      // Gone (posted or deleted): drop its history entry and show the list.
      if (!draft && !openReportNo) showList();
      setStatus(err.message || "Could not open draft", true);
    }
  }

  /** A draft reached through the address bar or Back. It may have been posted since. */
  async function openDraftFromUrl(id) {
    await openDraft(id);
    if (draft) return;
    setListTab("posted");
    setStatus("That draft is no longer open. It was posted or deleted.");
  }

  async function deleteDraft(id) {
    const hit = drafts.find((d) => Number(d.id) === Number(id));
    const label = hit?.supplierName || "this draft";
    const sf = window.SFUI;
    const ok = sf?.confirm
      ? await sf.confirm({
          title: "Delete draft?",
          message: `Remove the draft for ${label}. This can’t be undone.`,
          okLabel: "Delete",
          cancelLabel: "Keep draft",
          danger: true,
        })
      : window.confirm(`Delete draft for ${label}?`);
    if (!ok) return;
    try {
      await ApiClient.deleteOutwardDraft(id);
      if (draft && Number(draft.id) === Number(id)) {
        showList();
      }
      setStatus("Draft deleted");
      await refreshLists();
    } catch (err) {
      setStatus(err.message || "Could not delete draft", true);
    }
  }

  function plantIdFromLotText(raw) {
    const m = String(raw || "").trim().match(/LN\/(\d+)\/\d{2}-\d{2}\/\d+/i);
    if (!m) return null;
    const pid = Number(m[1]);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  }

  function applySuggestedPlant(suggestedPlantId) {
    if (!plantEl) return;
    const pid = Number(suggestedPlantId);
    if (Number.isFinite(pid) && pid > 0) {
      const value = String(pid);
      if ([...plantEl.options].some((o) => o.value === value)) {
        plantEl.value = value;
        return;
      }
    }
    if (options.plants?.length === 1) {
      plantEl.value = String(options.plants[0].id);
    }
  }

  function issuePlantLocked() {
    if (pendingScanQuery || lockIssuePlant) return true;
    return !!(draft && (draft.lines || []).length);
  }

  function syncHdrPlantLock() {
    if (!plantEl) return;
    const locked = issuePlantLocked();
    plantEl.disabled = locked;
    plantEl.closest(".out-field")?.classList.toggle("out-field--locked", locked);
  }

  function showHeaderError(msg) {
    const el = document.getElementById("out-hdr-error");
    if (!el) {
      setStatus(msg, true);
      return;
    }
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  function unitOptions(select) {
    return [...(select?.options || [])].filter((opt) => opt.value !== "");
  }

  /**
   * Internal transfers go between two different units.
   * When one side changes, the other side moves to a different unit
   * if it is empty or matches the unit that was just chosen.
   * Every unit stays selectable, so either side can change direction.
   */
  function syncInternalUnits(changed) {
    if (!plantEl || !deliverEl) return;
    for (const select of [plantEl, deliverEl]) {
      for (const opt of unitOptions(select)) opt.disabled = false;
    }
    if (!isInternal()) return;

    const source = changed === "deliver" ? deliverEl : plantEl;
    const target = source === plantEl ? deliverEl : plantEl;
    if (!source.value && target.value) {
      return syncInternalUnits(target === plantEl ? "plant" : "deliver");
    }
    if (source.value && (!target.value || target.value === source.value)) {
      const other = unitOptions(target).find((opt) => opt.value !== source.value);
      if (other) target.value = other.value;
    }
  }

  function openHdrCreate(suggestedPlantId) {
    hdrMode = "create";
    if (!pendingScanQuery) lockIssuePlant = false;
    if (hdrTitle) hdrTitle.textContent = isInternal() ? "New stock transfer" : "New delivery challan";
    setHdrCta("Continue", true);
    if (dateEl) dateEl.value = todayIso();
    applySuggestedPlant(suggestedPlantId);
    syncHdrPlantLock();
    showHeaderError("");
    syncInternalUnits("plant");
    openSheet(hdrSheet);
  }

  /** New DC: if the search box already has a lot/bin, treat that as the add — picks issue plant. */
  function openNewDc() {
    const text = String(document.getElementById("out-query")?.value || "").trim();
    if (!text) {
      openHdrCreate();
      return;
    }
    const parsed = window.ShopFloorScan?.parse(text);
    if (parsed?.kind === "lot" || parsed?.kind === "bin") {
      void addLot(text);
      return;
    }
    openHdrCreate();
  }

  function openHdrEdit() {
    if (!draft) return;
    hdrMode = "edit";
    if (hdrTitle) hdrTitle.textContent = isInternal() ? "Stock transfer" : "Delivery challan";
    setHdrCta("Save", false);
    if (dateEl) dateEl.value = draft.date || todayIso();
    if (plantEl) plantEl.value = String(draft.plantId || "");
    if (supplierEl) supplierEl.value = String(draft.supplierId || "");
    if (deliverEl) deliverEl.value = String(draft.deliverPlantId || "");
    syncHdrPlantLock();
    showHeaderError("");
    syncInternalUnits("plant");
    openSheet(hdrSheet);
  }

  function outwardStockAtPlant(resolved) {
    const stages = resolved.stages || [];
    const stage =
      stages.length === 1
        ? stages[0]
        : stages.find((s) => s.id === resolved.stageId) || stages[0] || null;
    const available = stage
      ? Number(stage.availableQty) || 0
      : Number(resolved.availableQty) || 0;
    return { stages, available };
  }

  async function assertOutwardLotAtPlant(scanText, plantId) {
    const resolved = await ApiClient.resolveOutwardLot(scanText, null, plantId, kind);
    const { stages, available } = outwardStockAtPlant(resolved);
    if (available <= 0 && !stages.length) {
      throw new Error(`No available stock for ${resolved.lotNo || "that lot"}`);
    }
    return resolved;
  }

  async function buildLineFromScan(text, plantId) {
    const resolved = await assertOutwardLotAtPlant(text, plantId);
    const { stages, available } = outwardStockAtPlant(resolved);
    const stage =
      stages.length === 1
        ? stages[0]
        : stages.find((s) => s.id === resolved.stageId) || stages[0] || null;
    const qty = available > 0 ? available : 1;
    const grade = Number(resolved.currGradeValue) || 0;
    return {
      compId: resolved.compId,
      partNo: resolved.partNo,
      partName: resolved.partName,
      lotNo: resolved.lotNo,
      plantId: plantId || resolved.plantId,
      materialType: resolved.materialType,
      currGradeValue: grade,
      stages,
      stageId: stage?.id || resolved.stageId || "",
      availableQty: available,
      qty,
      kgQty: 0,
      kgQtyValue: 0,
      targetDate: todayIso(),
      remarks: "",
    };
  }

  async function saveHeader() {
    const dcDate = hdrMode === "edit" && draft?.date ? draft.date : todayIso();
    const payload = {
      date: dcDate,
      plantId: Number(plantEl?.value),
      supplierId: isInternal() ? 0 : Number(supplierEl?.value),
      deliverPlantId: Number(deliverEl?.value),
      kind,
    };
    if (!payload.plantId || !payload.deliverPlantId || (!isInternal() && !payload.supplierId)) {
      showHeaderError(isInternal() ? "From unit and to unit are required." : "Plants and supplier are required.");
      return;
    }
    if (isInternal() && payload.plantId === payload.deliverPlantId) {
      showHeaderError("To unit must be a different unit.");
      return;
    }
    try {
      if (hdrMode === "create") {
        const queued = pendingScanQuery;
        if (queued) {
          setStatus("Checking lot stock…");
          await assertOutwardLotAtPlant(queued, payload.plantId);
          lockIssuePlant = true;
        }
        draft = await ApiClient.createOutwardDraft(payload);
        pendingScanQuery = null;
        closeSheet(hdrSheet);
        await refreshLists();
        showDetail();
        renderEmpty();
        renderLines();
        if (queued) {
          setStatus("Draft created. Adding scanned lot…");
          await addLot(queued);
        } else {
          setStatus("Draft created. Scan or browse to add lines.");
        }
      } else if (draft) {
        draft = await ApiClient.patchOutwardDraft(draft.id, payload);
        closeSheet(hdrSheet);
        updateHeaderStrip();
        await refreshLists();
        setStatus("Header updated.");
      }
    } catch (err) {
      showHeaderError(err.message || "Could not save header");
    }
  }

  async function persistLines() {
    if (!draft) return;
    draft = await ApiClient.patchOutwardDraft(draft.id, { lines: draft.lines || [] });
    renderLines();
    if (!(draft.lines || []).length) {
      lockIssuePlant = false;
      syncHdrPlantLock();
    }
    await refreshLists();
  }

  function syncLineSheetFields(line) {
    if (!line) return;
    if (linePartEl) linePartEl.textContent = line.partNo || "Part";
    if (lineLotEl) {
      const lot = line.lotNo || "";
      lineLotEl.innerHTML = lot
        ? `${ico("tag", 16)}<span>${esc(lot)}</span>`
        : "";
    }
    if (lineStageEl) lineStageEl.innerHTML = stageOptionsHtml(line.stageId, line.stages);
    if (lineAvailEl) lineAvailEl.value = String(line.availableQty ?? "");
    if (lineQtyEl) {
      lineQtyEl.value = String(line.qty ?? "");
      lineQtyEl.max = String(line.availableQty || "");
    }
    if (lineKgEl) lineKgEl.value = String(line.kgQty ?? 0);
    if (lineValueEl) lineValueEl.value = String(line.kgQtyValue ?? 0);
    if (lineTargetEl) {
      lineTargetEl.min = todayIso();
      lineTargetEl.value = line.targetDate || todayIso();
    }
    if (lineRemarksEl) lineRemarksEl.value = line.remarks || "";
  }

  function readLineSheetInto(line) {
    if (!line) return;
    if (lineStageEl) line.stageId = Number(lineStageEl.value);
    if (lineQtyEl) line.qty = Number(lineQtyEl.value) || 0;
    if (lineKgEl) line.kgQty = Number(lineKgEl.value) || 0;
    if (lineValueEl) line.kgQtyValue = roundDcValue(lineValueEl.value);
    if (lineTargetEl) line.targetDate = lineTargetEl.value;
    if (lineRemarksEl) line.remarks = lineRemarksEl.value;
  }

  function openLineEditor(idx) {
    if (!draft) return;
    clearLineErrors();
    editIdx = idx;
    pendingNewLine = null;
    syncLineSheetFields(draft.lines[idx]);
    openSheet(lineSheet);
  }

  function openNewLineEditor(line) {
    pendingNewLine = line;
    editIdx = -1;
    syncLineSheetFields(line);
    openSheet(lineSheet);
  }

  function setAddMode(mode) {
    addMode = mode === "browse" ? "browse" : "scan";
    document.querySelectorAll(".out-add-mode").forEach((btn) => {
      const on = btn.getAttribute("data-mode") === addMode;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (addScanPane) addScanPane.hidden = addMode !== "scan";
    if (addBrowsePane) addBrowsePane.hidden = addMode !== "browse";
    if (addHintEl) {
      addHintEl.textContent =
        addMode === "browse"
          ? "Pick stage, then part, then lot"
          : "Scan a QR or enter a lot code";
    }
  }

  function fillBrowseSelect(el, items, placeholder, labelFn) {
    if (!el) return;
    const cur = el.value;
    el.innerHTML = "";
    const opt0 = document.createElement("option");
    opt0.value = "";
    opt0.textContent = placeholder;
    el.appendChild(opt0);
    for (const item of items || []) {
      const opt = document.createElement("option");
      opt.value = String(item.value);
      opt.textContent = labelFn(item);
      el.appendChild(opt);
    }
    if ([...el.options].some((o) => o.value === cur)) el.value = cur;
    else el.value = "";
  }

  function selectedBrowseStage() {
    const id = Number(browseStageSel?.value || 0);
    return browseStages.find((s) => Number(s.id) === id) || null;
  }

  function selectedBrowsePart() {
    const id = Number(browsePartSel?.value || 0);
    return browseParts.find((p) => Number(p.compId) === id) || null;
  }

  function selectedBrowseLot() {
    const lotNo = String(browseLotSel?.value || "");
    return browseLots.find((l) => l.lotNo === lotNo) || null;
  }

  function syncBrowseControls() {
    const stage = selectedBrowseStage();
    const part = selectedBrowsePart();
    const lot = selectedBrowseLot();
    if (browsePartSel) browsePartSel.disabled = !stage;
    if (browseLotSel) browseLotSel.disabled = !part;
    if (browseAddBtn) browseAddBtn.disabled = !lot;
    if (browseAvailEl) {
      if (lot) {
        browseAvailEl.hidden = false;
        browseAvailEl.innerHTML = `Available <span class="out-mono">${esc(lot.availableQty)}</span> Nos`;
      } else if (part) {
        browseAvailEl.hidden = false;
        browseAvailEl.innerHTML = `Part stock <span class="out-mono">${esc(part.availableQty)}</span> Nos at this stage`;
      } else {
        browseAvailEl.hidden = true;
        browseAvailEl.textContent = "";
      }
    }
  }

  function resetBrowse() {
    browseStages = [];
    browseParts = [];
    browseLots = [];
    fillBrowseSelect(browseStageSel, [], "-- select stage --", () => "");
    fillBrowseSelect(browsePartSel, [], "-- select part --", () => "");
    fillBrowseSelect(browseLotSel, [], "-- select lot --", () => "");
    if (browsePartSel) browsePartSel.disabled = true;
    if (browseLotSel) browseLotSel.disabled = true;
    if (browseAddBtn) browseAddBtn.disabled = true;
    if (browseAvailEl) {
      browseAvailEl.hidden = true;
      browseAvailEl.textContent = "";
    }
  }

  async function loadBrowseStages() {
    if (!browseStageSel || !draft?.plantId) return;
    const req = ++browseReq;
    browseStageSel.disabled = true;
    fillBrowseSelect(browseStageSel, [], "Loading stages…", () => "");
    try {
      const res = await ApiClient.getOutwardStockStages(draft.plantId, kind);
      if (req !== browseReq) return;
      browseStages = res.stages || [];
      fillBrowseSelect(
        browseStageSel,
        browseStages.map((s) => ({
          value: s.id,
          id: s.id,
          name: s.name,
          availableQty: s.availableQty,
        })),
        browseStages.length ? "-- select stage --" : "No stocked stages",
        (s) => `${s.name} (${s.availableQty} avail)`
      );
      browseStageSel.disabled = !browseStages.length;
      syncBrowseControls();
    } catch (err) {
      if (req !== browseReq) return;
      fillBrowseSelect(browseStageSel, [], err.message || "Could not load stages", () => "");
      browseStageSel.disabled = false;
      setStatus(err.message || "Could not load stages", true);
    }
  }

  async function loadBrowseParts() {
    const stage = selectedBrowseStage();
    browseParts = [];
    browseLots = [];
    fillBrowseSelect(browseLotSel, [], "-- select lot --", () => "");
    if (!browsePartSel || !draft?.plantId || !stage) {
      fillBrowseSelect(browsePartSel, [], "-- select part --", () => "");
      syncBrowseControls();
      return;
    }
    const req = ++browseReq;
    browsePartSel.disabled = true;
    fillBrowseSelect(browsePartSel, [], "Loading parts…", () => "");
    try {
      const res = await ApiClient.getOutwardStockParts(draft.plantId, stage.id, "", kind);
      if (req !== browseReq) return;
      browseParts = res.parts || [];
      fillBrowseSelect(
        browsePartSel,
        browseParts.map((p) => ({
          value: p.compId,
          ...p,
        })),
        browseParts.length ? "-- select part --" : "No parts at this stage",
        (p) => `${p.partNo} — ${p.partName || "?"} (${p.availableQty})`
      );
      browsePartSel.disabled = !browseParts.length;
      syncBrowseControls();
    } catch (err) {
      if (req !== browseReq) return;
      fillBrowseSelect(browsePartSel, [], err.message || "Could not load parts", () => "");
      browsePartSel.disabled = false;
      setStatus(err.message || "Could not load parts", true);
    }
  }

  async function loadBrowseLots() {
    const stage = selectedBrowseStage();
    const part = selectedBrowsePart();
    browseLots = [];
    if (!browseLotSel || !draft?.plantId || !stage || !part) {
      fillBrowseSelect(browseLotSel, [], "-- select lot --", () => "");
      syncBrowseControls();
      return;
    }
    const req = ++browseReq;
    browseLotSel.disabled = true;
    fillBrowseSelect(browseLotSel, [], "Loading lots…", () => "");
    try {
      const res = await ApiClient.getOutwardStockLots(
        draft.plantId,
        stage.id,
        part.compId,
        kind
      );
      if (req !== browseReq) return;
      browseLots = res.lots || [];
      fillBrowseSelect(
        browseLotSel,
        browseLots.map((l) => ({ value: l.lotNo, ...l })),
        browseLots.length ? "-- select lot --" : "No lots for this part",
        (l) => `${l.lotNo} (${l.availableQty} avail)`
      );
      browseLotSel.disabled = !browseLots.length;
      syncBrowseControls();
    } catch (err) {
      if (req !== browseReq) return;
      fillBrowseSelect(browseLotSel, [], err.message || "Could not load lots", () => "");
      browseLotSel.disabled = false;
      setStatus(err.message || "Could not load lots", true);
    }
  }

  function openAddSheet(mode) {
    if (!draft) {
      openNewDc();
      return;
    }
    setAddMode(mode || "scan");
    resetBrowse();
    if (addQueryEl) addQueryEl.value = "";
    openSheet(addSheet);
    if (addMode === "browse") void loadBrowseStages();
    else addQueryEl?.focus();
  }

  function closeAddSheet() {
    closeSheet(addSheet);
  }

  async function pickBrowseLot(lotNo) {
    const stage = selectedBrowseStage();
    if (!lotNo || !stage) return;
    closeAddSheet();
    setStatus("Resolving lot…");
    try {
      const plantId = draft.plantId ? Number(draft.plantId) : null;
      const resolved = await ApiClient.resolveOutwardLot(lotNo, stage.id, plantId, kind);
      const resolvedStage =
        resolved.stages?.find((s) => Number(s.id) === Number(stage.id)) ||
        resolved.stages?.find((s) => s.id === resolved.stageId) ||
        resolved.stages?.[0] ||
        stage;
      const available = resolvedStage
        ? Number(resolvedStage.availableQty) || Number(resolved.availableQty) || 0
        : Number(resolved.availableQty) || 0;
        if (available <= 0 && !(resolved.stages || []).length) {
        setStatus(`No available stock for ${resolved.lotNo || "that lot"}`, true);
        return;
      }
      const dup = (draft.lines || []).find(
        (l) =>
          l.lotNo === resolved.lotNo &&
          Number(l.stageId) === Number(resolvedStage?.id || stage.id || 0)
      );
      if (dup) {
        setStatus("That lot/stage is already on this DC.", true);
        return;
      }
      const qty = available > 0 ? available : 1;
      const grade = Number(resolved.currGradeValue) || 0;
      const line = {
        compId: resolved.compId,
        partNo: resolved.partNo,
        partName: resolved.partName,
        lotNo: resolved.lotNo,
        plantId: plantId || resolved.plantId,
        materialType: resolved.materialType,
        currGradeValue: grade,
        stages: resolved.stages || [],
        stageId: resolvedStage?.id || stage.id || resolved.stageId || "",
        availableQty: available,
        qty,
        kgQty: 0,
        kgQtyValue: 0,
        targetDate: todayIso(),
        remarks: "",
      };
      setStatus(`Confirm details for ${resolved.lotNo}`);
      openNewLineEditor(line);
    } catch (err) {
      setStatus(err.message || "Could not add that lot", true);
    }
  }

  function validateLineBeforeSave(line) {
    if (!line?.stageId) {
      setStatus("Pick an operation.", true);
      return false;
    }
    if (!line.lotNo) {
      setStatus("Lot number is required.", true);
      return false;
    }
    if (!line.qty || line.qty < 1) {
      setStatus("Qty must be at least 1.", true);
      return false;
    }
    const avail = Number(line.availableQty);
    if (Number.isFinite(avail) && avail >= 0 && line.qty > avail) {
      setStatus(`Qty cannot exceed available (${avail}).`, true);
      return false;
    }
    if (lineKgEl && String(lineKgEl.value).trim() === "") {
      setStatus("Kg qty is required.", true);
      return false;
    }
    if (line.kgQty == null || Number.isNaN(Number(line.kgQty)) || Number(line.kgQty) < 0) {
      setStatus("Kg cannot be negative.", true);
      return false;
    }
    if (!isInternal()) {
      if (!line.targetDate) {
        setStatus("Target date is required.", true);
        return false;
      }
      const today = todayIso();
      if (line.targetDate < today) {
        setStatus("Target date cannot be in the past.", true);
        return false;
      }
    }
    const dup = (draft?.lines || []).find(
      (l, idx) =>
        idx !== editIdx &&
        l.lotNo === line.lotNo &&
        Number(l.stageId) === Number(line.stageId) &&
        Number(l.compId || 0) === Number(line.compId || 0)
    );
    if (dup) {
      setStatus("This Lot Number Already entered.", true);
      return false;
    }
    return true;
  }

  async function closeLineEditor(save) {
    if (!draft) {
      closeSheet(lineSheet);
      return;
    }
    if (save) {
      if (pendingNewLine) {
        readLineSheetInto(pendingNewLine);
        if (!validateLineBeforeSave(pendingNewLine)) return;
        draft.lines = draft.lines || [];
        draft.lines.push(pendingNewLine);
        pendingNewLine = null;
        try {
          await persistLines();
          setStatus(`Added ${draft.lines[draft.lines.length - 1].lotNo}`);
          const added = linesEl?.querySelector(".out-line:last-child");
          if (added && typeof added.scrollIntoView === "function") {
            added.scrollIntoView({ block: "nearest", behavior: "smooth" });
          }
        } catch (err) {
          draft.lines.pop();
          setStatus(err.message || "Could not save line", true);
          return;
        }
      } else if (editIdx >= 0 && draft.lines[editIdx]) {
        readLineSheetInto(draft.lines[editIdx]);
        if (!validateLineBeforeSave(draft.lines[editIdx])) return;
        try {
          await persistLines();
        } catch (err) {
          setStatus(err.message || "Could not save line", true);
          return;
        }
      }
    } else {
      pendingNewLine = null;
    }
    closeSheet(lineSheet);
    editIdx = -1;
    renderLines();
  }

  async function refreshLineAvailability() {
    const line = pendingNewLine || (editIdx >= 0 ? draft?.lines?.[editIdx] : null);
    if (!line) return;
    try {
      const plantId =
        (draft?.plantId ? Number(draft.plantId) : null) ||
        (line.plantId ? Number(line.plantId) : null);
      const resolved = await ApiClient.resolveOutwardLot(
        line.lotNo,
        line.stageId,
        plantId,
        kind
      );
      line.availableQty = Number(resolved.availableQty) || 0;
      line.stages = resolved.stages || line.stages;
      if (plantId) line.plantId = plantId;
      if (line.qty > line.availableQty) line.qty = line.availableQty;
      line.kgQtyValue = roundDcValue(
        (Number(line.kgQty) || 0) * (Number(line.currGradeValue) || 0)
      );
      syncLineSheetFields(line);
    } catch (err) {
      setStatus(err.message || "Could not refresh availability", true);
    }
  }

  async function addLot(raw) {
    const text = String(raw || "").trim();
    if (!text) return;

    // Lots and bins are added here and a DC opens here; any other code opens its tracking page.
    const hit = window.ShopFloorScan.route(text, "outward");
    if (hit.action === "go") {
      window.SFUI.go(hit.dest);
      return;
    }
    if (hit.parsed?.kind === "dc") {
      const rn = String(hit.parsed.reportNo || "");
      if (/^INT\//i.test(rn) && !isInternal()) {
        void setKind("internal").then(() => openPosted(rn));
        return;
      }
      if (/^DC\//i.test(rn) && isInternal()) {
        void setKind("supplier").then(() => openPosted(rn));
        return;
      }
      void openPosted(rn);
      return;
    }

    if (!draft) {
      setStatus("Looking up lot…");
      const lotPlant = plantIdFromLotText(text);
      try {
        let checkPlant = lotPlant || null;
        let resolved = await ApiClient.resolveOutwardLot(text, null, checkPlant, kind);
        if (!checkPlant && resolved.plantId) {
          checkPlant = Number(resolved.plantId);
          resolved = await ApiClient.resolveOutwardLot(text, null, checkPlant, kind);
        }
        const { stages, available } = outwardStockAtPlant(resolved);
        if (available <= 0 && !stages.length) {
          throw new Error(`No available stock for ${resolved.lotNo || "that lot"}`);
        }
        pendingScanQuery = text;
        const suggestedPlant = checkPlant || (resolved.plantId ? Number(resolved.plantId) : null);
        setStatus("Set the DC header, then we'll add that lot.");
        openHdrCreate(suggestedPlant);
      } catch (err) {
        pendingScanQuery = null;
        setStatus(err.message || "Could not add that lot", true);
      }
      return;
    }

    setStatus("Resolving lot…");
    try {
      const plantId = draft.plantId ? Number(draft.plantId) : null;
      const line = await buildLineFromScan(text, plantId);
      const dup = (draft.lines || []).find(
        (l) =>
          l.lotNo === line.lotNo &&
          Number(l.stageId) === Number(line.stageId || 0)
      );
      if (dup) {
        setStatus("That lot/stage is already on this DC.", true);
        return;
      }
      const query = document.getElementById("out-query");
      if (query) query.value = "";
      setStatus(`Confirm details for ${line.lotNo}`);
      openNewLineEditor(line);
    } catch (err) {
      setStatus(err.message || "Could not add that lot", true);
    }
  }

  async function confirmDc() {
    if (submitting || !draft) return;
    if (!(draft.lines || []).length) {
      clearLineErrors();
      setStatus("Add at least one line.", true);
      return;
    }
    for (let i = 0; i < draft.lines.length; i += 1) {
      const line = draft.lines[i];
      if (!line.stageId || !line.lotNo || !line.qty || line.qty < 1) {
        markLineErrors([i]);
        setStatus("Each line needs operation, lot, and qty.", true);
        return;
      }
      if (line.kgQty == null || Number(line.kgQty) < 0 || Number.isNaN(Number(line.kgQty))) {
        markLineErrors([i]);
        setStatus(`Kg qty is required for ${line.lotNo}.`, true);
        return;
      }
      if (!isInternal()) {
        if (!line.targetDate) {
          markLineErrors([i]);
          setStatus(`Target date is required for ${line.lotNo}.`, true);
          return;
        }
        if (String(line.targetDate) < todayIso()) {
          markLineErrors([i]);
          setStatus(`Target date cannot be in the past for lot ${line.lotNo}`, true);
          return;
        }
      }
      const avail = Number(line.availableQty);
      const qty = Number(line.qty);
      if (Number.isFinite(avail) && qty > avail) {
        markLineErrors([i]);
        setStatus(`Lot Stock Not Available for ${line.lotNo}.`, true);
        return;
      }
    }
    clearLineErrors();
    const supplier = String(draft.supplierName || "").trim();
    const lineCount = (draft.lines || []).length;
    const sf = window.SFUI;
    const ok = sf?.confirm
      ? await sf.confirm({
          title: isInternal() ? "Post stock transfer?" : "Post delivery challan?",
          message: supplier
            ? `Post ${lineCount} line${lineCount === 1 ? "" : "s"} for ${supplier}. This creates the ${isInternal() ? "transfer" : "DC"}.`
            : `Post ${lineCount} line${lineCount === 1 ? "" : "s"} and create the ${isInternal() ? "transfer" : "DC"}.`,
          okLabel: isInternal() ? "Post transfer" : "Post DC",
          cancelLabel: "Cancel",
        })
      : window.confirm(isInternal() ? "Post this stock transfer?" : "Post this delivery challan?");
    if (!ok) return;
    submitting = true;
    recomputeDetail();
    if (confirmBtn) confirmBtn.disabled = true;
    setStatus(isInternal() ? "Creating transfer…" : "Creating DC…");
    const draftId = draft.id;
    try {
      const result = await ApiClient.createOutwardDcFromDraft(draftId);
      submitting = false;
      draft = null;
      lockIssuePlant = false;
      if (confirmBtn) confirmBtn.disabled = false;
      const reportNo = result.reportNo || result.report_no || "";
      setStatus(reportNo ? `Created ${reportNo}` : "DC created");
      await refreshLists();
      if (reportNo) await openPosted(reportNo);
      else showList();
    } catch (err) {
      const msg = err.message || "Could not create DC";
      setStatus(msg, true);
      submitting = false;
      // Draft may already have been posted by a concurrent submit.
      if (/already posted/i.test(msg)) {
        draft = null;
        showList();
        void refreshLists();
      } else {
        let bad = lineErrorIndexes(msg);
        if (!bad.length && /already entered/i.test(msg)) {
          const dup = [];
          const seen = new Map();
          (draft.lines || []).forEach((ln, idx) => {
            const key = `${ln.stageId}|${ln.compId}|${ln.lotNo}`;
            if (seen.has(key)) {
              dup.push(seen.get(key), idx);
            } else {
              seen.set(key, idx);
            }
          });
          bad = dup;
        }
        if (bad.length) markLineErrors(bad);
        recomputeDetail();
      }
    }
  }

  function bumpQty(delta) {
    if (!lineQtyEl) return;
    const max = Number(lineQtyEl.max) || Infinity;
    let next = (Number(lineQtyEl.value) || 0) + delta;
    if (next < 1) next = 1;
    if (Number.isFinite(max) && next > max) next = max;
    lineQtyEl.value = String(next);
  }

  function backToList() {
    showList();
    void refreshLists();
  }

  function wireLists() {
    document.querySelectorAll(".out-kind-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        void setKind(btn.getAttribute("data-kind") || "supplier");
      });
    });
    document.getElementById("out-tab-drafts")?.addEventListener("click", () => {
      setListTab("drafts");
    });
    document.getElementById("out-tab-posted")?.addEventListener("click", () => {
      setListTab("posted");
    });
    document.getElementById("out-range-day")?.addEventListener("click", () => {
      setPendingRange("day");
      void refreshLists();
    });
    document.getElementById("out-range-month")?.addEventListener("click", () => {
      setPendingRange("month");
      void refreshLists();
    });
    filterDateEl?.addEventListener("change", () => {
      dateFilter = filterDateEl.value;
      void refreshLists();
    });
    document.getElementById("out-stage-filter")?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-stage-filter]");
      if (!btn) return;
      const next = btn.getAttribute("data-stage-filter") || "all";
      if (next === postedStageFilter) return;
      postedStageFilter = /** @type {"all"|"eway"|"security"|"dispatched"} */ (next);
      updateStageFilterUi();
      renderLists();
    });
    window.addEventListener("resize", () => {
      if (listTab === "posted") syncStageFilterPill(false);
    });
    document.getElementById("out-new")?.addEventListener("click", () => openNewDc());
    document.getElementById("out-back")?.addEventListener("click", () => {
      if (window.SFNav) window.SFNav.item.close();
      else backToList();
    });

    draftsEl?.addEventListener("click", (ev) => {
      const trash = ev.target.closest("[data-delete-draft]");
      if (trash) {
        ev.preventDefault();
        ev.stopPropagation();
        const id = Number(trash.getAttribute("data-delete-draft"));
        if (!id) return;
        void deleteDraft(id);
        return;
      }
      const btn = ev.target.closest("[data-draft]");
      if (!btn) return;
      void openDraft(Number(btn.getAttribute("data-draft")));
    });
    postedEl?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-report]");
      if (!btn) return;
      void openPosted(btn.getAttribute("data-report"));
    });
  }

  function wireDetail() {
    hdrStrip?.addEventListener("click", () => openHdrEdit());
    addLineBtn?.addEventListener("click", () => openAddSheet("scan"));
    linesEl?.addEventListener("click", (ev) => {
      const trash = ev.target.closest("[data-remove]");
      if (trash) {
        ev.preventDefault();
        ev.stopPropagation();
        const idx = Number(trash.getAttribute("data-remove"));
        if (!draft) return;
        clearLineErrors();
        draft.lines.splice(idx, 1);
        void persistLines()
          .then(() => setStatus("Line removed"))
          .catch((err) => setStatus(err.message || "Could not remove", true));
        return;
      }
      const card = ev.target.closest("[data-idx]");
      if (!card) return;
      openLineEditor(Number(card.getAttribute("data-idx")));
    });
    confirmBtn?.addEventListener("click", () => void confirmDc());
    postedDetailEl?.addEventListener("click", (e) => {
      const printBtn = e.target.closest("[data-out-posted-print]");
      if (printBtn) {
        e.preventDefault();
        window.SFUI?.printUrl(printBtn.getAttribute("data-out-posted-print"));
        return;
      }
      const link = e.target.closest("[data-out-posted-go]");
      if (link && window.SFUI) {
        e.preventDefault();
        window.SFUI.go(link.getAttribute("href"));
      }
    });
  }

  function wireSheets() {
    const sheetGone = (el) => !el || el.hidden || el.classList.contains("is-closing") || !el.classList.contains("is-open");
    sheetBack.set(hdrSheet, () => {
      pendingScanQuery = null;
      closeSheet(hdrSheet);
    });
    sheetBack.set(addSheet, () => closeAddSheet());
    // Same as the X: save the line; a line that fails its checks keeps the sheet open.
    sheetBack.set(lineSheet, async () => {
      await closeLineEditor(true);
      return sheetGone(lineSheet);
    });

    document.getElementById("out-hdr-backdrop")?.addEventListener("click", () => {
      pendingScanQuery = null;
      closeSheet(hdrSheet);
    });
    document.getElementById("out-hdr-close")?.addEventListener("click", () => {
      pendingScanQuery = null;
      closeSheet(hdrSheet);
    });
    hdrDone?.addEventListener("click", () => void saveHeader());
    plantEl?.addEventListener("change", () => {
      showHeaderError("");
      syncInternalUnits("plant");
    });
    deliverEl?.addEventListener("change", () => {
      showHeaderError("");
      syncInternalUnits("deliver");
    });

    document.getElementById("out-add-backdrop")?.addEventListener("click", () => closeAddSheet());
    document.getElementById("out-add-close")?.addEventListener("click", () => closeAddSheet());
    document.getElementById("out-add-mode-scan")?.addEventListener("click", () => setAddMode("scan"));
    document.getElementById("out-add-mode-browse")?.addEventListener("click", () => {
      setAddMode("browse");
      if (!browseStages.length) void loadBrowseStages();
    });
    document.getElementById("out-add-scan-cta")?.addEventListener("click", () => {
      closeAddSheet();
      startScanFn?.();
    });
    document.getElementById("out-add-query-go")?.addEventListener("click", () => {
      const text = addQueryEl?.value || "";
      closeAddSheet();
      void addLot(text);
    });
    addQueryEl?.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      const text = addQueryEl.value || "";
      closeAddSheet();
      void addLot(text);
    });

    if (window.PhoneUI?.bindSelectMenu) {
      PhoneUI.bindSelectMenu(browseStageSel, "Stage", {
        filterable: true,
        filterPlaceholder: "Type to filter stage…",
      });
      PhoneUI.bindSelectMenu(browsePartSel, "Part", {
        filterable: true,
        filterPlaceholder: "Type to filter part…",
      });
      PhoneUI.bindSelectMenu(browseLotSel, "Lot", {
        filterable: true,
        filterPlaceholder: "Type to filter lot…",
      });
    }
    browseStageSel?.addEventListener("change", () => {
      void loadBrowseParts();
    });
    browsePartSel?.addEventListener("change", () => {
      void loadBrowseLots();
    });
    browseLotSel?.addEventListener("change", () => {
      syncBrowseControls();
    });
    browseAddBtn?.addEventListener("click", () => {
      const lot = selectedBrowseLot();
      if (!lot) return;
      void pickBrowseLot(lot.lotNo);
    });

    document.getElementById("out-line-backdrop")?.addEventListener("click", () => void closeLineEditor(true));
    document.getElementById("out-line-close")?.addEventListener("click", () => void closeLineEditor(true));
    document.getElementById("out-line-done")?.addEventListener("click", () => void closeLineEditor(true));
    document.getElementById("out-line-remove")?.addEventListener("click", () => {
      void (async () => {
        if (pendingNewLine) {
          pendingNewLine = null;
          closeSheet(lineSheet);
          setStatus("Line discarded");
          return;
        }
        if (!draft || editIdx < 0) return;
        draft.lines.splice(editIdx, 1);
        editIdx = -1;
        closeSheet(lineSheet);
        try {
          await persistLines();
          setStatus("Line removed");
        } catch (err) {
          setStatus(err.message || "Could not remove", true);
        }
      })();
    });
    document.getElementById("out-qty-dec")?.addEventListener("click", () => bumpQty(-1));
    document.getElementById("out-qty-inc")?.addEventListener("click", () => bumpQty(1));
    lineStageEl?.addEventListener("change", () => {
      const line = pendingNewLine || (editIdx >= 0 ? draft?.lines?.[editIdx] : null);
      if (!line) return;
      readLineSheetInto(line);
      void refreshLineAvailability();
    });
    lineKgEl?.addEventListener("change", () => {
      const line = pendingNewLine || (editIdx >= 0 ? draft?.lines?.[editIdx] : null);
      if (!line || !lineValueEl) return;
      const kg = Number(lineKgEl.value) || 0;
      lineValueEl.value = String(
        roundDcValue(kg * (Number(line.currGradeValue) || 0))
      );
    });
  }

  function wireScan() {
    const queryEl = document.getElementById("out-query");
    const camBtn = document.getElementById("out-cam");
    if (!scanForm || !queryEl) return;

    // Typing narrows the lists; Enter looks the text up as a code.
    queryEl.addEventListener("input", () => {
      setStatus("");
      renderLists();
    });
    scanForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const text = queryEl.value.trim();
      if (!text) return;
      const query = text.toLowerCase();
      const isCode = !!window.ShopFloorScan.parse(text);
      if (!isCode) {
        const hits =
          listTab === "posted"
            ? filteredPosted().filter((p) => rowMatches(p, query))
            : drafts.filter((d) => rowMatches(d, query));
        if (hits.length === 1) {
          if (listTab === "posted") void openPosted(hits[0].reportNo);
          else void openDraft(Number(hits[0].id));
          return;
        }
        if (hits.length > 1) {
          setStatus("Pick one from the list.");
          return;
        }
        const draftHits = drafts.filter((d) => rowMatches(d, query));
        const postedHits = filteredPosted().filter((p) => rowMatches(p, query));
        if (!draftHits.length && !postedHits.length) {
          queryEl.value = "";
          renderLists();
          window.ShopFloorScan.globalSearch(text);
          return;
        }
        setStatus("Nothing on this tab. Check the other list.");
        return;
      }
      void addLot(text);
    });

    async function startScan() {
      try {
        const text = await window.ShopFloorScan.capture({ hint: "Hold a lot, bin or DC QR inside the frame" });
        if (text) void addLot(text);
      } catch (err) {
        setStatus(err.message || "Could not scan.", true);
      }
    }

    camBtn?.addEventListener("click", () => void startScan());
    startScanFn = () => {
      void startScan();
    };
  }

  const VIEW_KEY = "outward";

  function readView() {
    return {
      tab: listTab,
      range: pendingRange,
      date: filterDateEl?.value || "",
      stage: postedStageFilter,
      query: document.getElementById("out-query")?.value || "",
      scroll: draft || openReportNo ? listScroll : window.SFNav?.view.readScroll(listScrollEls()) || null,
    };
  }

  async function init() {
    if (window.ShopFloorScan && typeof window.ShopFloorScan.wireMachineDprTab === "function") {
      void window.ShopFloorScan.wireMachineDprTab();
    }
    renderEmpty();
    wireLists();
    wireDetail();
    wireSheets();
    wireScan();

    // Back and Forward walk between the list and the open draft / DC.
    const openItem = (p) => {
      if (p.dc) void openPosted(p.dc);
      else if (p.draft) void openDraftFromUrl(Number(p.draft));
    };
    const start = window.SFNav
      ? window.SFNav.item.init({ keys: ["dc", "draft"], open: openItem, close: backToList })
      : null;
    const openDc = start?.dc || null;
    const openDraftId = !openDc && start?.draft ? Number(start.draft) : null;

    // Tab, range, date, stage filter, search text and scroll survive leaving and coming back.
    const saved = window.SFNav?.view.load(VIEW_KEY) || null;
    setPendingRange(saved?.range || "month");
    if (saved?.stage) postedStageFilter = saved.stage;
    const queryEl = document.getElementById("out-query");
    if (queryEl && saved?.query) queryEl.value = saved.query;
    listScroll = saved?.scroll || null;
    window.SFNav?.view.autosave(VIEW_KEY, readView);

    // Opening straight onto a DC or draft: never flash the list first.
    if (openDc || openDraftId) {
      setListTab(openDc ? "posted" : "drafts");
      if (openDc) {
        showPostedPane();
        if (postedDetailEl) postedDetailEl.innerHTML = window.SFUI.stateHtml("loading", "", "Loading DC…");
      } else if (detailPlaceholderEl) {
        detailPlaceholderEl.hidden = isPhone();
      }
    } else {
      showList();
      setListTab(saved?.tab || "drafts");
    }

    try {
      let savedKind = "supplier";
      try {
        savedKind = localStorage.getItem(KIND_KEY) || "supplier";
      } catch (_) {
        savedKind = "supplier";
      }
      if (openDc && /^INT\//i.test(openDc)) savedKind = "internal";
      if (openDc && /^DC\//i.test(openDc)) savedKind = "supplier";
      kind = savedKind === "internal" ? "internal" : "supplier";
      applyKindUi();
      options = await ApiClient.getOutwardOptions(kind);
      fillSelect(plantEl, options.plants, "-- select --");
      fillSelect(supplierEl, options.suppliers, "-- select --");
      fillSelect(deliverEl, options.plants, "-- select --");
      if (filterDateEl) {
        filterDateEl.value = saved?.date || todayIso();
        dateFilter = filterDateEl.value;
      }
      if (dateEl) dateEl.value = todayIso();
      if (lineTargetEl) lineTargetEl.min = todayIso();
      await refreshLists();
      if (openDc) await openPosted(openDc);
      else if (openDraftId) await openDraftFromUrl(openDraftId);
      else restoreListScroll();
    } catch (err) {
      setStatus(err.message || "Could not load options", true);
    }
  }

  // Returning with Back to a page the browser kept in memory: the lists may be out of date,
  // and a draft that was just posted (the page left for its DC print) is gone.
  window.addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    const postedId = submitting ? draft?.id : null;
    void refreshLists().then(() => {
      if (!postedId) return;
      draft = null;
      submitting = false;
      return openDraftFromUrl(postedId);
    });
  });

  void init();
})();
