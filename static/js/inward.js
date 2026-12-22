window.InwardPage = (() => {
  const statusEl = document.getElementById("in-status");
  const pendingEl = document.getElementById("in-pending");
  const postedEl = document.getElementById("in-posted");
  const detailEl = document.getElementById("in-detail");
  const layoutEl = document.getElementById("in-layout");
  const dateEl = document.getElementById("in-date");
  const rangeDayBtn = document.getElementById("in-range-day");
  const rangeMonthBtn = document.getElementById("in-range-month");
  const queryEl = document.getElementById("in-query");
  const listTabPending = document.getElementById("in-tab-pending");
  const listTabPosted = document.getElementById("in-tab-posted");
  const pendingCountEl = document.getElementById("in-pending-count");
  const postedCountEl = document.getElementById("in-posted-count");
  const backBtn = document.getElementById("in-back");

  let dateFilter = "";
  let listRange = "month";
  let listTab = "pending";
  let lastPending = [];
  let lastPosted = [];
  let openReportNo = "";
  let openDcPayload = null;
  let opStages = [];
  let busy = false;
  let showSelectedOnly = false;
  let postedStatusFilter = "all";
  let postedNeedsQaOnly = false;
  let kind = "supplier";
  const KIND_KEY = "sf-inward-kind";
  let activePartCard = null;
  let activeSheetQa = "";
  let activeQaReceipt = null;
  let activeCompleteQa = "";
  let lastPostedReport = null;
  let lastPostedReceipts = [];
  /** compId → supplier report File (one file shared across lots of the same part). */
  let partReportFiles = new Map();
  const statusFilterEl = document.getElementById("in-status-filter");
  const partSheetEl = document.getElementById("in-part-sheet");
  const qaSheetEl = document.getElementById("in-qa-sheet");

  function isPhone() {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  function setDetailOpen(open) {
    detailEl.classList.toggle("is-open", !!open);
    layoutEl?.classList.toggle("is-card", !!open && isPhone());
    document.body.classList.toggle("in-detail-open", !!open && isPhone());
    if (backBtn) backBtn.hidden = !(open && isPhone());
  }

  // The open DC is one history entry (?dc= to receive, ?posted= for receipts), so the
  // phone's Back button returns to the list and Forward reopens it.
  function setDcQuery(reportNo) {
    const rn = String(reportNo || "").trim();
    if (rn) window.SFNav?.item.set({ dc: rn });
  }

  function setPostedQuery(reportNo) {
    const rn = String(reportNo || "").trim();
    if (rn) window.SFNav?.item.set({ posted: rn });
  }

  /** Where the list was scrolled before a DC covered it. */
  let listScroll = null;

  function listScrollEls() {
    return [pendingEl, postedEl, document.getElementById("in-rail")];
  }

  function keepListScroll() {
    if (!openReportNo && window.SFNav) listScroll = window.SFNav.view.readScroll(listScrollEls());
  }

  function restoreListScroll() {
    if (listScroll && window.SFNav) window.SFNav.view.applyScroll(listScroll, listScrollEls());
    listScroll = null;
  }

  function backToList() {
    closePartSheet(true);
    openReportNo = "";
    openDcPayload = null;
    window.SFNav?.item.clear();
    detailEl.classList.remove("in-detail--posted");
    setDetailOpen(false);
    detailEl.innerHTML = `<div class="in-detail-placeholder sf-desk-empty">${ico("inbox", 40)}<strong>No DC selected</strong><span>Scan a DC report QR or pick a pending DC.</span></div>`;
    renderPending();
    renderPosted();
    setStatus("");
    restoreListScroll();
  }

  /** Header Back: same step as the phone's Back button. */
  function closeDetail() {
    if (window.SFNav) window.SFNav.item.close();
    else backToList();
  }

  const QA_UI = {
    A: {
      label: "Accept",
      icon: "check-circle",
      erp: "A",
      badge: "in-part__qa-badge--accepted",
      pill: "in-qa-pill--accepted",
    },
    R: {
      label: "Disposition",
      icon: "alert-circle",
      erp: "R",
      badge: "in-part__qa-badge--disposition",
      pill: "in-qa-pill--disposition",
    },
  };

  const QA_POSTED = {
    P: {
      key: "pending",
      label: "Inwarded · QA",
      short: "QA",
      icon: "clock",
      rail: "in-qr-rail--pending",
    },
    A: {
      key: "accepted",
      label: "Inwarded · Accept",
      short: "Accept",
      icon: "check-circle",
      rail: "in-qr-rail--accepted",
    },
    R: {
      key: "disposed",
      label: "Inwarded · Disposition",
      short: "Disposition",
      icon: "alert-circle",
      rail: "in-qr-rail--disposed",
    },
  };

  function partPipelineLabel(receipt) {
    const st = normalizeQaStatus(receipt?.qaStatus);
    const meta = QA_POSTED[st] || QA_POSTED.P;
    if (st === "A") {
      const next =
        String(receipt.nextStageName || "").trim() ||
        (Number(receipt.nextStage) > 0 ? `Stage ${receipt.nextStage}` : "");
      return next ? `${meta.label} · Next: ${next}` : meta.label;
    }
    return meta.label;
  }

  function normalizeQaStatus(raw) {
    const s = String(raw || "").trim().toUpperCase();
    if (s === "A" || s === "R") return s;
    return "P";
  }

  function fmtOpenChip(nos, kg) {
    return `Open ${Number(nos) || 0} / ${Number(kg) || 0} kg`;
  }

  function fmtSheetBalance(nos, kg) {
    return `${Number(nos) || 0} nos · ${Number(kg) || 0} kg`;
  }

  function defaultQaRemarks(status, remarks) {
    const text = String(remarks || "").trim();
    if (text) return text;
    return status === "A" ? "accepted" : text;
  }

  function syncSheetRequirementHints() {
    const accept = activeSheetQa === "A";
    const reportReq = document.getElementById("in-sheet-report-req");
    if (reportReq) {
      reportReq.textContent = "Optional";
      reportReq.classList.add("is-optional");
    }
    const qaReq = document.getElementById("in-sheet-qa-remarks-req");
    const qaInput = document.getElementById("in-sheet-qa-remarks");
    if (qaReq) {
      qaReq.textContent = accept ? "Optional" : "Required";
      qaReq.classList.toggle("is-optional", accept);
    }
    if (qaInput) {
      qaInput.placeholder = accept
        ? "Optional — defaults to accepted"
        : "Required — e.g. Visual & dimension OK";
    }
  }

  function fmtRecvChip(nos, kg) {
    return `Recv ${Number(nos) || 0} / ${Number(kg) || 0} kg`;
  }

  function clearPartLineSavedData(card) {
    if (!card) return;
    card.dataset.recvNos = "0";
    card.dataset.recvKg = "0";
    card.dataset.scrapNos = "0";
    card.dataset.scrapKg = "0";
    card.dataset.binsCount = "";
    card.dataset.remarks = "";
    card.dataset.qa = "";
    card.dataset.qaRemarks = "";
    card.dataset.nextStage = "0";
    card.dataset.filled = "0";
  }

  function hasCheckedLineForComp(form, compId, exceptCard) {
    if (!form || !compId) return false;
    return [...form.querySelectorAll(".in-part[data-cd]")].some((row) => {
      if (row === exceptCard) return false;
      if (!row.querySelector(".in-part__check")?.checked) return false;
      return partReportCompId(row) === compId;
    });
  }

  function clearPartLineOnUntick(card) {
    const form = document.getElementById("in-batch-form");
    const compId = partReportCompId(card);
    clearPartLineSavedData(card);
    if (form && compId && !hasCheckedLineForComp(form, compId, card)) {
      partReportFiles.delete(compId);
      refreshSheetReportLabel(compId);
      form.querySelectorAll(`.in-part[data-comp-id="${compId}"]`).forEach((row) => {
        syncPartRowVisual(row);
      });
    }
  }

  function cardEntry(card) {
    return {
      recvNos: Number(card.dataset.recvNos || 0) || 0,
      recvKg: Number(card.dataset.recvKg || 0) || 0,
      scrapNos: Number(card.dataset.scrapNos || 0) || 0,
      scrapKg: Number(card.dataset.scrapKg || 0) || 0,
      binsCount: Number(card.dataset.binsCount || 0) || 0,
      remarks: card.dataset.remarks || "",
      qa: card.dataset.qa || "",
      qaRemarks: card.dataset.qaRemarks || "",
      nextStage: Number(card.dataset.nextStage || 0) || 0,
      openNos: Number(card.dataset.openNos || 0) || 0,
      openKg: Number(card.dataset.openKg || 0) || 0,
      filled: card.dataset.filled === "1",
    };
  }

  function clearPartIssueHighlights(form) {
    const root = form || document.getElementById("in-batch-form");
    root?.querySelectorAll(".in-part.is-issue").forEach((row) => {
      row.classList.remove("is-issue");
      window.clearTimeout(row._issueTimer);
      row._issueTimer = 0;
    });
  }

  function revealPartRow(card) {
    if (!card || !card.hidden) return;
    showSelectedOnly = false;
    document.getElementById("in-filter-selected")?.classList.remove("is-on");
    const filter = document.getElementById("in-part-filter");
    if (filter) filter.value = "";
    applyPartFilters();
  }

  function focusPartIssue(cards) {
    const list = (Array.isArray(cards) ? cards : [cards]).filter(Boolean);
    if (!list.length) return;
    const form = document.getElementById("in-batch-form");
    clearPartIssueHighlights(form);
    revealPartRow(list[0]);
    list.forEach((row) => {
      row.classList.add("is-issue");
      window.clearTimeout(row._issueTimer);
      row._issueTimer = window.setTimeout(() => row.classList.remove("is-issue"), 12000);
    });
    list[0].scrollIntoView({ block: "nearest", behavior: "smooth" });
    const toggle = list[0].querySelector(".in-part__toggle");
    if (toggle && typeof toggle.focus === "function") {
      try {
        toggle.focus({ preventScroll: true });
      } catch (err) {
        toggle.focus();
      }
    }
  }

  function setBatchIssue(message, cards) {
    const list = (Array.isArray(cards) ? cards : [cards]).filter(Boolean);
    const card = list[0];
    focusPartIssue(list);
    setStatus(message, true);
    if (card?.querySelector(".in-part__check")?.checked) openPartSheet(card);
  }

  function firstSelectedPartIssue(form) {
    const checked = [...form.querySelectorAll(".in-part[data-cd]")].filter(
      (row) => row.querySelector(".in-part__check")?.checked,
    );
    if (!checked.length) return null;

    for (const row of checked) {
      const entry = cardEntry(row);
      if (!entry.filled || (isInternal() ? entry.recvNos === 0 : entry.recvNos === 0 && entry.scrapNos === 0)) {
        return { message: "Please enter a Qty", card: row };
      }
      if (!(entry.binsCount >= 1)) {
        return { message: "Enter the number of bins", card: row };
      }
      const qaStatus = entry.qa === "A" || entry.qa === "R" ? entry.qa : "P";
      if (qaStatus === "A" && !entry.nextStage) {
        return { message: "Pick Next Stage when QA is Accept", card: row };
      }
      if (qaStatus === "R" && !(entry.qaRemarks || "").trim()) {
        return { message: "QA remarks are required for Disposition", card: row };
      }
    }
    return null;
  }

  function countSelectedParts(form) {
    const root = form || document.getElementById("in-batch-form");
    if (!root) return 0;
    return [...root.querySelectorAll(".in-part[data-cd]")].filter(
      (row) => row.querySelector(".in-part__check")?.checked,
    ).length;
  }

  function syncPostButton(form) {
    const btn = document.getElementById("in-submit");
    if (!btn) return;
    const enabled = !busy && countSelectedParts(form) > 0;
    btn.disabled = !enabled;
    btn.setAttribute("aria-disabled", enabled ? "false" : "true");
  }

  function syncPartRowVisual(card) {
    const on = !!card.querySelector(".in-part__check")?.checked;
    const entry = cardEntry(card);
    card.classList.toggle("is-on", on);
    card.classList.toggle("is-filled", !!entry.filled);
    card.classList.toggle("is-idle", !on);
    if (on) card.classList.remove("is-nudge");
    if (entry.filled) card.classList.remove("is-issue");

    const qtyBadge = card.querySelector(".in-part__qty-badge");
    if (qtyBadge) {
      if (on && entry.filled) {
        qtyBadge.textContent = fmtRecvChip(entry.recvNos, entry.recvKg);
        qtyBadge.className = "in-part__qty-badge in-part__qty-badge--recv";
      } else {
        qtyBadge.textContent = fmtOpenChip(entry.openNos, entry.openKg);
        qtyBadge.className = "in-part__qty-badge";
      }
    }

    const qaBadge = card.querySelector(".in-part__qa-badge");
    if (qaBadge) {
      const meta = QA_UI[entry.qa];
      if (on && entry.filled && meta) {
        qaBadge.hidden = false;
        qaBadge.className = `in-part__qa-badge ${meta.badge}`;
        qaBadge.innerHTML = `${ico(meta.icon, 16)}<span>${esc(meta.label)}</span>`;
      } else {
        qaBadge.hidden = true;
        qaBadge.innerHTML = "";
        qaBadge.className = "in-part__qa-badge";
      }
    }

    const reportBadge = card.querySelector(".in-part__report-badge");
    if (reportBadge) {
      const hasReport = partReportFiles.has(partReportCompId(card));
      reportBadge.hidden = !(on && hasReport);
    }

    const cue = card.querySelector(".in-part__edit-cue");
    if (cue) {
      cue.hidden = !on;
      cue.setAttribute("aria-hidden", on ? "false" : "true");
    }
    const toggle = card.querySelector(".in-part__toggle");
    if (toggle) {
      toggle.setAttribute("aria-disabled", on ? "false" : "true");
      toggle.title = on ? `Edit ${card.dataset.partNo || "part"}` : "Tick the checkbox to include this part";
    }
  }

  function partReportCompId(card) {
    return Number(card.getAttribute("data-comp-id")) || 0;
  }

  function refreshSheetReportLabel(compId) {
    const sheetComp = Number(document.getElementById("in-sheet-supplier-report")?.dataset.compId || 0);
    if (sheetComp !== compId) return;
    const nameEl = document.getElementById("in-sheet-supplier-report-name");
    if (!nameEl) return;
    const file = partReportFiles.get(compId);
    nameEl.textContent = file ? file.name : "No file chosen";
    nameEl.classList.toggle("has-file", !!file);
  }

  function syncPartReportAcrossComp(compId, file, sourceInput) {
    if (!compId) return;
    if (file) partReportFiles.set(compId, file);
    else partReportFiles.delete(compId);
    const form = document.getElementById("in-batch-form");
    form?.querySelectorAll(`.in-part[data-comp-id="${compId}"]`).forEach((card) => {
      syncPartRowVisual(card);
    });
    refreshSheetReportLabel(compId);
    if (
      sourceInput
      && (sourceInput.id === "in-sheet-supplier-report" || sourceInput.id === "in-sheet-supplier-camera")
    ) {
      return;
    }
    ["in-sheet-supplier-report", "in-sheet-supplier-camera"].forEach((id) => {
      const sheetInput = document.getElementById(id);
      if (sheetInput && Number(sheetInput.dataset.compId || 0) === compId && sourceInput !== sheetInput) {
        sheetInput.value = "";
      }
    });
  }

  const REPORT_MAX_BYTES = 1024 * 1024;

  function isReportImage(file) {
    if (!file) return false;
    const type = String(file.type || "").toLowerCase();
    if (type.startsWith("image/")) return true;
    return /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name || "");
  }

  function loadImageElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Could not read that image"));
      };
      img.src = url;
    });
  }

  async function compressReportImage(file) {
    if (!isReportImage(file)) return file;
    if (file.size <= REPORT_MAX_BYTES) return file;
    const img = await loadImageElement(file);
    const canvas = document.createElement("canvas");
    let width = img.naturalWidth || img.width;
    let height = img.naturalHeight || img.height;
    const maxEdge = 1600;
    if (Math.max(width, height) > maxEdge) {
      const scale = maxEdge / Math.max(width, height);
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    let quality = 0.82;
    let blob = null;
    for (let i = 0; i < 8; i += 1) {
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (!blob) break;
      if (blob.size <= REPORT_MAX_BYTES) break;
      if (quality > 0.45) {
        quality -= 0.12;
      } else {
        width = Math.max(640, Math.round(width * 0.75));
        height = Math.max(640, Math.round(height * 0.75));
        canvas.width = width;
        canvas.height = height;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        quality = 0.72;
      }
    }
    if (!blob || blob.size > REPORT_MAX_BYTES) {
      throw new Error("Photo is still too large after compression (max 1 MB)");
    }
    const base = String(file.name || "photo").replace(/\.[^.]+$/, "") || "photo";
    return new File([blob], `${base}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
  }

  async function onPartReportPick(input) {
    const compId = Number(input.getAttribute("data-comp-id")) || 0;
    const f = input.files && input.files[0];
    if (!f) {
      syncPartReportAcrossComp(compId, null, input);
      return;
    }
    try {
      const ready = await compressReportImage(f);
      if (ready.size > REPORT_MAX_BYTES) {
        setStatus("Supplier report must be 1 MB or smaller", true);
        input.value = "";
        syncPartReportAcrossComp(compId, null, input);
        return;
      }
      syncPartReportAcrossComp(compId, ready, input);
      setStatus("");
      setSheetStatus("");
    } catch (err) {
      setStatus(err?.message || "Could not use that file", true);
      input.value = "";
      syncPartReportAcrossComp(compId, null, input);
    }
  }

  function nudgePartCheck(card) {
    if (!card || card.classList.contains("is-on")) return;
    card.classList.remove("is-nudge");
    // Force restart so repeated taps re-trigger the shake.
    void card.offsetWidth;
    card.classList.add("is-nudge");
    try {
      card.querySelector(".in-part__check")?.focus({ preventScroll: true });
    } catch (err) {
      card.querySelector(".in-part__check")?.focus();
    }
    window.clearTimeout(card._nudgeTimer);
    card._nudgeTimer = window.setTimeout(() => card.classList.remove("is-nudge"), 720);
  }

  function setSheetQa(status, { toggle = false } = {}) {
    let next = status === "A" || status === "R" ? status : "";
    if (toggle && next && next === activeSheetQa) next = "";
    activeSheetQa = next;
    partSheetEl?.querySelectorAll(".in-qa-pill").forEach((pill) => {
      const key = pill.getAttribute("data-qa");
      const on = !!activeSheetQa && key === activeSheetQa;
      pill.classList.toggle("is-on", on);
      pill.classList.toggle("in-qa-pill--accepted", on && key === "A");
      pill.classList.toggle("in-qa-pill--disposition", on && key === "R");
      pill.setAttribute("aria-pressed", on ? "true" : "false");
    });
    const stageWrap = document.getElementById("in-sheet-stage-wrap");
    const stageEl = document.getElementById("in-sheet-next-stage");
    const remarksWrap = document.getElementById("in-sheet-qa-remarks-wrap");
    const showStage = activeSheetQa === "A";
    const showQaFields = activeSheetQa === "A" || activeSheetQa === "R";
    if (stageWrap) stageWrap.hidden = !showStage;
    if (remarksWrap) remarksWrap.hidden = !showQaFields;
    if (stageEl) {
      stageEl.disabled = !showStage;
      if (!showStage) stageEl.value = "";
    }
    syncSheetRequirementHints();
    setSheetStatus("");
  }

  function clearSheetFieldErrors() {
    partSheetEl?.querySelectorAll(".in-sheet__field.is-invalid").forEach((el) => {
      el.classList.remove("is-invalid");
    });
  }

  function setSheetStatus(msg, focusEl) {
    const el = document.getElementById("in-sheet-status");
    if (el) el.textContent = msg || "";
    clearSheetFieldErrors();
    if (!msg) return;
    const field = focusEl?.closest?.(".in-sheet__field");
    if (field) field.classList.add("is-invalid");
    if (focusEl && typeof focusEl.focus === "function") {
      try {
        focusEl.focus({ preventScroll: false });
      } catch (err) {
        focusEl.focus();
      }
    }
    el?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }

  function closePartSheet(silent) {
    if (!partSheetEl || partSheetEl.hidden) {
      activePartCard = null;
      return;
    }
    window.SFNav?.overlay.close("in-part-sheet");
    partSheetEl.classList.add("is-closing");
    window.setTimeout(() => {
      partSheetEl.hidden = true;
      partSheetEl.classList.remove("is-closing");
      document.body.classList.remove("m-sheet-open");
      activePartCard = null;
      setSheetStatus("");
      if (!silent) setStatus("");
    }, 160);
  }

  function openPartSheet(card) {
    if (!partSheetEl || !card) return;
    if (!card.querySelector(".in-part__check")?.checked) {
      nudgePartCheck(card);
      return;
    }
    activePartCard = card;
    setSheetStatus("");
    const entry = cardEntry(card);
    const partNo = card.dataset.partNo || "";
    const lotMeta = card.dataset.lotMeta || "";
    const processBits = card.dataset.process || "";

    const partEl = document.getElementById("in-sheet-part");
    const openEl = document.getElementById("in-sheet-open");
    const lotEl = document.getElementById("in-sheet-lot");
    const processEl = document.getElementById("in-sheet-process");
    const stageEl = document.getElementById("in-sheet-next-stage");

    if (partEl) partEl.textContent = partNo;
    if (openEl) openEl.textContent = fmtSheetBalance(entry.openNos, entry.openKg);
    if (lotEl) lotEl.textContent = lotMeta;
    if (processEl) {
      processEl.textContent = processBits;
      processEl.hidden = !processBits;
    }
    if (stageEl) stageEl.innerHTML = stageOptionsHtml(entry.filled ? entry.nextStage || "" : "");

    const filled = !!entry.filled;
    document.getElementById("in-sheet-recv-nos").value = filled ? String(entry.recvNos) : "";
    document.getElementById("in-sheet-recv-kg").value = filled ? String(entry.recvKg) : "";
    document.getElementById("in-sheet-scrap-nos").value = filled ? String(entry.scrapNos) : "";
    document.getElementById("in-sheet-scrap-kg").value = filled ? String(entry.scrapKg) : "";
    document.getElementById("in-sheet-bins").value =
      filled && entry.binsCount >= 1 ? String(entry.binsCount) : "";
    document.getElementById("in-sheet-remarks").value = filled ? entry.remarks : "";
    document.getElementById("in-sheet-qa-remarks").value = filled ? entry.qaRemarks : "";
    setSheetQa(filled && (entry.qa === "A" || entry.qa === "R") ? entry.qa : "");

    const compId = partReportCompId(card);
    ["in-sheet-supplier-report", "in-sheet-supplier-camera"].forEach((id) => {
      const input = document.getElementById(id);
      if (!input) return;
      input.value = "";
      input.dataset.compId = String(compId);
      input.dataset.partNo = partNo;
    });
    refreshSheetReportLabel(compId);

    partSheetEl.hidden = false;
    document.body.classList.add("m-sheet-open");
    window.SFNav?.overlay.open("in-part-sheet", () => closePartSheet());
    window.setTimeout(() => document.getElementById("in-sheet-recv-nos")?.focus(), 40);
  }

  async function savePartSheet() {
    if (!activePartCard) return;
    const card = activePartCard;
    if (!card.querySelector(".in-part__check")?.checked) {
      setSheetStatus("Tick a part before saving");
      setStatus("Tick a part before saving", true);
      return;
    }
    const recvNosEl = document.getElementById("in-sheet-recv-nos");
    const scrapNosEl = document.getElementById("in-sheet-scrap-nos");
    const binsEl = document.getElementById("in-sheet-bins");
    const stageEl = document.getElementById("in-sheet-next-stage");
    const qaRemarksEl = document.getElementById("in-sheet-qa-remarks");
    const recvNos = Number(recvNosEl?.value || 0) || 0;
    const recvKg = Number(document.getElementById("in-sheet-recv-kg")?.value || 0) || 0;
    const scrapNos = Number(scrapNosEl?.value || 0) || 0;
    const scrapKg = Number(document.getElementById("in-sheet-scrap-kg")?.value || 0) || 0;
    const binsCount = Number(binsEl?.value || 0) || 0;
    const remarks = document.getElementById("in-sheet-remarks")?.value || "";
    const qaRemarks = qaRemarksEl?.value || "";
    const nextStage = Number(stageEl?.value || 0) || 0;

    if (isInternal() && recvNos <= 0) {
      setSheetStatus("Enter receive qty", recvNosEl);
      return;
    }
    if (!isInternal() && recvNos <= 0 && scrapNos <= 0) {
      setSheetStatus("Enter receive or scrap qty", recvNosEl || scrapNosEl);
      return;
    }
    if (!(binsCount >= 1)) {
      setSheetStatus("Enter the number of bins", binsEl);
      return;
    }
    if (activeSheetQa === "A" && !nextStage) {
      setSheetStatus("Pick Next Stage when QA is Accept", stageEl);
      return;
    }
    if (activeSheetQa === "R" && !(qaRemarks || "").trim()) {
      setSheetStatus("QA remarks are required for Disposition", qaRemarksEl);
      return;
    }

    const reportInput = document.getElementById("in-sheet-supplier-report");
    const cameraInput = document.getElementById("in-sheet-supplier-camera");
    if (reportInput?.files?.[0]) {
      await onPartReportPick(reportInput);
    } else if (cameraInput?.files?.[0]) {
      await onPartReportPick(cameraInput);
    }

    card.dataset.recvNos = String(recvNos);
    card.dataset.recvKg = String(recvKg);
    card.dataset.scrapNos = String(isInternal() ? 0 : scrapNos);
    card.dataset.scrapKg = String(isInternal() ? 0 : scrapKg);
    card.dataset.binsCount = String(binsCount);
    card.dataset.remarks = remarks;
    card.dataset.qa = activeSheetQa;
    card.dataset.qaRemarks = activeSheetQa
      ? defaultQaRemarks(activeSheetQa, qaRemarks)
      : "";
    card.dataset.nextStage = activeSheetQa === "A" ? String(nextStage) : "0";
    card.dataset.filled = "1";

    card.classList.remove("is-issue");
    syncPartRowVisual(card);
    recalcTotals();
    applyPartFilters();
    closePartSheet(true);
    setStatus("");
  }

  function inwardPostedStage(report) {
    const hasOpen = (report?.lines || []).some((ln) => Number(ln.openQty) > 0);
    if (hasOpen) {
      return {
        key: "partial",
        label: "Partial inward",
        icon: "inbox",
        index: 3,
      };
    }
    return {
      key: "received",
      label: "Inwarded",
      icon: "inbox",
      index: 3,
    };
  }

  function receiptsForReport(reportNo) {
    const rn = collapseReportKey(reportNo);
    if (!rn) return [];
    return (lastPosted || []).filter((r) => collapseReportKey(r.reportNo) === rn);
  }

  function receiptsForLine(line, receipts) {
    const cdId = Number(line?.cdId) || 0;
    const byOut = (receipts || []).filter((r) => Number(r.outwardId) === cdId && cdId > 0);
    if (byOut.length) return byOut;
    const part = String(line?.partNo || "").trim();
    const lot = String(line?.lotNo || "").trim();
    return (receipts || []).filter(
      (r) => String(r.partNo || "").trim() === part && String(r.lotNo || "").trim() === lot,
    );
  }

  function todayIso() {
    const t = new Date();
    const m = String(t.getMonth() + 1).padStart(2, "0");
    const d = String(t.getDate()).padStart(2, "0");
    return `${t.getFullYear()}-${m}-${d}`;
  }

  function setStatus(msg, isError) {
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isError);
  }

  /** One sprite icon, drawn by SFUI.icon. */
  function ico(name, size = 20, cls = "") {
    return window.SFUI ? window.SFUI.icon(name, { size, cls }) : "";
  }

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]),
    );
  }

  function isInternal() {
    return kind === "internal";
  }

  function applyKindUi() {
    document.querySelectorAll(".in-kind-btn").forEach((btn) => {
      const on = btn.getAttribute("data-kind") === kind;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    const scrapNos = document.getElementById("in-sheet-scrap-nos")?.closest(".in-sheet__field");
    const scrapKg = document.getElementById("in-sheet-scrap-kg")?.closest(".in-sheet__field");
    if (scrapNos) scrapNos.hidden = isInternal();
    if (scrapKg) scrapKg.hidden = isInternal();
    const reportWrap = document.getElementById("in-sheet-report-wrap");
    if (reportWrap) reportWrap.hidden = isInternal();
  }

  async function setKind(next, { reload = true } = {}) {
    const wanted = next === "internal" ? "internal" : "supplier";
    kind = wanted;
    try {
      localStorage.setItem(KIND_KEY, kind);
    } catch (_) {
      /* private mode */
    }
    applyKindUi();
    if (!reload) return;
    openReportNo = "";
    backToList();
    await refreshLists();
  }

  function listParams() {
    const params = { date: dateFilter || todayIso(), kind };
    if (listRange === "month") params.range = "month";
    return params;
  }

  function collapseReportKey(raw) {
    return String(raw || "").trim().replace(/\s+/g, " ");
  }

  function plantRouteLabel(report) {
    const from = String(report?.fromPlantName || "").trim();
    const to = String(report?.returnPlantName || "").trim();
    if (!from && !to) return "";
    return `${from || "—"} → ${to || "—"}`;
  }

  function plantRouteHtml(report) {
    const label = plantRouteLabel(report);
    return label ? `<span class="sf-plant-route">${esc(label)}</span>` : "";
  }

  function normalizeDc(raw) {
    const parsed = window.ShopFloorScan?.parse(raw);
    if (parsed?.kind === "dc") return parsed.reportNo;
    const text = collapseReportKey(raw);
    if (/^DC\/\d+\/\d{2}-\d{2}\/\d+$/i.test(text)) {
      const p = text.split("/");
      return `DC/${p[1]}/${p[2]}/${p[3]}`;
    }
    if (/^INT\/\d+\/\d{2}-\d{2}\/\d+$/i.test(text)) {
      const p = text.split("/");
      return `INT/${p[1]}/${p[2]}/${p[3]}`;
    }
    return text;
  }

  function isPlantDcReportNo(raw) {
    const text = collapseReportKey(raw);
    return (
      /^DC\/\d+\/\d{2}-\d{2}\/\d+$/i.test(text) ||
      /^INT\/\d+\/\d{2}-\d{2}\/\d+$/i.test(text)
    );
  }

  /** When the outward DC is missing (supplier invoice / messy report no), still show receipts. */
  function postedReportStub(reportNo, receipts) {
    const rows = receipts || [];
    const first = rows[0] || {};
    return {
      reportNo: collapseReportKey(reportNo) || String(first.reportNo || "").trim(),
      supplierName: first.supplierName || "",
      date: first.date || "",
      lines: [],
      path: "",
      printPath: "",
    };
  }

  function groupPendingByDc(lines) {
    const map = new Map();
    for (const ln of lines || []) {
      const key = String(ln.reportNo || "").trim();
      if (!key) continue;
      let g = map.get(key);
      if (!g) {
        g = {
          reportNo: key,
          supplierName: ln.supplierName || "",
          date: ln.date || "",
          openLines: 0,
          openQty: 0,
          openKg: 0,
        };
        map.set(key, g);
      }
      g.openLines += 1;
      g.openQty += Number(ln.openQty) || 0;
      g.openKg += Number(ln.openKg) || 0;
    }
    return [...map.values()].map((g) => ({
      ...g,
      openKg: Math.round(g.openKg * 1000) / 1000,
    }));
  }

  function groupPostedByDc(rows) {
    const map = new Map();
    for (const r of rows || []) {
      const key = collapseReportKey(r.reportNo) || `QD-${r.qdId}`;
      let g = map.get(key);
      if (!g) {
        g = {
          reportNo: key.startsWith("QD-") ? "" : key,
          supplierName: r.supplierName || "",
          date: r.date || "",
          parts: 0,
          qty: 0,
          kg: 0,
          firstQdId: r.qdId,
          receipts: [],
          dcOpenQty: Number(r.dcOpenQty) || 0,
          dcOpenKg: Number(r.dcOpenKg) || 0,
          inwardStatus: r.inwardStatus || "full",
          qaPending: 0,
          qaAccepted: 0,
          qaDisposed: 0,
        };
        map.set(key, g);
      }
      g.parts += 1;
      g.qty += Number(r.qty) || 0;
      g.kg += Number(r.kgQty) || 0;
      g.receipts.push(r);
      const st = normalizeQaStatus(r.qaStatus);
      if (st === "A") g.qaAccepted += 1;
      else if (st === "R") g.qaDisposed += 1;
      else g.qaPending += 1;
      if (r.inwardStatus === "partial" || Number(r.dcOpenQty) > 0) {
        g.inwardStatus = "partial";
        g.dcOpenQty = Math.max(g.dcOpenQty, Number(r.dcOpenQty) || 0);
        g.dcOpenKg = Math.max(g.dcOpenKg, Number(r.dcOpenKg) || 0);
      }
    }
    return [...map.values()].map((g) => ({
      ...g,
      kg: Math.round(g.kg * 1000) / 1000,
      dcOpenKg: Math.round((g.dcOpenKg || 0) * 1000) / 1000,
      needsQa: g.qaPending > 0,
    }));
  }

  function postedStatusChip(dc) {
    const partial = dc.inwardStatus === "partial" || Number(dc.dcOpenQty) > 0;
    if (partial) {
      return `<span class="in-pick__chip in-pick__chip--status in-pick__chip--partial">
        ${ico("history", 16)}
        Partial
      </span>`;
    }
    return `<span class="in-pick__chip in-pick__chip--status in-pick__chip--full">
      ${ico("check", 16)}
      Done
    </span>`;
  }

  function pendingHasReceipts(reportNo) {
    const rn = String(reportNo || "").trim();
    if (!rn) return false;
    return (lastPosted || []).some((r) => String(r.reportNo || "").trim() === rn);
  }

  async function refreshLists() {
    try {
      const [pending, posted] = await Promise.all([
        ApiClient.getInwardPending(listParams()),
        ApiClient.getInwardPosted(listParams()),
      ]);
      lastPending = Array.isArray(pending) ? pending : [];
      lastPosted = Array.isArray(posted) ? posted : [];
      const dcs = groupPendingByDc(lastPending);
      const postedDcs = groupPostedByDc(lastPosted);
      pendingCountEl.textContent = String(dcs.length);
      postedCountEl.textContent = String(postedDcs.length);
      renderPending();
      renderPosted();
    } catch (err) {
      setStatus(err.message || "Could not load lists", true);
    }
  }

  function pendingCardHtml(dc) {
    const on = dc.reportNo === openReportNo ? " is-on" : "";
    const openParts = dc.openLines === 1 ? "1 open part" : `${dc.openLines} open parts`;
    const parts = pendingHasReceipts(dc.reportNo) ? `${openParts} · rest received` : openParts;
    const topEnd = `<span class="in-pick__date">${esc(dc.date)}</span>`;
    return `<button type="button" class="in-pick${on}" data-dc="${esc(dc.reportNo)}">
      <span class="in-pick__body">
        <span class="in-pick__top">
          <strong class="in-pick__title">
            ${ico("inbox", 16, "in-pick__ico")}
            <span class="in-pick__id">${esc(dc.reportNo)}</span>
          </strong>
          ${topEnd}
        </span>
        <span class="in-pick__supplier">
          ${ico("store", 16)}
          <span class="in-pick__supplier-text">${esc(dc.supplierName)}</span>
        </span>
        <span class="in-pick__meta">
          <span class="in-pick__chip in-pick__chip--parts">
            ${ico("package", 16)}
            ${esc(parts)}
          </span>
          <span class="in-pick__chip in-pick__chip--wt">
            ${ico("scale", 16)}
            ${esc(dc.openQty)} nos / ${esc(dc.openKg)} kg
          </span>
        </span>
      </span>
      <span class="in-pick__chev" aria-hidden="true">
        ${ico("chevron-right")}
      </span>
    </button>`;
  }

  function postedQaTallyHtml(dc) {
    const bits = [];
    if (dc.qaPending > 0) {
      bits.push(`<span class="in-pick__qa in-pick__qa--pending">
        ${ico("clock", 16)}
        ${dc.qaPending} QA
      </span>`);
    }
    if (dc.qaAccepted > 0) {
      bits.push(`<span class="in-pick__qa in-pick__qa--ok">
        ${ico("check-circle", 16)}
        ${dc.qaAccepted} Accept
      </span>`);
    }
    if (dc.qaDisposed > 0) {
      bits.push(`<span class="in-pick__qa in-pick__qa--disposed">
        ${ico("alert-circle", 16)}
        ${dc.qaDisposed} Disposition
      </span>`);
    }
    if (!bits.length) return "";
    return `<span class="in-pick__qa-row">${bits.join("")}</span>`;
  }

  /** Text typed in the search box, used to narrow the two lists. */
  function listQuery() {
    return String(queryEl?.value || "").trim().toLowerCase();
  }

  function dcMatches(dc, query) {
    if (!query) return true;
    return [dc.reportNo, dc.supplierName, dc.date].join(" ").toLowerCase().includes(query);
  }

  function postedCardHtml(dc) {
    const parts = dc.parts === 1 ? "1 part" : `${dc.parts} parts`;
    const on = dc.reportNo && dc.reportNo === openReportNo ? " is-on" : "";
    const partial = dc.inwardStatus === "partial" || Number(dc.dcOpenQty) > 0;
    // Rail / icon follow DC inward only — never Needs QA.
    const edgeCls = partial ? " in-pick--partial" : " in-pick--done";
    const titleIco = partial ? "history" : "check";
    const dcAttr = dc.reportNo
      ? `data-dc="${esc(dc.reportNo)}"`
      : `data-qd="${esc(dc.firstQdId)}"`;
    return `<button type="button" class="in-pick in-pick--posted${edgeCls}${on}" ${dcAttr}${
      on ? ' aria-current="true"' : ""
    }>
      <span class="in-pick__body">
        <span class="in-pick__top">
          <strong class="in-pick__title">
            ${ico(titleIco, 16, "in-pick__ico")}
            <span class="in-pick__id">${esc(dc.reportNo || `QR ${dc.firstQdId}`)}</span>
          </strong>
          <span class="in-pick__top-end">
            <span class="in-pick__date">${esc(dc.date)}</span>
          </span>
        </span>
        <span class="in-pick__supplier">
          ${ico("store", 16)}
          <span class="in-pick__supplier-text">${esc(dc.supplierName)}</span>
        </span>
        <span class="in-pick__meta">
          <span class="in-pick__chip in-pick__chip--parts">
            ${ico("package", 16)}
            ${esc(parts)}
          </span>
          <span class="in-pick__chip in-pick__chip--wt-ok">
            ${ico("scale", 16)}
            ${esc(dc.qty)} nos / ${esc(dc.kg)} kg
          </span>
        </span>
        <span class="in-pick__state">
          ${postedStatusChip(dc)}
          ${postedQaTallyHtml(dc)}
        </span>
      </span>
      <span class="in-pick__trail" aria-hidden="true">
        ${ico("chevron-right")}
      </span>
    </button>`;
  }

  const NO_MATCH = "Nothing here matches. Press Enter to look it up as a DC.";

  function renderPending() {
    const all = groupPendingByDc(lastPending);
    const query = listQuery();
    const dcs = all.filter((dc) => dcMatches(dc, query));
    if (!all.length) {
      pendingEl.innerHTML = `<p class="in-empty">${
        isInternal()
          ? "No pending internal transfers for this range."
          : "No open dispatched DCs for this range."
      }</p>`;
      return;
    }
    if (!dcs.length) {
      pendingEl.innerHTML = `<p class="in-empty">${NO_MATCH}</p>`;
      return;
    }
    pendingEl.innerHTML = dcs.map(pendingCardHtml).join("");
    if (window.SFUI?.waveEnter) SFUI.waveEnter(pendingEl, ".in-pick");
  }

  function postedDcStatus(dc) {
    if (dc.inwardStatus === "partial" || Number(dc.dcOpenQty) > 0) return "partial";
    return "full";
  }

  function postedStatusCounts(dcs) {
    const counts = { all: dcs.length, partial: 0, full: 0 };
    for (const dc of dcs) {
      counts[postedDcStatus(dc)] += 1;
    }
    return counts;
  }

  function filteredPostedDcs() {
    let dcs = groupPostedByDc(lastPosted);
    if (postedStatusFilter === "partial" || postedStatusFilter === "full") {
      dcs = dcs.filter((dc) => postedDcStatus(dc) === postedStatusFilter);
    }
    if (postedNeedsQaOnly) dcs = dcs.filter((dc) => dc.needsQa);
    return dcs;
  }

  function syncStatusFilterPill(animate) {
    const track = statusFilterEl?.querySelector(".in-status-filter__track");
    const pill = document.getElementById("in-status-pill");
    const active = track?.querySelector('.in-status-filter__btn[aria-selected="true"]');
    if (!statusFilterEl || statusFilterEl.hidden || !track || !pill || !active) return;
    const left = active.offsetLeft;
    const width = active.offsetWidth;
    if (!width) return;
    if (!animate) {
      pill.style.transition = "none";
      pill.style.transform = `translateX(${left}px)`;
      pill.style.width = `${width}px`;
      void pill.offsetWidth;
      pill.style.transition = "";
      return;
    }
    pill.style.transform = `translateX(${left}px)`;
    pill.style.width = `${width}px`;
  }

  function updateStatusFilterUi() {
    const show = listTab === "posted";
    if (statusFilterEl) statusFilterEl.hidden = !show;
    const grouped = groupPostedByDc(lastPosted);
    const counts = postedStatusCounts(grouped);
    const setN = (id, n) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(n);
    };
    setN("in-sf-all", counts.all);
    setN("in-sf-partial", counts.partial);
    setN("in-sf-full", counts.full);
    setN("in-sf-needsqa", grouped.filter((dc) => dc.needsQa).length);
    const qaBtn = document.getElementById("in-qa-filter");
    if (qaBtn) {
      qaBtn.setAttribute("aria-pressed", postedNeedsQaOnly ? "true" : "false");
      qaBtn.classList.toggle("is-on", postedNeedsQaOnly);
    }
    document.querySelectorAll(".in-status-filter__btn").forEach((btn) => {
      const on = btn.getAttribute("data-status-filter") === postedStatusFilter;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (!show) return;
    requestAnimationFrame(() => syncStatusFilterPill(true));
  }

  function setPostedStatusFilter(filter) {
    const next = filter === "partial" || filter === "full" ? filter : "all";
    postedStatusFilter = next;
    updateStatusFilterUi();
    renderPosted();
  }

  function renderPosted() {
    const filtered = filteredPostedDcs();
    const query = listQuery();
    const dcs = filtered.filter((dc) => dcMatches(dc, query));
    const all = groupPostedByDc(lastPosted);
    updateStatusFilterUi();
    if (!all.length) {
      postedEl.innerHTML = `<p class="in-empty">No inward receipts for this range.</p>`;
      return;
    }
    if (filtered.length && !dcs.length) {
      postedEl.innerHTML = `<p class="in-empty">${NO_MATCH}</p>`;
      return;
    }
    if (!dcs.length) {
      const label =
        postedStatusFilter === "partial"
          ? "partially inwarded "
          : postedStatusFilter === "full"
            ? "fully inwarded "
            : "";
      const qa = postedNeedsQaOnly ? " waiting for QA" : "";
      postedEl.innerHTML = `<p class="in-empty">No ${label}DCs${qa} in this range.</p>`;
      return;
    }
    postedEl.innerHTML = dcs.map(postedCardHtml).join("");
    if (window.SFUI?.waveEnter) SFUI.waveEnter(postedEl, ".in-pick");
  }

  function setListTab(whichtab) {
    listTab = whichtab;
    const pendingOn = listTab === "pending";
    listTabPending.classList.toggle("is-on", pendingOn);
    listTabPosted.classList.toggle("is-on", !pendingOn);
    listTabPending.setAttribute("aria-selected", pendingOn ? "true" : "false");
    listTabPosted.setAttribute("aria-selected", pendingOn ? "false" : "true");
    pendingEl.hidden = !pendingOn;
    postedEl.hidden = pendingOn;
    updateStatusFilterUi();
    if (window.SFUI?.waveEnter) {
      SFUI.waveEnter(pendingOn ? pendingEl : postedEl, ".in-pick");
    }
    if (listTab === "posted") {
      requestAnimationFrame(() => syncStatusFilterPill(false));
    }
  }

  function setRange(range) {
    listRange = range === "day" ? "day" : "month";
    rangeDayBtn.classList.toggle("is-on", listRange === "day");
    rangeMonthBtn.classList.toggle("is-on", listRange === "month");
    rangeDayBtn.setAttribute("aria-pressed", listRange === "day" ? "true" : "false");
    rangeMonthBtn.setAttribute("aria-pressed", listRange === "month" ? "true" : "false");
    const cap = document.querySelector(".in-date-cap");
    if (cap) cap.textContent = listRange === "day" ? "Day of" : "Month of";
  }

  function suggestKg(line, nos) {
    const sent = Number(line.sentQty) || 0;
    const sentKg = Number(line.sentKg) || 0;
    if (sent <= 0 || sentKg <= 0) return 0;
    return Math.round(((nos * sentKg) / sent) * 1000) / 1000;
  }

  function partSearchHay(ln) {
    return [ln.partNo, ln.lotNo, ln.process, ln.partName].filter(Boolean).join(" ");
  }

  function stageOptionsHtml(selectedId) {
    const sel = Number(selectedId) || 0;
    const opts = [`<option value="">--select--</option>`].concat(
      (opStages || []).map((st) => {
        const id = Number(st.id) || 0;
        const on = id === sel ? " selected" : "";
        return `<option value="${esc(id)}"${on}>${esc(st.name || id)}</option>`;
      }),
    );
    return opts.join("");
  }

  function collectBatchLines(form) {
    const lines = [];
    form.querySelectorAll(".in-part[data-cd]").forEach((card) => {
      const check = card.querySelector(".in-part__check");
      if (!check?.checked) return;
      const entry = cardEntry(card);
      if (!entry.filled) return;
      const receiveQty = entry.recvNos;
      const scrapQty = entry.scrapNos;
      // ERP Inward Components has receive + scrap only (no SF rejection).
      if (isInternal() ? receiveQty === 0 : receiveQty === 0 && scrapQty === 0) return;
      const qaStatus = entry.qa === "A" || entry.qa === "R" ? entry.qa : "P";
      lines.push({
        cdId: Number(card.getAttribute("data-cd")) || 0,
        receiveQty,
        receiveKg: entry.recvKg,
        sfQty: 0,
        sfKg: 0,
        scrapQty,
        scrapKg: entry.scrapKg,
        binsCount: entry.binsCount,
        // On-the-spot QA: accepted qty = receive qty (no separate QA qty entry).
        qaReceivedQty: receiveQty,
        qaReceivedKg: entry.recvKg,
        qaStatus,
        nextStage: qaStatus === "A" ? entry.nextStage : 0,
        remarks: entry.remarks,
        qaRemarks: qaStatus === "P" ? "" : defaultQaRemarks(qaStatus, entry.qaRemarks),
      });
    });
    return lines;
  }

  function recalcTotals() {
    const form = document.getElementById("in-batch-form");
    if (!form) return;
    const rows = [...form.querySelectorAll(".in-part[data-cd]")];
    let totalNos = 0;
    let totalKg = 0;
    let count = 0;
    rows.forEach((row) => {
      if (!row.querySelector(".in-part__check")?.checked) return;
      count += 1;
      const entry = cardEntry(row);
      if (!entry.filled) return;
      totalNos += entry.recvNos;
      totalKg += entry.recvKg;
    });
    const badge = document.getElementById("in-selected-badge");
    if (badge) badge.textContent = `${count} / ${rows.length} selected`;
    const nosEl = document.getElementById("in-total-nos");
    const kgEl = document.getElementById("in-total-kg");
    if (nosEl) nosEl.textContent = `${totalNos} nos`;
    if (kgEl) kgEl.textContent = `${Number(totalKg.toFixed(3))} kg`;
    syncPostButton(form);
  }

  function applyPartFilters() {
    const form = document.getElementById("in-batch-form");
    if (!form) return;
    const q = (document.getElementById("in-part-filter")?.value || "").trim().toLowerCase();
    form.querySelectorAll(".in-part[data-cd]").forEach((row) => {
      const checked = !!row.querySelector(".in-part__check")?.checked;
      const text = (row.dataset.search || "").toLowerCase();
      const matchesSearch = !q || text.includes(q);
      const matchesSelected = !showSelectedOnly || checked;
      row.hidden = !(matchesSearch && matchesSelected);
    });
  }

  function showBatchResult(result) {
    const receipts = Array.isArray(result.receipts) ? result.receipts : [];
    const links = receipts
      .map(
        (r) =>
          `<a href="${esc(r.printPath)}?print=1">${esc(r.partNo)} · QR ${esc(r.qdId)}</a>`,
      )
      .join("");
    detailEl.classList.remove("in-detail--posted");
    detailEl.innerHTML = `
      <section class="in-summary">
        <div class="in-summary__main">
          <div class="in-summary__title-row">
            <h1 class="in-summary__title">
              ${ico("check-circle", 16)}
              Inwarded ${esc(result.count || receipts.length)} part(s)
            </h1>
            <span class="in-badge in-badge--done">
              ${ico("check", 16)}
              Posted
            </span>
          </div>
          <div class="in-summary__meta">
            <span class="in-summary__meta-item in-summary__meta-item--date">${esc(result.reportNo)}</span>
            <span class="in-summary__meta-item">supplier report saved</span>
          </div>
        </div>
      </section>
      <div class="in-batch-links">${links}</div>`;
    setDetailOpen(true);
  }

  function wireBatchForm(dc, openLines) {
    const form = document.getElementById("in-batch-form");
    if (!form) return;

    form.querySelectorAll(".in-part[data-cd]").forEach((card) => {
      const check = card.querySelector(".in-part__check");
      check?.addEventListener("change", () => {
        card.classList.remove("is-issue");
        syncPartRowVisual(card);
        recalcTotals();
        applyPartFilters();
        if (!countSelectedParts(form)) {
          clearPartIssueHighlights(form);
          setStatus("");
        }
        if (check.checked) {
          openPartSheet(card);
        } else {
          if (activePartCard === card) closePartSheet(true);
          clearPartLineOnUntick(card);
        }
      });
      syncPartRowVisual(card);

      card.querySelectorAll("[data-open-part]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.preventDefault();
          if (!check?.checked) {
            nudgePartCheck(card);
            return;
          }
          openPartSheet(card);
        });
      });

    });

    document.getElementById("in-filter-selected")?.addEventListener("click", () => {
      showSelectedOnly = !showSelectedOnly;
      document.getElementById("in-filter-selected")?.classList.toggle("is-on", showSelectedOnly);
      applyPartFilters();
    });
    document.getElementById("in-part-filter")?.addEventListener("input", () => applyPartFilters());

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (busy) return;
      if (countSelectedParts(form) === 0) return;
      const issue = firstSelectedPartIssue(form);
      if (issue) {
        setBatchIssue(issue.message, issue.card);
        return;
      }
      const lines = collectBatchLines(form);
      if (!lines.length) return;

      const compIds = new Set();
      for (const ln of lines) {
        const card = form.querySelector(`.in-part[data-cd="${ln.cdId}"]`);
        const compId = partReportCompId(card);
        if (compId) compIds.add(compId);
      }
      clearPartIssueHighlights(form);
      const supplierDcEl = document.getElementById("in-supplier-dc");
      const supplierDcNo = String(supplierDcEl?.value || "").trim();
      if (!isInternal() && !supplierDcNo) {
        setStatus("Enter the supplier DC number", true);
        supplierDcEl?.focus();
        return;
      }
      const body = new FormData();
      body.append("date", document.getElementById("in-recv-date")?.value || todayIso());
      if (!isInternal()) body.append("supplierDcNo", supplierDcNo);
      body.append("lines", JSON.stringify(lines));
      for (const compId of compIds) {
        const file = partReportFiles.get(compId);
        if (file) body.append(`supplierReport_${compId}`, file, file.name);
      }

      busy = true;
      syncPostButton(form);
      setStatus(`Booking ${lines.length} receipt(s)…`);
      try {
        const result = await ApiClient.receiveInwardBatch(body);
        setStatus(`Inwarded ${result.count || lines.length} part(s)`);
        const receipts = Array.isArray(result.receipts) ? result.receipts : [];
        const ids = receipts.map((r) => String(r.qdId || "").trim()).filter((id) => /^\d+$/.test(id));
        // Go straight to QA QR print — skip refreshLists + inward reload (very slow on old WebViews).
        if (ids.length) {
          window.location.assign(`/return/print?ids=${ids.join(",")}`);
          return;
        }
        await refreshLists();
        busy = false;
        showBatchResult(result);
      } catch (err) {
        setStatus(err.message || "Receive failed", true);
        busy = false;
        recalcTotals();
      }
    });

    recalcTotals();
  }

  function partRowHtml(ln) {
    const openQty = Number(ln.openQty) || 0;
    const openKg = Number(ln.openKg) || 0;
    const processBits = [ln.process, ln.partName].filter(Boolean).join(" · ");
    const lotMeta = `${ln.lotNo || ""} · Sent ${ln.sentQty || 0} / Recv ${ln.receivedQty || 0}`;
    const lotLine = `<span class="in-part__lot">${esc(ln.lotNo || "")}</span><span class="in-part__meta"> · Sent ${esc(ln.sentQty || 0)} / Recv ${esc(ln.receivedQty || 0)}</span>`;
    return `<fieldset class="in-part is-idle" data-cd="${esc(ln.cdId)}" data-comp-id="${esc(ln.compId || 0)}"
      data-search="${esc(partSearchHay(ln))}"
      data-part-no="${esc(ln.partNo)}" data-lot-meta="${esc(lotMeta)}" data-process="${esc(processBits)}"
      data-open-nos="${esc(openQty)}" data-open-kg="${esc(openKg)}"
      data-recv-nos="0" data-recv-kg="0" data-scrap-nos="0" data-scrap-kg="0"
      data-remarks="" data-qa="" data-qa-remarks="" data-next-stage="0" data-filled="0">
      <div class="in-part__head">
        <label class="in-part__check-wrap" title="Tick to include this part">
          <input class="in-part__check" type="checkbox" aria-label="Include ${esc(ln.partNo)}" />
          <span class="in-part__check-ui" aria-hidden="true">
            ${ico("check", 16)}
          </span>
          <span class="in-part__check-hint" aria-hidden="true">Tick</span>
        </label>
        <button type="button" class="in-part__toggle" data-open-part aria-disabled="true" title="Tick the checkbox to include this part">
          <span class="in-part__code-row">
            <span class="in-part__code">${esc(ln.partNo)}</span>
            <span class="in-part__qty-badge">${esc(fmtOpenChip(openQty, openKg))}</span>
            <span class="in-part__qa-badge" hidden></span>
            <span class="in-part__report-badge" hidden title="Supplier report attached">
              ${ico("paperclip", 16)}
            </span>
          </span>
          <p class="in-part__sub">${lotLine}</p>
        </button>
        <span class="in-part__edit-cue" hidden aria-hidden="true">
          ${ico("pencil", 16)}
        </span>
      </div>
    </fieldset>`;
  }

  function renderDcDetail(dc) {
    partReportFiles = new Map();
    openDcPayload = dc;
    openReportNo = String(dc.reportNo || "");
    opStages = Array.isArray(dc.stages) ? dc.stages : [];
    showSelectedOnly = false;
    detailEl.classList.remove("in-detail--posted");
    const lines = Array.isArray(dc.lines) ? dc.lines : [];
    const openLines = lines.filter((ln) => Number(ln.openQty) > 0);
    const closed = lines.filter((ln) => Number(ln.openQty) <= 0);

    const closedHtml = closed.length
      ? `<div class="in-closed">
          <h3>Fully received</h3>
          ${closed
            .map(
              (ln) =>
                `<p class="in-closed__row"><span>${esc(ln.partNo)}</span><span>${esc(ln.lotNo)}</span><span>${esc(ln.sentQty)} nos</span></p>`,
            )
            .join("")}
        </div>`
      : "";

    if (!openLines.length) {
      detailEl.innerHTML = `
        <section class="in-summary">
          <div class="in-summary__row">
            <div class="in-summary__main">
              <div class="in-summary__title-row">
                <h1 class="in-summary__title">
                  ${ico("inbox", 16)}
                  ${esc(dc.reportNo)}
                </h1>
                <span class="in-badge in-badge--done">
                  ${ico("check-circle", 16)}
                  Received
                </span>
              </div>
              <div class="in-summary__meta">
                <span class="in-summary__meta-item in-summary__meta-item--date">
                  ${ico("calendar", 16)}
                  ${esc(dc.date)}
                </span>
                <span class="in-summary__meta-item in-summary__meta-item--supplier">
                  ${ico("store", 16)}
                  ${esc(dc.supplierName)}
                </span>
              </div>
            </div>
            <a class="in-print-btn" href="/dc/${esc(dc.reportNo)}/print">
              ${ico("printer", 16)}
              <span>${isInternal() ? "Print" : "DC print"}</span>
            </a>
          </div>
        </section>
        <p class="in-empty">This DC is fully received.</p>
        <button type="button" class="sf-btn sf-btn--primary sf-btn--block" id="in-open-receipts">
          ${ico("qr")}Receipts and QA QRs
        </button>
        ${closedHtml}`;
      detailEl.querySelector("#in-open-receipts")?.addEventListener("click", () => void openPostedDc(dc.reportNo));
      setDetailOpen(true);
      renderPending();
      return;
    }

    const partsHtml = openLines.map((ln) => partRowHtml(ln)).join("");

    detailEl.innerHTML = `
      <form class="in-recv" id="in-batch-form">
        <section class="in-summary">
          <div class="in-summary__row">
            <div class="in-summary__main">
              <div class="in-summary__title-row">
                <h1 class="in-summary__title">
                  ${ico("inbox", 16)}
                  ${esc(dc.reportNo)}
                </h1>
                <span class="in-badge in-badge--pending">
                  ${ico("clock", 16)}
                  Pending
                </span>
              </div>
              <div class="in-summary__meta">
                <span class="in-summary__meta-item in-summary__meta-item--date">
                  ${ico("calendar", 16)}
                  ${esc(dc.date)}
                </span>
                <span class="in-summary__meta-item in-summary__meta-item--supplier">
                  ${ico("store", 16)}
                  ${esc(dc.supplierName)}
                </span>
              </div>
            </div>
            <a class="in-print-btn" href="/dc/${esc(dc.reportNo)}/print">
              ${ico("printer", 16)}
              <span>${isInternal() ? "Print" : "DC print"}</span>
            </a>
          </div>
        </section>

        <section class="in-shared">
          <div>
            <label class="in-field-label" for="in-recv-date">
              ${ico("calendar", 16)}
              <span>Receive date</span>
            </label>
            <div class="in-date-ctrl">
              ${ico("calendar", 16)}
              <input id="in-recv-date" name="date" type="date" value="${esc(todayIso())}" required />
            </div>
          </div>
          ${
            isInternal()
              ? ""
              : `<div>
            <label class="in-field-label" for="in-supplier-dc">
              ${ico("file-text", 16)}
              <span>Supplier DC number</span>
            </label>
            <div class="in-date-ctrl">
              ${ico("tag", 16)}
              <input id="in-supplier-dc" name="supplierDcNo" type="text" maxlength="45"
                placeholder="As on supplier challan" required autocomplete="off" />
            </div>
          </div>`
          }
        </section>

        <section class="in-parts-block">
          <div class="in-parts-head">
            <h2 class="in-parts-head__title">
              ${ico("clipboard", 16)}
              Parts — tick to include
            </h2>
            <button type="button" id="in-filter-selected" class="in-filter-selected">
              ${ico("filter", 16)}
              <span id="in-selected-badge" class="tabular-nums">0 / ${openLines.length} selected</span>
            </button>
          </div>
          <div class="in-part-search">
            ${ico("search", 16)}
            <input id="in-part-filter" type="search" aria-label="Filter parts" placeholder="Search part code or lot..." />
          </div>
          <div class="in-parts-list" id="in-parts">
            ${partsHtml}
            ${closedHtml}
          </div>
        </section>

        <footer class="in-foot">
          <div class="in-foot__totals">
            <div class="in-foot__line">
              ${ico("package", 16)}
              <span>Recv qty <strong id="in-total-nos">0 nos</strong></span>
            </div>
            <div class="in-foot__line">
              ${ico("scale", 16)}
              <span>Total wt <strong id="in-total-kg">0 kg</strong></span>
            </div>
          </div>
          <button type="submit" class="in-submit" id="in-submit" disabled aria-disabled="true">
            ${ico("check-circle")}
            <span>Post inward receipt</span>
          </button>
        </footer>
      </form>`;

    setDetailOpen(true);
    wireBatchForm(dc, openLines);
    renderPending();
    if (isPhone()) {
      detailEl.scrollTop = 0;
      window.scrollTo(0, 0);
    }
  }

  async function openDc(reportNo) {
    const rn = normalizeDc(reportNo);
    if (!rn) {
      setStatus("Enter or scan a DC number", true);
      return;
    }
    if (/^INT\//i.test(rn) && !isInternal()) {
      await setKind("internal", { reload: false });
      await refreshLists();
    } else if (/^DC\//i.test(rn) && isInternal()) {
      await setKind("supplier", { reload: false });
      await refreshLists();
    }
    setStatus(`Loading ${rn}…`);
    try {
      const dc = await ApiClient.getInwardDc(rn);
      keepListScroll();
      openReportNo = dc.reportNo || rn;
      setDcQuery(openReportNo);
      if (listTab !== "pending") setListTab("pending");
      renderDcDetail(dc);
      setStatus("");
      await refreshLists();
    } catch (err) {
      // A DC that would not open must not leave a dead ?dc= entry behind.
      if (!openReportNo) backToList();
      setStatus(err.message || "DC not found", true);
    }
  }

  function inwardDateSortKey(disp) {
    const m = String(disp || "").trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (!m) return 0;
    return Number(`${m[3]}${m[2]}${m[1]}`);
  }

  function postedReceiptsPhone(report, receiptRows, dayGroups, openNos, openKg, hasOpen, stage) {
    const sf = window.SFUI;
    const perms = window.SF_PERMS || {};
    const plantDc = isPlantDcReportNo(report.reportNo);
    const dcPath = plantDc ? report.path || report.dcPath || sf.paths.dc(report.reportNo) : "";
    const dcPrint = plantDc ? sf.paths.dcPrint(report.reportNo) : "";
    const openLabel = `${Number(openNos || 0).toLocaleString("en-US")} nos · ${Number(Number(openKg || 0).toFixed(3)).toLocaleString("en-US")} kg`;
    const counts = { all: receiptRows.length, qa: 0, accept: 0, disposition: 0 };
    for (const r of receiptRows) {
      const st = normalizeQaStatus(r.qaStatus);
      if (st === "A") counts.accept += 1;
      else if (st === "R") counts.disposition += 1;
      else counts.qa += 1;
    }
    const statusCls = stage.key === "partial" ? " sf-rec__status--warn" : "";
    const receive = hasOpen
      ? `<button type="button" class="sf-inr__receive" id="in-receive-more" data-dc="${esc(report.reportNo)}">
          ${ico("inbox", 16)}Receive
        </button>`
      : "";
    const dcTrack = plantDc && perms.track ? `data-qr-trackhref="${esc(dcPath)}"` : "";
    const dcQrBtn = plantDc
      ? `<button type="button" class="sf-rec__trigger sf-rec__trigger--soft" data-sf-qr aria-label="Show DC QR code"
              data-qr-title="${esc(report.reportNo)}"
              data-qr-sub="${esc(report.supplierName || "")}"
              data-qr-caption="${esc(`Open: ${openLabel}`)}"
              data-qr-img="${esc(`/api/outward/dc/${report.reportNo}/qr.png`)}"
              data-qr-printhref="${esc(dcPrint)}"
              data-qr-pagehref="${esc(dcPrint)}"
              ${dcTrack}>
              ${ico("qr")}
            </button>`
      : "";
    const rowHtml = (r) => {
      const st = normalizeQaStatus(r.qaStatus);
      const status = st === "A" ? "accept" : st === "R" ? "disposition" : "qa";
      const viewPath = r.returnPath || `/return/${r.qdId}`;
      const printPath = r.printPath || `${viewPath}/print`;
      const lotRaw = String(r.lotNo || "").trim();
      const partLabel = String(r.partNo || "").trim() || "—";
      const qty = Number(r.qty) || 0;
      const lotHtml = lotRaw
        ? perms.track
          ? `<a class="sf-inr__lot" href="${esc(sf.paths.lot(lotRaw))}">${esc(lotRaw)}</a>`
          : `<span class="sf-inr__lot">${esc(lotRaw)}</span>`
        : "";
      const next =
        String(r.nextStageName || "").trim() || (Number(r.nextStage) > 0 ? `Stage ${r.nextStage}` : "");
      const badge =
        st === "A"
          ? `<span class="sf-inr__pill sf-inr__pill--ok">${ico("check-circle", 16)}Accept${next ? ` · ${esc(next)}` : ""}</span>`
          : st === "R"
            ? `<span class="sf-inr__pill sf-inr__pill--bad">${ico("alert-circle", 16)}Disposition</span>`
            : `<span class="sf-inr__pill sf-inr__pill--qa">Pending QA</span>
               <button type="button" class="sf-inr__qa" data-complete-qa="${esc(r.qdId)}">Complete QA</button>`;
      const cardTrack = perms.track ? `data-qr-trackhref="${esc(viewPath)}"` : "";
      return `<div class="sf-inr__row" data-status="${status}">
        <div class="sf-inr__line">
          ${lotHtml || `<span class="sf-inr__lot sf-inr__lot--empty">No lot</span>`}
          <div class="sf-inr__side">
            <span class="sf-inr__qty">${qty} nos</span>
            <button type="button" class="sf-rec__trigger sf-rec__trigger--soft sf-inr__qrbtn" data-sf-qr aria-label="Show QR ${esc(r.qdId)}"
              data-qr-title="${esc(`QR ${r.qdId}`)}"
              data-qr-sub="${esc([lotRaw, partLabel].filter((s) => s && s !== "—").join(" · "))}"
              data-qr-caption="${esc(partLabel)}"
              data-qr-img="${esc(`/api/inward/return/${Number(r.qdId)}/qr.png`)}"
              data-qr-printhref="${esc(printPath)}"
              data-qr-pagehref="${esc(printPath)}"
              ${cardTrack}>
              ${ico("qr")}
            </button>
          </div>
        </div>
        <div class="sf-inr__line">
          <div class="sf-inr__id">
            <span class="sf-inr__part">${esc(partLabel)}</span>
            <span class="sf-inr__qr">QR ${esc(r.qdId)}</span>
          </div>
          <div class="sf-inr__side">${badge}</div>
        </div>
      </div>`;
    };
    const days = dayGroups.length
      ? dayGroups
          .map(([day, rows], i) => {
            const nos = rows.reduce((n, r) => n + (Number(r.qty) || 0), 0);
            const ids = rows.map((r) => esc(r.qdId)).join(",");
            return `<section class="sf-inr__day">
              <div class="sf-inr__day-h">
                <button type="button" class="sf-inr__day-title" data-in-day aria-expanded="${i === 0 ? "true" : "false"}" aria-controls="in-day-${i}">
                  ${ico("chevron-down", 16, "sf-inr__chev")}
                  ${ico("calendar", 16, "sf-inr__cal")}
                  ${esc(day)}
                  <span class="sf-inr__meta">· ${rows.length} QR${rows.length === 1 ? "" : "s"} · ${nos} nos</span>
                </button>
                <span class="sf-inr__day-acts">
                  <button type="button" class="sf-inr__icon" data-view-qrs="${ids}" aria-label="View QRs for ${esc(day)}">
                    ${ico("eye", 16)}
                  </button>
                  <button type="button" class="sf-inr__icon" data-print-qrs="${ids}" aria-label="Print QRs for ${esc(day)}">
                    ${ico("printer", 16)}
                  </button>
                </span>
              </div>
              <div class="sf-inr__rows" id="in-day-${i}"${i === 0 ? "" : " hidden"}>${rows.map(rowHtml).join("")}</div>
            </section>`;
          })
          .join("")
      : `<p class="sf-rec__empty">No inward receipts on this DC yet.</p>`;
    return `<div class="sf-rec sf-inr">
      <section class="sf-rec__hero" aria-label="Inward receipts">
        <div class="sf-rec__idrow">
          <div class="sf-rec__id">
            ${ico("inbox")}
            <h2>${esc(report.reportNo)}</h2>
          </div>
          <div class="sf-inr__tools">
            ${receive}
            ${dcQrBtn}
          </div>
        </div>
        <div class="sf-rec__supplier">
          <p>${ico("store", 16)}<span>${esc(report.supplierName || "—")}</span></p>
          ${plantRouteHtml(report)}
          <span class="sf-rec__status${statusCls}">${esc(stage.key === "partial" ? "Partial" : "Done")}</span>
        </div>
        <div class="sf-inr__balance"><span>Open balance</span><strong>${esc(openLabel)}</strong></div>
        <div class="sf-inr__filters" role="tablist" aria-label="Filter inwarded QRs by QA status">
          <button type="button" class="sf-inr__filter sf-inr__filter--all" data-in-qa-filter="all" aria-pressed="true">All · ${counts.all}</button>
          <button type="button" class="sf-inr__filter sf-inr__filter--qa" data-in-qa-filter="qa" aria-pressed="false">QA · ${counts.qa}</button>
          <button type="button" class="sf-inr__filter sf-inr__filter--ok" data-in-qa-filter="accept" aria-pressed="false">Accept · ${counts.accept}</button>
          <button type="button" class="sf-inr__filter sf-inr__filter--bad" data-in-qa-filter="disposition" aria-pressed="false">Disp · ${counts.disposition}</button>
        </div>
      </section>
      ${days}
    </div>`;
  }

  function renderPostedDc(report, receipts) {
    const stage = inwardPostedStage(report);
    const hasOpen = (report.lines || []).some((ln) => Number(ln.openQty) > 0);
    const openNos = (report.lines || []).reduce((n, ln) => n + (Number(ln.openQty) || 0), 0);
    const openKg = (report.lines || []).reduce((n, ln) => n + (Number(ln.openKg) || 0), 0);
    const statusCls = stage.key === "partial" ? "in-dc-status--partial" : "in-dc-status--done";
    const statusLabel = stage.key === "partial" ? "Partial" : "Done";

    const receiptRows = Array.isArray(receipts) ? receipts : [];
    lastPostedReport = report;
    lastPostedReceipts = receiptRows;

    const receiptRowHtml = (r) => {
      const st = normalizeQaStatus(r.qaStatus);
      const meta = QA_POSTED[st] || QA_POSTED.P;
      const statusLabel = partPipelineLabel(r);
      const viewPath = r.returnPath || `/return/${r.qdId}`;
      const printPath = r.printPath || `${viewPath}/print`;
      const lotRaw = String(r.lotNo || "").trim();
      const lotLabel = lotRaw || "—";
      const partLabel = String(r.partNo || "").trim() || "—";
      const qty = Number(r.qty) || 0;
      const kg = Number(r.kgQty) || 0;
      const lotHtml = lotRaw
        ? `<a class="in-qr-rail__lot" href="/lot/${esc(lotRaw)}">
            ${ico("tag", 16)}
            ${esc(lotRaw)}
          </a>`
        : `<span class="in-qr-rail__lot in-qr-rail__lot--empty">
            ${ico("tag", 16)}
            —
          </span>`;
      const completeBtn =
        st === "P"
          ? `<button type="button" class="in-qr-rail__complete" data-complete-qa="${esc(r.qdId)}">
              ${ico("clipboard", 16)}
              <span>Complete QA</span>
            </button>`
          : "";
      return `<div class="in-qr-rail ${meta.rail}" role="group" aria-label="${esc(lotLabel)} QR ${esc(r.qdId)} ${esc(partLabel)}">
        <div class="in-qr-rail__identity">
          ${lotHtml}
          <span class="in-qr-rail__id">
            ${ico("qr", 16)}
            QR ${esc(r.qdId)}
          </span>
          <span class="in-qr-rail__part">${esc(partLabel)}</span>
          <span class="in-qr-rail__qty">${qty} nos${kg ? ` · ${kg} kg` : ""}</span>
        </div>
        <div class="in-qr-rail__main">
          <span class="in-qr-rail__status">
            ${ico(meta.icon)}
            <span>${esc(statusLabel)}</span>
          </span>
          <div class="in-qr-rail__acts">
            ${window.SFUI.qrButton({
              title: `QA QR ${r.qdId}`,
              sub: [partLabel, lotRaw].filter(Boolean).join(" · "),
              img: `/api/inward/return/${Number(r.qdId)}/qr.png`,
              code: `QR ${r.qdId}`,
              printHref: printPath,
              pageHref: printPath,
              trackHref: viewPath,
            })}
          </div>
        </div>
        ${completeBtn}
      </div>`;
    };

    const dayMap = new Map();
    for (const r of receiptRows) {
      const day = String(r.date || "").trim() || "—";
      if (!dayMap.has(day)) dayMap.set(day, []);
      dayMap.get(day).push(r);
    }
    const dayGroups = [...dayMap.entries()].sort((a, b) => {
      const byDate = inwardDateSortKey(b[0]) - inwardDateSortKey(a[0]);
      if (byDate) return byDate;
      return String(b[0]).localeCompare(String(a[0]));
    });
    for (const [, rows] of dayGroups) {
      rows.sort((a, b) => (Number(a.qdId) || 0) - (Number(b.qdId) || 0));
    }

    const timelineHtml = dayGroups.length
      ? dayGroups
          .map(([day, rows], dayIdx) => {
            const nos = rows.reduce((n, r) => n + (Number(r.qty) || 0), 0);
            const qrN = rows.length;
            const dayIds = rows.map((r) => esc(r.qdId)).join(",");
            const dayQrActs =
              qrN > 0
                ? `<div class="in-day__qr-acts" role="group" aria-label="QRs for ${esc(day)}">
                    <button type="button" class="in-day__view-qrs" data-view-qrs="${dayIds}" title="View QRs for ${esc(day)}" aria-label="View QRs for ${esc(day)}">
                      ${ico("eye")}
                    </button>
                    <button type="button" class="in-day__print" data-print-qrs="${dayIds}" title="Print QRs for ${esc(day)}" aria-label="Print QRs for ${esc(day)}">
                      ${ico("printer")}
                    </button>
                  </div>`
                : "";
            const openAttr = dayIdx === 0 ? " open" : "";
            return `<details class="in-day"${openAttr}>
              <summary class="in-day__head">
                <div class="in-day__title">
                  ${ico("chevron-down", 16, "in-day__chevron")}
                  ${ico("calendar", 16)}
                  <strong>${esc(day)}</strong>
                  <span class="in-day__meta">${qrN} QR${qrN === 1 ? "" : "s"} · ${nos} nos</span>
                </div>
                ${dayQrActs}
              </summary>
              <div class="in-day__body">${rows.map(receiptRowHtml).join("")}</div>
            </details>`;
          })
          .join("")
      : `<p class="in-empty">No inward receipts on this DC yet.</p>`;

    const openLines = (report.lines || []).filter((ln) => Number(ln.openQty) > 0);

    const plantDc = isPlantDcReportNo(report.reportNo);
    const dcHubPath = plantDc ? report.path || report.dcPath || `/dc/${report.reportNo}` : "";
    const qaTally = { qaPending: 0, qaAccepted: 0, qaDisposed: 0 };
    for (const r of receiptRows) {
      const st = normalizeQaStatus(r.qaStatus);
      if (st === "A") qaTally.qaAccepted += 1;
      else if (st === "R") qaTally.qaDisposed += 1;
      else qaTally.qaPending += 1;
    }
    const itemsSummary = receiptRows.length
      ? postedQaTallyHtml(qaTally)
      : `<span class="in-dual-summary__none">No receipts yet</span>`;
    const receiveMore = hasOpen
      ? `<button type="button" class="out-icon-act out-icon-act--primary" id="in-receive-more" data-dc="${esc(report.reportNo)}">
          ${ico("inbox", 16)}
          <span>Receive more</span>
        </button>`
      : "";

    detailEl.classList.add("in-detail--posted");
    if (isPhone()) {
      detailEl.innerHTML = postedReceiptsPhone(report, receiptRows, dayGroups, openNos, openKg, hasOpen, stage);
    } else {
      const statusChip = `<span class="in-dc-status in-dc-status--chip ${statusCls}" aria-label="DC inward: ${esc(statusLabel)}">
        <span class="in-dc-status__dot" aria-hidden="true"></span>
        <span class="in-dc-status__label">${esc(statusLabel)}</span>
      </span>`;
      const trackIcon =
        plantDc && (window.SF_PERMS || {}).track && dcHubPath
          ? `<a class="in-posted-desk__track" href="${esc(dcHubPath)}" title="Track this DC" aria-label="Track this DC">
              ${ico("route")}
            </a>`
          : "";
      const route = plantRouteLabel(report);
      const openFacts =
        stage.key === "partial"
          ? `<div class="in-posted-desk__facts" aria-label="Still open">
              <div class="in-posted-desk__fact"><span>Open qty</span><strong>${openNos} nos</strong></div>
              <div class="in-posted-desk__fact"><span>Open weight</span><strong>${
                openKg ? `${Number(openKg.toFixed(3))} kg` : "—"
              }</strong></div>
              <div class="in-posted-desk__fact"><span>Open lines</span><strong>${openLines.length}</strong></div>
              <div class="in-posted-desk__fact"><span>Receipts</span><strong>${receiptRows.length}</strong></div>
            </div>`
          : `<div class="in-posted-desk__facts" aria-label="Receipt totals">
              <div class="in-posted-desk__fact"><span>Receipts</span><strong>${receiptRows.length}</strong></div>
              <div class="in-posted-desk__fact"><span>QA pending</span><strong>${qaTally.qaPending}</strong></div>
              <div class="in-posted-desk__fact"><span>Accepted</span><strong>${qaTally.qaAccepted}</strong></div>
              <div class="in-posted-desk__fact"><span>Disposition</span><strong>${qaTally.qaDisposed}</strong></div>
            </div>`;
      detailEl.innerHTML = `
      <div class="in-posted-detail in-posted-detail--desk">
        <div class="in-posted-desk">
          <header class="in-posted-desk__head">
            <div class="in-posted-desk__id">
              <div class="in-posted-desk__id-line">
                <span class="sf-kicker">Inward receipts</span>
                <span class="in-posted-desk__dot" aria-hidden="true">·</span>
                <h2 class="out-dc-id sf-mono">${esc(report.reportNo)}</h2>
              </div>
              ${report.supplierName ? `<p class="in-posted-desk__supplier">${esc(report.supplierName)}</p>` : ""}
              ${
                route
                  ? `<p class="in-posted-desk__route">${ico("pin", 16)}<span>${esc(route)}</span></p>`
                  : ""
              }
            </div>
            <div class="in-posted-desk__aside" role="group" aria-label="DC actions">
              ${statusChip}
              ${trackIcon}
              ${receiveMore}
            </div>
          </header>
          <div class="in-posted-desk__qa" aria-label="Items QA">
            <span class="in-posted-desk__qa-k">Items QA</span>
            ${itemsSummary}
          </div>
          ${openFacts}
          <section class="in-posted-desk__body">
            <h3 class="in-posted-desk__lots-h">Inwarded · ${receiptRows.length} QR${receiptRows.length === 1 ? "" : "s"}</h3>
            <div class="in-day-timeline">${timelineHtml}</div>
          </section>
        </div>
      </div>`;
    }

    detailEl.querySelector("#in-receive-more")?.addEventListener("click", () => {
      const rn = detailEl.querySelector("#in-receive-more")?.getAttribute("data-dc");
      if (rn) void openDc(rn);
    });
    detailEl.querySelectorAll("[data-view-qrs]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        viewReturnQrs(String(btn.getAttribute("data-view-qrs") || ""));
      });
    });
    detailEl.querySelectorAll("[data-print-qrs]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        printReturnQrs(String(btn.getAttribute("data-print-qrs") || ""));
      });
    });
    detailEl.querySelectorAll("[data-complete-qa]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qdId = Number(btn.getAttribute("data-complete-qa")) || 0;
        const receipt = receiptRows.find((r) => Number(r.qdId) === qdId);
        if (receipt) openCompleteQaSheet(receipt);
      });
    });
    detailEl.querySelectorAll("[data-in-day]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const panel = document.getElementById(btn.getAttribute("aria-controls") || "");
        if (!panel) return;
        const open = panel.hidden;
        panel.hidden = !open;
        btn.setAttribute("aria-expanded", open ? "true" : "false");
      });
    });
    detailEl.querySelectorAll("[data-in-qa-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const status = btn.getAttribute("data-in-qa-filter") || "all";
        detailEl.querySelectorAll("[data-in-qa-filter]").forEach((other) => {
          const on = other === btn;
          other.classList.toggle("is-on", on);
          other.setAttribute("aria-pressed", on ? "true" : "false");
        });
        detailEl.querySelectorAll(".sf-inr__row").forEach((row) => {
          row.hidden = status !== "all" && row.getAttribute("data-status") !== status;
        });
        detailEl.querySelectorAll(".sf-inr__day").forEach((day) => {
          day.hidden = ![...day.querySelectorAll(".sf-inr__row")].some((row) => !row.hidden);
        });
      });
    });
  }

  function continueToPostedQrs() {
    const q = new URLSearchParams(window.location.search);
    const raw = (q.get("qrs") || "").trim();
    if (!raw) return;
    q.delete("qrs");
    const search = q.toString();
    const postedUrl = `${window.location.pathname}${search ? `?${search}` : ""}`;
    window.history.replaceState(window.history.state, "", postedUrl);
    const ids = raw.split(",").map((s) => s.trim()).filter((id) => /^\d+$/.test(id));
    if (!ids.length) return;
    window.location.assign(`/return/print?ids=${ids.join(",")}`);
  }

  function parseReturnQrIds(csv) {
    return String(csv || "")
      .split(",")
      .map((s) => s.trim())
      .filter((id) => /^\d+$/.test(id));
  }

  function returnQrsPageUrl(ids, { print = false } = {}) {
    if (!ids.length) return "";
    const url = `/return/print?ids=${ids.join(",")}`;
    return print ? `${url}&print=1` : url;
  }

  function viewReturnQrs(csv) {
    const ids = parseReturnQrIds(csv);
    const url = returnQrsPageUrl(ids);
    if (!url) {
      setStatus("No QRs to show", true);
      return;
    }
    setStatus("");
    window.location.assign(url);
  }

  function printReturnQrs(csv) {
    const ids = parseReturnQrIds(csv);
    const url = returnQrsPageUrl(ids, { print: true });
    if (!url) {
      setStatus("No QRs to print", true);
      return;
    }
    setStatus("");
    // Prefer in-app print bridge (no full navigation) when available.
    if (window.SFUI?.printUrl) {
      window.SFUI.printUrl(url);
      return;
    }
    window.location.assign(url);
  }

  function setCompleteQa(status, opts = {}) {
    const next = status === "A" || status === "R" ? status : "";
    if (opts.toggle && activeCompleteQa === next) activeCompleteQa = "";
    else activeCompleteQa = next;
    qaSheetEl?.querySelectorAll(".in-qa-pill").forEach((pill) => {
      const on = pill.getAttribute("data-qa") === activeCompleteQa;
      pill.classList.toggle("is-on", on);
      pill.setAttribute("aria-pressed", on ? "true" : "false");
      const meta = QA_UI[pill.getAttribute("data-qa")];
      pill.classList.toggle(meta?.pill || "", on);
    });
    const stageWrap = document.getElementById("in-qa-sheet-stage-wrap");
    const remarksWrap = document.getElementById("in-qa-sheet-remarks-wrap");
    const stageEl = document.getElementById("in-qa-sheet-next-stage");
    const showStage = activeCompleteQa === "A";
    const showQaFields = activeCompleteQa === "A" || activeCompleteQa === "R";
    if (stageWrap) stageWrap.hidden = !showStage;
    if (remarksWrap) remarksWrap.hidden = !showQaFields;
    if (stageEl) {
      stageEl.disabled = !showStage;
      if (!showStage) stageEl.value = "";
    }
    setCompleteQaStatus("");
  }

  function setCompleteQaStatus(msg, focusEl) {
    const el = document.getElementById("in-qa-sheet-status");
    if (el) el.textContent = msg || "";
    qaSheetEl?.querySelectorAll(".in-sheet__field.is-invalid").forEach((f) => {
      f.classList.remove("is-invalid");
    });
    if (!msg) return;
    const field = focusEl?.closest?.(".in-sheet__field");
    if (field) field.classList.add("is-invalid");
    if (focusEl && typeof focusEl.focus === "function") {
      try {
        focusEl.focus({ preventScroll: false });
      } catch (err) {
        focusEl.focus();
      }
    }
  }

  function closeCompleteQaSheet() {
    if (!qaSheetEl || qaSheetEl.hidden) {
      activeQaReceipt = null;
      return;
    }
    window.SFNav?.overlay.close("in-qa-sheet");
    qaSheetEl.classList.add("is-closing");
    window.setTimeout(() => {
      qaSheetEl.hidden = true;
      qaSheetEl.classList.remove("is-closing");
      document.body.classList.remove("m-sheet-open");
      activeQaReceipt = null;
      activeCompleteQa = "";
      setCompleteQaStatus("");
    }, 160);
  }

  async function ensureOpStages() {
    if ((opStages || []).length) return;
    const rn = openReportNo || lastPostedReport?.reportNo;
    if (!rn) return;
    try {
      const dc = await ApiClient.getInwardDc(rn);
      opStages = Array.isArray(dc?.stages) ? dc.stages : [];
    } catch (err) {
      opStages = [];
    }
  }

  async function openCompleteQaSheet(receipt) {
    if (!qaSheetEl || !receipt) return;
    await ensureOpStages();
    activeQaReceipt = receipt;
    const partEl = document.getElementById("in-qa-sheet-part");
    const offeredEl = document.getElementById("in-qa-sheet-offered");
    const metaEl = document.getElementById("in-qa-sheet-meta");
    const stageEl = document.getElementById("in-qa-sheet-next-stage");
    const remarksEl = document.getElementById("in-qa-sheet-remarks");
    const qty = Number(receipt.offeredQty || receipt.qty) || 0;
    const kg = Number(receipt.kgQty) || 0;
    if (partEl) partEl.textContent = receipt.partNo || "—";
    if (offeredEl) offeredEl.textContent = `Offered ${qty} / ${kg} kg`;
    if (metaEl) {
      const bits = [`QR ${receipt.qdId}`];
      if (receipt.lotNo) bits.push(`Lot ${receipt.lotNo}`);
      metaEl.textContent = bits.join(" · ");
    }
    if (stageEl) stageEl.innerHTML = stageOptionsHtml("");
    if (remarksEl) remarksEl.value = "";
    const receivedWrap = document.getElementById("in-qa-sheet-received-wrap");
    const receivedQtyEl = document.getElementById("in-qa-sheet-received-qty");
    const receivedKgEl = document.getElementById("in-qa-sheet-received-kg");
    const internalQa = !!receipt.internal || String(receipt.supplierDcNo || receipt.reportNo || "").toUpperCase().startsWith("INT/");
    if (receivedWrap) receivedWrap.hidden = !internalQa;
    if (receivedQtyEl) {
      receivedQtyEl.value = String(qty);
      receivedQtyEl.max = String(qty);
    }
    if (receivedKgEl) receivedKgEl.value = String(kg);
    setCompleteQa("");
    qaSheetEl.hidden = false;
    document.body.classList.add("m-sheet-open");
    window.SFNav?.overlay.open("in-qa-sheet", () => closeCompleteQaSheet());
  }

  async function saveCompleteQa() {
    if (!activeQaReceipt || busy) return;
    const qdId = Number(activeQaReceipt.qdId) || 0;
    if (!qdId) {
      setCompleteQaStatus("Missing QR id");
      return;
    }
    if (activeCompleteQa !== "A" && activeCompleteQa !== "R") {
      setCompleteQaStatus("Select Accept or Disposition");
      return;
    }
    const stageEl = document.getElementById("in-qa-sheet-next-stage");
    const remarksEl = document.getElementById("in-qa-sheet-remarks");
    const nextStage = Number(stageEl?.value) || 0;
    const qaRemarks = String(remarksEl?.value || "").trim();
    if (activeCompleteQa === "A" && nextStage <= 0) {
      setCompleteQaStatus("Next Stage is required when Accept", stageEl);
      return;
    }
    if (!qaRemarks) {
      setCompleteQaStatus("QA remarks are required", remarksEl);
      return;
    }
    const payload = {
      qaStatus: activeCompleteQa,
      nextStage: activeCompleteQa === "A" ? nextStage : 0,
      qaRemarks,
    };
    const receivedWrap = document.getElementById("in-qa-sheet-received-wrap");
    if (receivedWrap && !receivedWrap.hidden) {
      const receivedQtyEl = document.getElementById("in-qa-sheet-received-qty");
      const receivedKgEl = document.getElementById("in-qa-sheet-received-kg");
      const receivedQtyRaw = String(receivedQtyEl?.value ?? "").trim();
      const receivedKgRaw = String(receivedKgEl?.value ?? "").trim();
      if (receivedQtyRaw === "" || receivedKgRaw === "") {
        setCompleteQaStatus("Enter received quantity in nos and kg", receivedQtyRaw === "" ? receivedQtyEl : receivedKgEl);
        return;
      }
      const receivedQty = Number(receivedQtyRaw);
      const receivedKg = Number(receivedKgRaw);
      const offered = Number(activeQaReceipt.offeredQty || activeQaReceipt.qty) || 0;
      if (!Number.isFinite(receivedQty) || receivedQty < 0 || !Number.isInteger(receivedQty)) {
        setCompleteQaStatus("Received quantity must be a whole number", receivedQtyEl);
        return;
      }
      if (receivedQty > offered) {
        setCompleteQaStatus(`Received quantity cannot exceed offered quantity (${offered})`, receivedQtyEl);
        return;
      }
      if (!Number.isFinite(receivedKg) || receivedKg < 0) {
        setCompleteQaStatus("Received kg cannot be negative", receivedKgEl);
        return;
      }
      payload.qaReceivedQty = receivedQty;
      payload.qaReceivedKg = receivedKg;
    }
    busy = true;
    setCompleteQaStatus("Saving QA…");
    try {
      await ApiClient.completeInwardQa(qdId, payload);
      closeCompleteQaSheet();
      setStatus(
        activeCompleteQa === "A" ? `QR ${qdId} accepted` : `QR ${qdId} sent to disposition`,
      );
      await refreshLists();
      if (openReportNo) await openPostedDc(openReportNo);
    } catch (err) {
      setCompleteQaStatus(err.message || "Could not save QA");
    } finally {
      busy = false;
    }
  }

  async function openPostedDc(reportNo) {
    const rn = normalizeDc(reportNo);
    if (!rn) {
      setStatus("DC number required", true);
      return;
    }
    if (/^INT\//i.test(rn) && !isInternal()) {
      await setKind("internal", { reload: false });
    } else if (/^DC\//i.test(rn) && isInternal()) {
      await setKind("supplier", { reload: false });
    }
    setStatus(`Loading ${rn}…`);
    try {
      if (!lastPosted.length) {
        await refreshLists();
      }
      const localReceipts = receiptsForReport(rn);
      const plantDc = isPlantDcReportNo(rn);
      const [report, apiReceipts, openLines] = await Promise.all([
        plantDc ? ApiClient.getOutwardDc(rn).catch(() => null) : Promise.resolve(null),
        plantDc ? ApiClient.getInwardDcReceipts(rn).catch(() => null) : Promise.resolve(null),
        plantDc ? ApiClient.getInwardDc(rn).catch(() => null) : Promise.resolve(null),
      ]);
      const receipts =
        Array.isArray(apiReceipts) && apiReceipts.length
          ? apiReceipts
          : localReceipts.length
            ? localReceipts
            : receiptsForReport(report?.reportNo || rn);
      const effectiveReport = report || postedReportStub(rn, receipts);
      if (!receipts.length && !(effectiveReport.lines || []).length) {
        setStatus("Could not open this receipt", true);
        return;
      }
      keepListScroll();
      openReportNo = effectiveReport.reportNo || rn;
      openDcPayload = null;
      setPostedQuery(openReportNo);
      if (Array.isArray(openLines?.stages) && openLines.stages.length) {
        opStages = openLines.stages;
      }
      if (listTab !== "posted") setListTab("posted");
      setDetailOpen(true);
      renderPostedDc(effectiveReport, receipts);
      renderPosted();
      setStatus("");
      if (isPhone()) {
        detailEl.scrollTop = 0;
        window.scrollTo(0, 0);
      }
      continueToPostedQrs();
    } catch (err) {
      if (!openReportNo) backToList();
      setStatus(err.message || "Could not open DC", true);
    }
  }

  /** A receipt with no DC number: its QA QR tracking page is the only place to show it. */
  function openPosted(qdId) {
    window.SFUI.go(`/return/${qdId}`);
  }

  /** A DC opens here; any other shop-floor code opens its tracking page. */
  function handleScan(raw) {
    const text = String(raw || "").trim();
    if (!text) return;
    setStatus("");
    window.ShopFloorScan.follow(text, "inward", {
      local: (parsed) => void openDc(parsed.reportNo),
      unknown: () => {
        const query = text.toLowerCase();
        const hits =
          listTab === "posted"
            ? filteredPostedDcs().filter((dc) => dcMatches(dc, query))
            : groupPendingByDc(lastPending).filter((dc) => dcMatches(dc, query));
        if (hits.length === 1 && hits[0].reportNo) {
          if (listTab === "posted") void openPostedDc(hits[0].reportNo);
          else void openDc(hits[0].reportNo);
        } else if (hits.length > 1) {
          setStatus("Pick one from the list.");
        } else {
          const pendingHits = groupPendingByDc(lastPending).filter((dc) => dcMatches(dc, query));
          const postedHits = filteredPostedDcs().filter((dc) => dcMatches(dc, query));
          if (!pendingHits.length && !postedHits.length) {
            if (queryEl) queryEl.value = "";
            renderPending();
            renderPosted();
            window.ShopFloorScan.globalSearch(text);
            return;
          }
          setStatus("Nothing on this tab. Check the other list.");
        }
      },
    });
  }

  function wireCamera() {
    document.getElementById("in-cam")?.addEventListener("click", async () => {
      try {
        const text = await window.ShopFloorScan.capture({ hint: "Hold a DC QR inside the frame" });
        if (text) handleScan(text);
      } catch (err) {
        setStatus(err.message || "Could not scan.", true);
      }
    });
  }

  const VIEW_KEY = "inward";

  function readView() {
    return {
      tab: listTab,
      range: listRange,
      date: dateEl.value || "",
      status: postedStatusFilter,
      needsQa: postedNeedsQaOnly,
      query: queryEl?.value || "",
      scroll: openReportNo ? listScroll : window.SFNav?.view.readScroll(listScrollEls()) || null,
    };
  }

  function boot() {
    if (window.ShopFloorScan && typeof window.ShopFloorScan.wireMachineDprTab === "function") {
      void window.ShopFloorScan.wireMachineDprTab();
    }
    // Tab, range, date, filters, search text and scroll survive leaving and coming back.
    const saved = window.SFNav?.view.load(VIEW_KEY) || null;
    dateFilter = saved?.date || todayIso();
    dateEl.value = dateFilter;
    setRange(saved?.range || "month");
    let savedKind = "supplier";
    try {
      savedKind = localStorage.getItem(KIND_KEY) || "supplier";
    } catch (_) {
      savedKind = "supplier";
    }
    kind = savedKind === "internal" ? "internal" : "supplier";
    applyKindUi();
    document.querySelectorAll(".in-kind-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        void setKind(btn.getAttribute("data-kind") || "supplier");
      });
    });
    if (saved?.status) postedStatusFilter = saved.status;
    postedNeedsQaOnly = !!saved?.needsQa;
    if (queryEl && saved?.query) queryEl.value = saved.query;
    listScroll = saved?.scroll || null;
    setListTab(saved?.tab === "posted" ? "posted" : "pending");
    window.SFNav?.view.autosave(VIEW_KEY, readView);

    dateEl.addEventListener("change", () => {
      dateFilter = dateEl.value || todayIso();
      void refreshLists();
    });
    rangeDayBtn.addEventListener("click", () => {
      setRange("day");
      void refreshLists();
    });
    rangeMonthBtn.addEventListener("click", () => {
      setRange("month");
      void refreshLists();
    });
    listTabPending.addEventListener("click", () => setListTab("pending"));
    listTabPosted.addEventListener("click", () => setListTab("posted"));
    statusFilterEl?.addEventListener("click", (ev) => {
      if (ev.target.closest("#in-qa-filter")) {
        postedNeedsQaOnly = !postedNeedsQaOnly;
        renderPosted();
        return;
      }
      const btn = ev.target.closest("[data-status-filter]");
      if (!btn) return;
      setPostedStatusFilter(btn.getAttribute("data-status-filter"));
    });
    backBtn?.addEventListener("click", () => closeDetail());

    pendingEl.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-dc]");
      if (!btn) return;
      void openDc(btn.getAttribute("data-dc"));
    });
    postedEl.addEventListener("click", (ev) => {
      const dcBtn = ev.target.closest("[data-dc]");
      if (dcBtn) {
        void openPostedDc(dcBtn.getAttribute("data-dc"));
        return;
      }
      const qdBtn = ev.target.closest("[data-qd]");
      if (qdBtn) openPosted(qdBtn.getAttribute("data-qd"));
    });

    // Typing narrows the lists; Enter looks the text up as a code.
    document.getElementById("in-scan")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      handleScan(queryEl.value);
    });
    queryEl?.addEventListener("input", () => {
      setStatus("");
      renderPending();
      renderPosted();
    });

    window.addEventListener("resize", () => {
      if (openReportNo) setDetailOpen(true);
      else setDetailOpen(false);
      if (listTab === "posted") syncStatusFilterPill(false);
    });

    wireCamera();

    document.getElementById("in-part-sheet-backdrop")?.addEventListener("click", () => closePartSheet());
    document.getElementById("in-part-sheet-close")?.addEventListener("click", () => closePartSheet());
    document.getElementById("in-part-sheet-cancel")?.addEventListener("click", () => closePartSheet());
    document.getElementById("in-part-sheet-save")?.addEventListener("click", () => savePartSheet());
    const onSheetReportChange = async (ev) => {
      await onPartReportPick(ev.target);
      refreshSheetReportLabel(Number(ev.target?.dataset?.compId || 0));
    };
    document.getElementById("in-sheet-supplier-report")?.addEventListener("change", onSheetReportChange);
    document.getElementById("in-sheet-supplier-camera")?.addEventListener("change", onSheetReportChange);
    partSheetEl?.querySelectorAll(".in-qa-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        setSheetQa(pill.getAttribute("data-qa") || "", { toggle: true });
      });
    });
    partSheetEl?.addEventListener("input", (ev) => {
      if (!(ev.target instanceof HTMLElement)) return;
      if (!ev.target.closest(".in-sheet__field")) return;
      if (document.getElementById("in-sheet-status")?.textContent) setSheetStatus("");
    });
    partSheetEl?.addEventListener("change", (ev) => {
      if (!(ev.target instanceof HTMLElement)) return;
      if (!ev.target.closest(".in-sheet__field")) return;
      if (document.getElementById("in-sheet-status")?.textContent) setSheetStatus("");
    });

    document.getElementById("in-qa-sheet-backdrop")?.addEventListener("click", () => closeCompleteQaSheet());
    document.getElementById("in-qa-sheet-close")?.addEventListener("click", () => closeCompleteQaSheet());
    document.getElementById("in-qa-sheet-cancel")?.addEventListener("click", () => closeCompleteQaSheet());
    document.getElementById("in-qa-sheet-save")?.addEventListener("click", () => {
      void saveCompleteQa();
    });
    qaSheetEl?.querySelectorAll(".in-qa-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        setCompleteQa(pill.getAttribute("data-qa") || "", { toggle: true });
      });
    });
    qaSheetEl?.addEventListener("input", (ev) => {
      if (!(ev.target instanceof HTMLElement)) return;
      if (!ev.target.closest(".in-sheet__field")) return;
      if (document.getElementById("in-qa-sheet-status")?.textContent) setCompleteQaStatus("");
    });
    qaSheetEl?.addEventListener("change", (ev) => {
      if (!(ev.target instanceof HTMLElement)) return;
      if (!ev.target.closest(".in-sheet__field")) return;
      if (document.getElementById("in-qa-sheet-status")?.textContent) setCompleteQaStatus("");
    });

    // Back and Forward walk between the list and the open DC.
    const openItem = (p) => {
      if (p.posted) void openPostedDc(p.posted);
      else if (p.dc) void openDc(p.dc);
    };
    const start = window.SFNav
      ? window.SFNav.item.init({ keys: ["dc", "posted"], open: openItem, close: backToList })
      : null;
    const posted = start?.posted || null;
    const dc = posted ? null : start?.dc || null;
    const bootNo = String(posted || dc || "");
    if (/^INT\//i.test(bootNo)) kind = "internal";
    else if (/^DC\//i.test(bootNo)) kind = "supplier";
    applyKindUi();
    // Opening straight onto a DC: show its shell at once (no list flash).
    if (posted || dc) {
      setListTab(posted ? "posted" : "pending");
      setDetailOpen(true);
      detailEl.classList.toggle("in-detail--posted", !!posted);
      detailEl.innerHTML = window.SFUI.stateHtml("loading", "", "Loading DC…");
    } else {
      detailEl.innerHTML = `<div class="in-detail-placeholder sf-desk-empty">${ico("inbox", 40)}<strong>No DC selected</strong><span>Scan a DC report QR or pick a pending DC.</span></div>`;
    }
    // Legacy post redirect used ?posted=&qrs= — jump to print without loading both lists + DC.
    const bootQrs = (new URLSearchParams(window.location.search).get("qrs") || "").trim();
    if (bootQrs && parseReturnQrIds(bootQrs).length) {
      continueToPostedQrs();
      return;
    }
    void refreshLists().then(() => {
      if (posted) void openPostedDc(posted);
      else if (dc) void openDc(dc);
      else restoreListScroll();
    });
  }

  // Returning with Back to a page the browser kept in memory (for example from a QR print
  // page): what is on screen may be out of date, so load it again.
  window.addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    // `busy` is still set only when the page was left right after posting a receipt.
    const justPosted = busy;
    busy = false;
    const rn = openReportNo;
    if (rn && detailEl.classList.contains("in-detail--posted")) void openPostedDc(rn);
    else if (rn && justPosted) void openDc(rn);
    else void refreshLists(); // a half-filled receive form is left exactly as it was
  });

  boot();
  return { openDc, openPostedDc, refreshLists };
})();
