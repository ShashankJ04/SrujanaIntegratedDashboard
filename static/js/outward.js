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
  let submitting = false;
  let editIdx = -1;
  let hdrMode = "create"; // create | edit
  let pendingNewLine = null;
  /** @type {Set<number>} */
  let lineErrorIdxs = new Set();
  /** @type {string|null} lot/bin query to add after creating a draft from list scan */
  let pendingScanQuery = null;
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

  const POSTED_STAGES = [
    { key: "eway", label: "Pending E-WayBill", short: "E-Way", icon: "receipt_long" },
    { key: "security", label: "Security Dispatch", short: "Gate", icon: "shield_person" },
    { key: "dispatched", label: "Dispatched", short: "Out", icon: "local_shipping" },
  ];

  /** ERP CM_EWAYBILLSTATUS → card highlight (AP e-way, SP security, SS dispatched). */
  function postedDispatchStage(p) {
    const key = String(p?.dispatchStage || "").toLowerCase();
    const hit = POSTED_STAGES.find((s) => s.key === key) || POSTED_STAGES[0];
    return {
      key: hit.key,
      label: p?.dispatchStageLabel || hit.label,
      icon: hit.icon,
      index: POSTED_STAGES.findIndex((s) => s.key === hit.key),
    };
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
    const show = listTab === "posted";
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
    const short = POSTED_STAGES.find((s) => s.key === stage.key)?.short || stage.label;
    return `<span class="out-pick__chip out-pick__chip--stage out-pick__chip--stage-${esc(stage.key)}" title="${esc(stage.label)}" aria-label="Stage: ${esc(stage.label)}">
      <span class="material-symbols-outlined" aria-hidden="true">${esc(stage.icon)}</span>
      ${esc(short)}
    </span>`;
  }

  function openSheet(el) {
    if (!el) return;
    el.classList.add("m-sheet");
    el.querySelector(".out-sheet__panel")?.classList.add("m-sheet__panel");
    if (window.PhoneUI?.openSheetEl) window.PhoneUI.openSheetEl(el);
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

  function replaceOutwardQuery(mutate) {
    try {
      const params = new URLSearchParams(window.location.search || "");
      mutate(params);
      const qs = params.toString();
      const next = window.location.pathname + (qs ? `?${qs}` : "") + (window.location.hash || "");
      window.history.replaceState({}, "", next);
    } catch (err) {
      /* ignore */
    }
  }

  function setPostedDcQuery(reportNo) {
    const rn = String(reportNo || "").trim();
    replaceOutwardQuery((params) => {
      if (rn) params.set("dc", rn);
      else params.delete("dc");
    });
  }

  function clearPostedDcQuery() {
    replaceOutwardQuery((params) => {
      params.delete("dc");
    });
  }

  function readDcQuery() {
    try {
      return String(new URLSearchParams(window.location.search || "").get("dc") || "").trim() || null;
    } catch (err) {
      return null;
    }
  }

  function showList() {
    draft = null;
    openReportNo = null;
    editIdx = -1;
    pendingNewLine = null;
    lineErrorIdxs = new Set();
    clearPostedDcQuery();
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
  }

  function showDetail() {
    openReportNo = null;
    clearPostedDcQuery();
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

  function renderPostedDc(report) {
    if (!postedDetailEl) return;
    const stage = postedDispatchStage(report);
    const activeI = Math.max(0, stage.index);
    const stageIcon =
      stage.key === "security" ? "shield_person" : stage.key === "dispatched" ? "local_shipping" : "receipt_long";
    const pipe = POSTED_STAGES.map((s, i) => {
      const nodeClass = i < activeI ? "is-done" : i === activeI ? "is-active" : "";
      const lineClass = i < activeI ? "is-done" : i === activeI ? "is-active" : "";
      const stepIcon = i < activeI ? "check" : s.icon;
      const node = `<span class="out-dc-stage__node ${nodeClass}">
          <span class="out-dc-stage__step" title="${esc(s.short)}">
            <span class="material-symbols-outlined">${stepIcon}</span>
          </span>
          <span class="out-dc-stage__caption">${esc(s.short)}</span>
        </span>`;
      const line =
        i < POSTED_STAGES.length - 1
          ? `<span class="out-dc-stage__line ${lineClass}"></span>`
          : "";
      return node + line;
    }).join("");

    const lines = (report.lines || [])
      .map(
        (line) => `<li>
          <div class="out-dc-line__top">
            <strong class="out-dc-line__part">${esc(line.partNo)}</strong>
            <span class="out-dc-line__qty">${esc(line.qty)} nos · ${esc(line.kgQty)} kg</span>
          </div>
          ${line.partName ? `<span class="out-dc-line__name">${esc(line.partName)}</span>` : ""}
          <div class="out-dc-line__meta">
            ${
              line.lotNo
                ? `<span class="out-dc-pill out-dc-pill--lot">
              <span class="material-symbols-outlined" aria-hidden="true">tag</span>
              ${esc(line.lotNo)}
            </span>`
                : ""
            }
            ${line.process ? `<span class="out-dc-line__process">${esc(line.process)}</span>` : ""}
          </div>
        </li>`
      )
      .join("");

    const dcPath = report.path || `/dc/${report.reportNo}`;
    const printPath = report.printPath || `${dcPath}/print`;
    const metaBits = [
      report.date ? esc(report.date) : "",
      `${esc(report.fromPlantName || "—")} → ${esc(report.returnPlantName || "—")}`,
      report.totalWt != null && report.totalWt !== "" ? `${esc(report.totalWt)} kg` : "",
      report.totalValue != null && report.totalValue !== "" ? esc(report.totalValue) : "",
    ].filter(Boolean);
    const ewayMeta =
      report.eWayBillNo && report.eWayBillNo !== "NA"
        ? `E-Way ${esc(report.eWayBillNo)}${
            report.eWayDate && report.eWayDate !== "NA" ? ` · ${esc(report.eWayDate)}` : ""
          }`
        : "";
    const metaLine = [...metaBits, ewayMeta].filter(Boolean).join(" · ");

    postedDetailEl.innerHTML = `
      <header class="out-dc-head out-dc-head--compact">
        <div class="out-dc-head-main">
          <div class="out-dc-id-row">
            <div class="out-dc-head-copy">
              <h2 class="out-dc-id">${esc(report.reportNo)}</h2>
              ${report.supplierName ? `<p class="out-dc-sub">${esc(report.supplierName)}</p>` : ""}
            </div>
            <span class="out-dc-stage-badge out-dc-stage-badge--${esc(stage.key)}">
              <span class="material-symbols-outlined" aria-hidden="true">${stageIcon}</span>
              <span>${esc(stage.label)}</span>
            </span>
          </div>
          <div class="out-dc-stage out-dc-stage--rail out-dc-stage--${esc(stage.key)}" aria-label="Dispatch stage: ${esc(stage.label)}">
            <span class="out-dc-stage__glow" aria-hidden="true"></span>
            <span class="out-dc-stage__pipe" aria-hidden="true">${pipe}</span>
          </div>
          ${metaLine ? `<p class="out-dc-meta-line">${metaLine}</p>` : ""}
          <div class="out-icon-row out-icon-row--triple" role="group" aria-label="DC actions">
            <a class="out-icon-act" href="${esc(dcPath)}" title="Open full DC status">
              <span class="material-symbols-outlined" aria-hidden="true">hub</span>
              <span>Full DC</span>
            </a>
            <a class="out-icon-act" href="${esc(printPath)}" title="View DC report">
              <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
              <span>View</span>
            </a>
            <a class="out-icon-act" href="${esc(printPath)}?print=1" title="Print DC">
              <span class="material-symbols-outlined" aria-hidden="true">print</span>
              <span>Print</span>
            </a>
          </div>
        </div>
      </header>
      <section class="out-dc-body">
        <h3 class="out-h">
          <span class="material-symbols-outlined" aria-hidden="true">list_alt</span>
          Lines · ${(report.lines || []).length}
        </h3>
        <ul class="out-dc-lines">${lines || "<li class=\"out-dc-lines__empty\">No lines</li>"}</ul>
      </section>`;
  }

  async function openPosted(reportNo) {
    const rn = String(reportNo || "").trim();
    if (!rn) return;
    try {
      setStatus("Loading DC…");
      const report = await ApiClient.getOutwardDc(rn);
      openReportNo = report.reportNo || rn;
      setPostedDcQuery(openReportNo);
      showPostedPane();
      renderPostedDc(report);
      markPostedSelected(openReportNo);
      setStatus("");
    } catch (err) {
      setStatus(err.message || "Could not open DC", true);
    }
  }

  function updateHeaderStrip() {
    if (!draft || !hdrSummary) return;
    const pretty = draft.dateDisplay || draft.date || "";
    hdrSummary.innerHTML = `
      <span class="out-strip__meta out-strip__meta--mono">
        <span class="material-symbols-outlined" aria-hidden="true">calendar_today</span>
        ${esc(pretty)}
      </span>
      <span class="out-strip__meta out-strip__meta--strong">
        <span class="material-symbols-outlined" aria-hidden="true">storefront</span>
        ${esc(draft.supplierName || "")}
      </span>
      <span class="out-strip__meta">
        <span class="material-symbols-outlined" aria-hidden="true">factory</span>
        ${esc(draft.plantName || "")}
        <span class="material-symbols-outlined out-pick__arrow" aria-hidden="true">arrow_forward</span>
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
            <span class="material-symbols-outlined">qr_code_scanner</span>
          </span>
          <strong>Scan QR</strong>
          <span>Lot or bin tag</span>
        </button>
        <button type="button" class="out-empty__path" id="out-empty-browse">
          <span class="out-empty__path-ico" aria-hidden="true">
            <span class="material-symbols-outlined">account_tree</span>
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
      ? `<span>${esc(label)}</span><span class="material-symbols-outlined" aria-hidden="true">arrow_forward</span>`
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
            <span class="out-line__chip">${esc(stageName(line))}</span>
          </div>
          <div class="out-line__metrics">
            <button type="button" class="out-line__trash" data-remove="${idx}" aria-label="Remove line">
              <span class="material-symbols-outlined" aria-hidden="true">delete</span>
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
  }

  function listEmpty(message, iconHref) {
    return `<div class="out-list-empty m-empty">
      <svg class="m-ico m-ico--40" viewBox="0 0 24 24" aria-hidden="true"><use href="${iconHref}"></use></svg>
      <p>${esc(message)}</p>
    </div>`;
  }

  function renderLists() {
    if (draftCountEl) draftCountEl.textContent = String(drafts.length);
    if (postedCountEl) postedCountEl.textContent = String(posted.length);

    if (draftsEl) {
      if (!drafts.length) {
        draftsEl.innerHTML = listEmpty(`No drafts for this ${pendingRange}.`, "#i-inbox");
      } else {
        draftsEl.innerHTML = drafts
          .map(
            (d) => `<div class="out-pick out-pick--draft">
              <button type="button" class="out-pick__main" data-draft="${esc(d.id)}" aria-label="Open draft for ${esc(d.supplierName)}">
                <span class="out-pick__body">
                  <span class="out-pick__top">
                    <strong class="out-pick__title">
                      <span class="material-symbols-outlined out-pick__ico" aria-hidden="true">edit_note</span>
                      <span class="out-pick__id">${esc(d.supplierName)}</span>
                    </strong>
                    <span class="out-pick__date">${esc(d.dateDisplay || d.date)}</span>
                  </span>
                  <span class="out-pick__route-row">
                    <span class="material-symbols-outlined" aria-hidden="true">factory</span>
                    <span class="out-pick__route-text">${esc(d.plantName)}</span>
                    <span class="material-symbols-outlined out-pick__arrow" aria-hidden="true">arrow_forward</span>
                    <span class="out-pick__route-text">${esc(d.deliverPlantName)}</span>
                  </span>
                  <span class="out-pick__meta">
                    <span class="out-pick__chip out-pick__chip--lines">
                      <span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>
                      ${esc(d.lineCount)} line${d.lineCount === 1 ? "" : "s"}
                    </span>
                    <span class="out-pick__chip out-pick__chip--wt">
                      <span class="material-symbols-outlined" aria-hidden="true">scale</span>
                      ${esc(d.totalWt)} kg · ${esc(d.totalValue)}
                    </span>
                  </span>
                </span>
                <span class="out-pick__chev" aria-hidden="true">
                  <span class="material-symbols-outlined">chevron_right</span>
                </span>
              </button>
              <button type="button" class="out-pick__trash" data-delete-draft="${esc(d.id)}" aria-label="Delete draft for ${esc(d.supplierName)}">
                <span class="material-symbols-outlined" aria-hidden="true">delete</span>
              </button>
            </div>`
          )
          .join("");
        if (window.PhoneUI?.stagger) window.PhoneUI.stagger(draftsEl, ".out-pick");
      }
    }

    updateStageFilterUi();

    if (postedEl) {
      const rows = filteredPosted();
      if (!posted.length) {
        postedEl.innerHTML = listEmpty(`No posted DCs for this ${pendingRange}.`, "#i-check-circle");
      } else if (!rows.length) {
        const stageLabel =
          POSTED_STAGES.find((s) => s.key === postedStageFilter)?.label || "this stage";
        postedEl.innerHTML = listEmpty(`No DCs in ${stageLabel} for this ${pendingRange}.`, "#i-check-circle");
      } else {
        postedEl.innerHTML = rows
          .map((p) => {
            const stage = postedDispatchStage(p);
            return `<button type="button" class="out-pick out-pick--posted out-pick--stage-${esc(stage.key)}" data-report="${esc(p.reportNo)}" data-stage="${esc(stage.key)}">
              <span class="out-pick__body">
                <span class="out-pick__top">
                  <strong class="out-pick__title">
                    <span class="material-symbols-outlined out-pick__ico" aria-hidden="true">check_circle</span>
                    <span class="out-pick__id">${esc(p.supplierName || p.reportNo)}</span>
                  </strong>
                  <span class="out-pick__top-end">
                    ${postedStageMarkup(stage)}
                    <span class="out-pick__date">${esc(p.dateDisplay || p.date)}</span>
                  </span>
                </span>
                <span class="out-pick__route-row">
                  <span class="material-symbols-outlined" aria-hidden="true">factory</span>
                  <span class="out-pick__route-text">${esc(p.plantName)}</span>
                  <span class="material-symbols-outlined out-pick__arrow" aria-hidden="true">arrow_forward</span>
                  <span class="out-pick__route-text">${esc(p.deliverPlantName)}</span>
                </span>
                <span class="out-pick__meta">
                  <span class="out-pick__chip out-pick__chip--dc out-mono" title="DC number">
                    <span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>
                    ${esc(p.reportNo || "—")}
                  </span>
                  <span class="out-pick__chip out-pick__chip--wt-ok">
                    <span class="material-symbols-outlined" aria-hidden="true">scale</span>
                    ${esc(p.totalWt)} kg · ${esc(p.totalValue)}
                  </span>
                </span>
              </span>
              <span class="out-pick__chev" aria-hidden="true">
                <span class="material-symbols-outlined">chevron_right</span>
              </span>
            </button>`;
          })
          .join("");
        // Own enter animation — skip PhoneUI.stagger (m-enter fights out-pick--enter).
        postedEl.querySelectorAll(".out-pick").forEach((el, i) => {
          el.style.setProperty("--out-stagger", `${Math.min(i, 8) * 45}ms`);
          el.classList.remove("m-enter");
          el.classList.add("out-pick--enter");
        });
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
        ApiClient.getOutwardDrafts(dateFilter, range),
        ApiClient.getOutwardPosted(dateFilter, range),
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
      setStatus(err.message || "Could not open draft", true);
    }
  }

  async function deleteDraft(id) {
    const hit = drafts.find((d) => Number(d.id) === Number(id));
    const label = hit?.supplierName || "this draft";
    if (!window.confirm(`Delete draft for ${label}?`)) return;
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

  function openHdrCreate(suggestedPlantId) {
    hdrMode = "create";
    if (hdrTitle) hdrTitle.textContent = "New delivery challan";
    setHdrCta("Continue", true);
    if (dateEl) dateEl.value = todayIso();
    applySuggestedPlant(suggestedPlantId);
    openSheet(hdrSheet);
  }

  function openHdrEdit() {
    if (!draft) return;
    hdrMode = "edit";
    if (hdrTitle) hdrTitle.textContent = "Delivery challan";
    setHdrCta("Save", false);
    if (dateEl) dateEl.value = draft.date || todayIso();
    if (plantEl) plantEl.value = String(draft.plantId || "");
    if (supplierEl) supplierEl.value = String(draft.supplierId || "");
    if (deliverEl) deliverEl.value = String(draft.deliverPlantId || "");
    openSheet(hdrSheet);
  }

  async function saveHeader() {
    const payload = {
      date: dateEl?.value,
      plantId: Number(plantEl?.value),
      supplierId: Number(supplierEl?.value),
      deliverPlantId: Number(deliverEl?.value),
    };
    if (!payload.date || !payload.plantId || !payload.supplierId || !payload.deliverPlantId) {
      setStatus("Date, plants, and supplier are required.", true);
      return;
    }
    if (payload.date > todayIso()) {
      setStatus("DC date cannot be in the future.", true);
      return;
    }
    try {
      if (hdrMode === "create") {
        draft = await ApiClient.createOutwardDraft(payload);
        closeSheet(hdrSheet);
        await refreshLists();
        showDetail();
        renderEmpty();
        renderLines();
        const queued = pendingScanQuery;
        pendingScanQuery = null;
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
      setStatus(err.message || "Could not save header", true);
    }
  }

  async function persistLines() {
    if (!draft) return;
    draft = await ApiClient.patchOutwardDraft(draft.id, { lines: draft.lines || [] });
    renderLines();
    await refreshLists();
  }

  function syncLineSheetFields(line) {
    if (!line) return;
    if (linePartEl) linePartEl.textContent = line.partNo || "Part";
    if (lineLotEl) {
      const lot = line.lotNo || "";
      lineLotEl.innerHTML = lot
        ? `<span class="material-symbols-outlined" aria-hidden="true">tag</span><span>${esc(lot)}</span>`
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
      const res = await ApiClient.getOutwardStockStages(draft.plantId);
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
      const res = await ApiClient.getOutwardStockParts(draft.plantId, stage.id, "");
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
        part.compId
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
      openHdrCreate();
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
      const resolved = await ApiClient.resolveOutwardLot(lotNo, stage.id, plantId);
      const resolvedStage =
        resolved.stages?.find((s) => Number(s.id) === Number(stage.id)) ||
        resolved.stages?.find((s) => s.id === resolved.stageId) ||
        resolved.stages?.[0] ||
        stage;
      const available = resolvedStage
        ? Number(resolvedStage.availableQty) || Number(resolved.availableQty) || 0
        : Number(resolved.availableQty) || 0;
      if (available <= 0 && !(resolved.stages || []).length) {
        setStatus("No outward-available qty for that lot at the selected plant.", true);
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
    if (!line.targetDate) {
      setStatus("Target date is required.", true);
      return false;
    }
    const today = todayIso();
    if (line.targetDate < today) {
      setStatus("Target date cannot be in the past.", true);
      return false;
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
        plantId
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

    const parsed = window.ShopFloorScan?.parse(text);
    if (parsed?.kind === "dc") {
      void openPosted(parsed.reportNo);
      return;
    }
    if (parsed?.kind === "machine") {
      window.location.assign(`/machine/${encodeURIComponent(parsed.token)}`);
      return;
    }

    if (!draft) {
      pendingScanQuery = text;
      setStatus("Looking up lot plant…");
      let suggestedPlant = null;
      try {
        const resolved = await ApiClient.resolveOutwardLot(text, null, null);
        suggestedPlant = resolved.plantId ? Number(resolved.plantId) : null;
      } catch (_) {
        suggestedPlant = plantIdFromLotText(text);
      }
      setStatus("Set the DC header, then we'll add that lot.");
      openHdrCreate(suggestedPlant);
      return;
    }

    setStatus("Resolving lot…");
    try {
      const plantId = draft.plantId ? Number(draft.plantId) : null;
      const resolved = await ApiClient.resolveOutwardLot(text, null, plantId);
      const stage =
        resolved.stages && resolved.stages.length === 1
          ? resolved.stages[0]
          : resolved.stages?.find((s) => s.id === resolved.stageId) ||
            resolved.stages?.[0] ||
            null;
      const available = stage
        ? Number(stage.availableQty) || 0
        : Number(resolved.availableQty) || 0;
      if (available <= 0 && !(resolved.stages || []).length) {
        setStatus("No outward-available qty for that lot at the selected plant.", true);
        return;
      }
      const dup = (draft.lines || []).find(
        (l) =>
          l.lotNo === resolved.lotNo &&
          Number(l.stageId) === Number(stage?.id || resolved.stageId || 0)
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
        stageId: stage?.id || resolved.stageId || "",
        availableQty: available,
        qty,
        kgQty: 0,
        kgQtyValue: 0,
        targetDate: todayIso(),
        remarks: "",
      };
      const query = document.getElementById("out-query");
      if (query) query.value = "";
      setStatus(`Confirm details for ${resolved.lotNo}`);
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
      const avail = Number(line.availableQty);
      const qty = Number(line.qty);
      if (Number.isFinite(avail) && qty > avail) {
        markLineErrors([i]);
        setStatus(`Lot Stock Not Available for ${line.lotNo}.`, true);
        return;
      }
    }
    clearLineErrors();
    if (!window.confirm("Are you sure to Submit?")) return;
    submitting = true;
    recomputeDetail();
    if (confirmBtn) confirmBtn.disabled = true;
    setStatus("Creating DC…");
    const draftId = draft.id;
    try {
      const result = await ApiClient.createOutwardDcFromDraft(draftId);
      setStatus(`Created ${result.reportNo}`);
      window.location.assign(result.printPath || result.path);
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

  function wireLists() {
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
    document.getElementById("out-new")?.addEventListener("click", () => openHdrCreate());
    document.getElementById("out-back")?.addEventListener("click", () => {
      showList();
      void refreshLists();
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
  }

  function wireSheets() {
    document.getElementById("out-hdr-backdrop")?.addEventListener("click", () => {
      pendingScanQuery = null;
      closeSheet(hdrSheet);
    });
    document.getElementById("out-hdr-close")?.addEventListener("click", () => {
      pendingScanQuery = null;
      closeSheet(hdrSheet);
    });
    hdrDone?.addEventListener("click", () => void saveHeader());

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
    const camClose = document.getElementById("out-cam-close");
    const photoEl = document.getElementById("out-photo");
    const camPanel = document.getElementById("out-cam-panel");
    const readerEl = document.getElementById("out-reader");
    if (!scanForm || !queryEl) return;

    let scanner = null;
    let scanSession = 0;

    scanForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void addLot(queryEl.value);
    });

    async function stopScan() {
      scanSession += 1;
      if (camPanel) camPanel.hidden = true;
      if (!scanner) return;
      try {
        if (scanner.isScanning) await scanner.stop();
      } catch (err) {
        console.warn(err);
      }
      try {
        scanner.clear();
      } catch (err) {
        console.warn(err);
      }
    }

    async function startScan() {
      if (window.ShopFloorScan?.hasNativeScanner()) {
        try {
          const text = await window.ShopFloorScan.scanNative();
          if (text) void addLot(text);
        } catch (err) {
          setStatus(err.message || "Scan cancelled", true);
        }
        return;
      }
      if (!(window.isSecureContext && navigator.mediaDevices?.getUserMedia)) {
        photoEl?.click();
        return;
      }
      if (!camPanel || !readerEl || !window.Html5Qrcode) {
        photoEl?.click();
        return;
      }
      camPanel.hidden = false;
      const session = ++scanSession;
      if (!scanner) {
        scanner = new window.Html5Qrcode("out-reader", {
          formatsToSupport: [window.Html5QrcodeSupportedFormats.QR_CODE],
          useBarCodeDetectorIfSupported: true,
          verbose: false,
        });
      }
      try {
        await scanner.start(
          { facingMode: "environment" },
          { fps: 8, qrbox: { width: 240, height: 240 } },
          (decoded) => {
            if (session !== scanSession) return;
            void stopScan();
            void addLot(decoded);
          },
          () => {}
        );
      } catch (err) {
        console.warn(err);
        await stopScan();
        photoEl?.click();
      }
    }

    camBtn?.addEventListener("click", () => void startScan());
    camClose?.addEventListener("click", () => void stopScan());
    photoEl?.addEventListener("change", async () => {
      const file = photoEl.files && photoEl.files[0];
      photoEl.value = "";
      if (!file) return;
      try {
        const text = window.ShopFloorScan
          ? await window.ShopFloorScan.readPhoto(file)
          : await ApiClient.readBinQr(file);
        if (text) void addLot(text);
        else setStatus("No QR found in that photo.", true);
      } catch (err) {
        setStatus(err.message || "Could not read photo", true);
      }
    });

    startScanFn = () => {
      void startScan();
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
    const openDc = readDcQuery();
    setPendingRange("month");
    // Returning from Full DC with ?dc= — never flash the list first.
    if (openDc) {
      setListTab("posted");
      setPostedDcQuery(openDc);
      showPostedPane();
      if (postedDetailEl) {
        postedDetailEl.innerHTML = `<p class="out-dc-loading">Loading DC…</p>`;
      }
    } else {
      showList();
      setListTab("drafts");
    }

    try {
      options = await ApiClient.getOutwardOptions();
      fillSelect(plantEl, options.plants, "-- select --");
      fillSelect(supplierEl, options.suppliers, "-- select --");
      fillSelect(deliverEl, options.plants, "-- select --");
      if (filterDateEl) {
        filterDateEl.value = todayIso();
        dateFilter = filterDateEl.value;
      }
      if (dateEl) {
        dateEl.value = todayIso();
        dateEl.max = todayIso();
      }
      if (lineTargetEl) lineTargetEl.min = todayIso();
      await refreshLists();
      if (openDc) await openPosted(openDc);
    } catch (err) {
      setStatus(err.message || "Could not load options", true);
    }
  }

  void init();
})();
