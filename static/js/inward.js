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
  let activePartCard = null;
  let activeSheetQa = "";
  let activeQaReceipt = null;
  let activeCompleteQa = "";
  let lastPostedReport = null;
  let lastPostedReceipts = [];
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

  function replaceInwardQuery(mutate) {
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

  function clearDcQuery() {
    replaceInwardQuery((params) => {
      params.delete("dc");
    });
  }

  function clearPostedQuery() {
    replaceInwardQuery((params) => {
      params.delete("posted");
    });
  }

  function setPostedQuery(reportNo) {
    const rn = String(reportNo || "").trim();
    replaceInwardQuery((params) => {
      params.delete("dc");
      if (rn) params.set("posted", rn);
      else params.delete("posted");
    });
  }

  /** Read ?dc= once, then strip it so Back + refresh stay on the list. */
  function consumeDcQuery() {
    try {
      const params = new URLSearchParams(window.location.search || "");
      const dc = String(params.get("dc") || "").trim();
      if (!dc) return null;
      params.delete("dc");
      const qs = params.toString();
      const next = window.location.pathname + (qs ? `?${qs}` : "") + (window.location.hash || "");
      window.history.replaceState({}, "", next);
      return dc;
    } catch (err) {
      return null;
    }
  }

  /** Keep ?posted= in the URL so returning from /dc/... reopens this card. */
  function readPostedQuery() {
    try {
      return String(new URLSearchParams(window.location.search || "").get("posted") || "").trim() || null;
    } catch (err) {
      return null;
    }
  }

  function backToList() {
    closePartSheet(true);
    openReportNo = "";
    openDcPayload = null;
    clearDcQuery();
    clearPostedQuery();
    detailEl.classList.remove("in-detail--posted");
    setDetailOpen(false);
    detailEl.innerHTML = `<p class="in-detail-placeholder">Scan a DC report QR or pick a pending DC.</p>`;
    renderPending();
    renderPosted();
    setStatus("");
  }

  const QA_UI = {
    A: {
      label: "Accept",
      icon: "check_circle",
      erp: "A",
      badge: "in-part__qa-badge--accepted",
      pill: "in-qa-pill--accepted",
    },
    R: {
      label: "Disposition",
      icon: "assignment_late",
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
      icon: "hourglass_top",
      rail: "in-qr-rail--pending",
    },
    A: {
      key: "accepted",
      label: "Inwarded · Accept",
      short: "Accept",
      icon: "check_circle",
      rail: "in-qr-rail--accepted",
    },
    R: {
      key: "disposed",
      label: "Inwarded · Disposition",
      short: "Disposition",
      icon: "assignment_late",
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

  function fmtRecvChip(nos, kg) {
    return `Recv ${Number(nos) || 0} / ${Number(kg) || 0} kg`;
  }

  function cardEntry(card) {
    return {
      recvNos: Number(card.dataset.recvNos || 0) || 0,
      recvKg: Number(card.dataset.recvKg || 0) || 0,
      scrapNos: Number(card.dataset.scrapNos || 0) || 0,
      scrapKg: Number(card.dataset.scrapKg || 0) || 0,
      remarks: card.dataset.remarks || "",
      qa: card.dataset.qa || "",
      qaRemarks: card.dataset.qaRemarks || "",
      nextStage: Number(card.dataset.nextStage || 0) || 0,
      openNos: Number(card.dataset.openNos || 0) || 0,
      openKg: Number(card.dataset.openKg || 0) || 0,
      filled: card.dataset.filled === "1",
    };
  }

  function syncPartRowVisual(card) {
    const on = !!card.querySelector(".in-part__check")?.checked;
    const entry = cardEntry(card);
    card.classList.toggle("is-on", on);
    card.classList.toggle("is-filled", !!entry.filled);
    card.classList.toggle("is-idle", !on);
    if (on) card.classList.remove("is-nudge");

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
        qaBadge.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${meta.icon}</span><span>${esc(meta.label)}</span>`;
      } else {
        qaBadge.hidden = true;
        qaBadge.innerHTML = "";
        qaBadge.className = "in-part__qa-badge";
      }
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
    const fillLabel = document.getElementById("in-sheet-fill-label");
    const stageEl = document.getElementById("in-sheet-next-stage");

    if (partEl) partEl.textContent = partNo;
    if (openEl) openEl.textContent = fmtOpenChip(entry.openNos, entry.openKg);
    if (lotEl) lotEl.textContent = lotMeta;
    if (processEl) {
      processEl.textContent = processBits;
      processEl.hidden = !processBits;
    }
    if (fillLabel) fillLabel.textContent = `Fill ${entry.openNos} / ${entry.openKg} kg`;
    if (stageEl) stageEl.innerHTML = stageOptionsHtml(entry.nextStage || "");

    const recvNos = entry.filled ? entry.recvNos : entry.openNos;
    const recvKg = entry.filled ? entry.recvKg : entry.openKg;
    document.getElementById("in-sheet-recv-nos").value = String(recvNos);
    document.getElementById("in-sheet-recv-kg").value = String(recvKg);
    document.getElementById("in-sheet-scrap-nos").value = String(entry.scrapNos);
    document.getElementById("in-sheet-scrap-kg").value = String(entry.scrapKg);
    document.getElementById("in-sheet-remarks").value = entry.remarks;
    document.getElementById("in-sheet-qa-remarks").value = entry.qaRemarks;
    setSheetQa(entry.qa === "A" || entry.qa === "R" ? entry.qa : "");
    if (activeSheetQa === "A" && stageEl && !stageEl.value && (opStages || []).length === 1) {
      stageEl.value = String(opStages[0].id || "");
    }

    partSheetEl.hidden = false;
    document.body.classList.add("m-sheet-open");
    window.setTimeout(() => document.getElementById("in-sheet-recv-nos")?.focus(), 40);
  }

  function savePartSheet() {
    if (!activePartCard) return;
    const card = activePartCard;
    if (!card.querySelector(".in-part__check")?.checked) {
      setSheetStatus("Tick a part before saving");
      setStatus("Tick a part before saving", true);
      return;
    }
    const recvNosEl = document.getElementById("in-sheet-recv-nos");
    const scrapNosEl = document.getElementById("in-sheet-scrap-nos");
    const stageEl = document.getElementById("in-sheet-next-stage");
    const qaRemarksEl = document.getElementById("in-sheet-qa-remarks");
    const recvNos = Number(recvNosEl?.value || 0) || 0;
    const recvKg = Number(document.getElementById("in-sheet-recv-kg")?.value || 0) || 0;
    const scrapNos = Number(scrapNosEl?.value || 0) || 0;
    const scrapKg = Number(document.getElementById("in-sheet-scrap-kg")?.value || 0) || 0;
    const remarks = document.getElementById("in-sheet-remarks")?.value || "";
    const qaRemarks = qaRemarksEl?.value || "";
    const nextStage = Number(stageEl?.value || 0) || 0;

    if (recvNos <= 0 && scrapNos <= 0) {
      setSheetStatus("Enter receive or scrap qty", recvNosEl || scrapNosEl);
      return;
    }
    if (activeSheetQa === "A" && !nextStage) {
      setSheetStatus("Pick Next Stage when QA is Accept", stageEl);
      return;
    }
    if ((activeSheetQa === "A" || activeSheetQa === "R") && !(qaRemarks || "").trim()) {
      setSheetStatus("QA remarks are required when QA status is set", qaRemarksEl);
      return;
    }

    card.dataset.recvNos = String(recvNos);
    card.dataset.recvKg = String(recvKg);
    card.dataset.scrapNos = String(scrapNos);
    card.dataset.scrapKg = String(scrapKg);
    card.dataset.remarks = remarks;
    card.dataset.qa = activeSheetQa;
    card.dataset.qaRemarks = activeSheetQa ? qaRemarks : "";
    card.dataset.nextStage = activeSheetQa === "A" ? String(nextStage) : "0";
    card.dataset.filled = "1";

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
        icon: "move_to_inbox",
        index: 3,
      };
    }
    return {
      key: "received",
      label: "Inwarded",
      icon: "move_to_inbox",
      index: 3,
    };
  }

  function receiptsForReport(reportNo) {
    const rn = String(reportNo || "").trim();
    if (!rn) return [];
    return (lastPosted || []).filter((r) => String(r.reportNo || "").trim() === rn);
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

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]),
    );
  }

  function listParams() {
    const params = { date: dateFilter || todayIso() };
    if (listRange === "month") params.range = "month";
    return params;
  }

  function normalizeDc(raw) {
    const parsed = window.ShopFloorScan?.parse(raw);
    if (parsed?.kind === "dc") return parsed.reportNo;
    const text = String(raw || "").trim();
    if (/^DC\/\d+\/\d{2}-\d{2}\/\d+$/i.test(text)) {
      const p = text.split("/");
      return `DC/${p[1]}/${p[2]}/${p[3]}`;
    }
    return text;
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
      const key = String(r.reportNo || "").trim() || `QD-${r.qdId}`;
      let g = map.get(key);
      if (!g) {
        g = {
          reportNo: String(r.reportNo || "").trim(),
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
        <span class="material-symbols-outlined" aria-hidden="true">timelapse</span>
        Partial
      </span>`;
    }
    return `<span class="in-pick__chip in-pick__chip--status in-pick__chip--full">
      <span class="material-symbols-outlined" aria-hidden="true">task_alt</span>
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
            <span class="material-symbols-outlined in-pick__ico" aria-hidden="true">move_to_inbox</span>
            <span class="in-pick__id">${esc(dc.reportNo)}</span>
          </strong>
          ${topEnd}
        </span>
        <span class="in-pick__supplier">
          <span class="material-symbols-outlined" aria-hidden="true">storefront</span>
          <span class="in-pick__supplier-text">${esc(dc.supplierName)}</span>
        </span>
        <span class="in-pick__meta">
          <span class="in-pick__chip in-pick__chip--parts">
            <span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>
            ${esc(parts)}
          </span>
          <span class="in-pick__chip in-pick__chip--wt">
            <span class="material-symbols-outlined" aria-hidden="true">scale</span>
            ${esc(dc.openQty)} nos / ${esc(dc.openKg)} kg
          </span>
        </span>
      </span>
      <span class="in-pick__chev" aria-hidden="true">
        <span class="material-symbols-outlined">chevron_right</span>
      </span>
    </button>`;
  }

  function postedQaTallyHtml(dc) {
    const bits = [];
    if (dc.qaPending > 0) {
      bits.push(`<span class="in-pick__qa in-pick__qa--pending">
        <span class="material-symbols-outlined" aria-hidden="true">hourglass_top</span>
        ${dc.qaPending} QA
      </span>`);
    }
    if (dc.qaAccepted > 0) {
      bits.push(`<span class="in-pick__qa in-pick__qa--ok">
        <span class="material-symbols-outlined" aria-hidden="true">check_circle</span>
        ${dc.qaAccepted} Accept
      </span>`);
    }
    if (dc.qaDisposed > 0) {
      bits.push(`<span class="in-pick__qa in-pick__qa--disposed">
        <span class="material-symbols-outlined" aria-hidden="true">assignment_late</span>
        ${dc.qaDisposed} Disposition
      </span>`);
    }
    if (!bits.length) return "";
    return `<span class="in-pick__qa-row">${bits.join("")}</span>`;
  }

  function postedCardHtml(dc) {
    const parts = dc.parts === 1 ? "1 part" : `${dc.parts} parts`;
    const on = dc.reportNo && dc.reportNo === openReportNo ? " is-on" : "";
    const partial = dc.inwardStatus === "partial" || Number(dc.dcOpenQty) > 0;
    // Rail / icon follow DC inward only — never Needs QA.
    const edgeCls = partial ? " in-pick--partial" : " in-pick--done";
    const titleIco = partial ? "timelapse" : "task_alt";
    const dcAttr = dc.reportNo
      ? `data-dc="${esc(dc.reportNo)}"`
      : `data-qd="${esc(dc.firstQdId)}"`;
    return `<button type="button" class="in-pick in-pick--posted${edgeCls}${on}" ${dcAttr}${
      on ? ' aria-current="true"' : ""
    }>
      <span class="in-pick__body">
        <span class="in-pick__top">
          <strong class="in-pick__title">
            <span class="material-symbols-outlined in-pick__ico" aria-hidden="true">${titleIco}</span>
            <span class="in-pick__id">${esc(dc.reportNo || `QR ${dc.firstQdId}`)}</span>
          </strong>
          <span class="in-pick__top-end">
            ${postedStatusChip(dc)}
            <span class="in-pick__date">${esc(dc.date)}</span>
          </span>
        </span>
        <span class="in-pick__supplier">
          <span class="material-symbols-outlined" aria-hidden="true">storefront</span>
          <span class="in-pick__supplier-text">${esc(dc.supplierName)}</span>
        </span>
        <span class="in-pick__meta">
          <span class="in-pick__chip in-pick__chip--parts">
            <span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>
            ${esc(parts)}
          </span>
          <span class="in-pick__chip in-pick__chip--wt-ok">
            <span class="material-symbols-outlined" aria-hidden="true">scale</span>
            ${esc(dc.qty)} nos / ${esc(dc.kg)} kg
          </span>
        </span>
        ${postedQaTallyHtml(dc)}
      </span>
      <span class="in-pick__trail" aria-hidden="true">
        <span class="material-symbols-outlined in-pick__qr-affordance">qr_code_2</span>
        <span class="material-symbols-outlined">chevron_right</span>
      </span>
    </button>`;
  }

  function renderPending() {
    const dcs = groupPendingByDc(lastPending);
    if (!dcs.length) {
      pendingEl.innerHTML = `<p class="in-empty">No open dispatched DCs for this range.</p>`;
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
    const dcs = filteredPostedDcs();
    const all = groupPostedByDc(lastPosted);
    updateStatusFilterUi();
    if (!all.length) {
      postedEl.innerHTML = `<p class="in-empty">No inward receipts for this range.</p>`;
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
      if (receiveQty === 0 && scrapQty === 0) return;
      const qaStatus = entry.qa === "A" || entry.qa === "R" ? entry.qa : "P";
      lines.push({
        cdId: Number(card.getAttribute("data-cd")) || 0,
        receiveQty,
        receiveKg: entry.recvKg,
        sfQty: 0,
        sfKg: 0,
        scrapQty,
        scrapKg: entry.scrapKg,
        // On-the-spot QA: accepted qty = receive qty (no separate QA qty entry).
        qaReceivedQty: receiveQty,
        qaReceivedKg: entry.recvKg,
        qaStatus,
        nextStage: qaStatus === "A" ? entry.nextStage : 0,
        remarks: entry.remarks,
        qaRemarks: qaStatus === "P" ? "" : entry.qaRemarks,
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
              <span class="material-symbols-outlined" aria-hidden="true">check_circle</span>
              Inwarded ${esc(result.count || receipts.length)} part(s)
            </h1>
            <span class="in-badge in-badge--done">
              <span class="material-symbols-outlined" aria-hidden="true">task_alt</span>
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
        syncPartRowVisual(card);
        recalcTotals();
        applyPartFilters();
        if (check.checked) openPartSheet(card);
        else if (activePartCard === card) closePartSheet(true);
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

    const fileEl = document.getElementById("in-supplier-report");
    const fileNameEl = document.getElementById("in-supplier-report-name");
    fileEl?.addEventListener("change", () => {
      const f = fileEl.files && fileEl.files[0];
      if (fileNameEl) fileNameEl.textContent = f ? f.name : "No file chosen";
      if (f && f.size > 1024 * 1024) {
        setStatus("Supplier report must be 1 MB or smaller", true);
        fileEl.value = "";
        if (fileNameEl) fileNameEl.textContent = "No file chosen";
      }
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
      const lines = collectBatchLines(form);
      if (!lines.length) {
        setStatus("Open a part, save receive + QA, then post", true);
        return;
      }
      for (const ln of lines) {
        if (ln.receiveQty <= 0) continue;
        if (ln.qaStatus === "A" && !ln.nextStage) {
          setStatus("Pick Next Stage when QA is Accept", true);
          return;
        }
        if ((ln.qaStatus === "A" || ln.qaStatus === "R") && !(ln.qaRemarks || "").trim()) {
          setStatus("QA remarks are required when QA status is set", true);
          return;
        }
      }
      const file = fileEl?.files && fileEl.files[0];
      if (!file) {
        setStatus("Attach the supplier report for this DC", true);
        return;
      }
      const body = new FormData();
      body.append("date", document.getElementById("in-recv-date")?.value || todayIso());
      body.append("lines", JSON.stringify(lines));
      body.append("supplierReport", file, file.name);

      busy = true;
      const btn = document.getElementById("in-submit");
      if (btn) btn.disabled = true;
      setStatus(`Booking ${lines.length} receipt(s)…`);
      try {
        const result = await ApiClient.receiveInwardBatch(body);
        setStatus(`Inwarded ${result.count || lines.length} part(s)`);
        await refreshLists();
        const receipts = Array.isArray(result.receipts) ? result.receipts : [];
        if (receipts.length === 1 && receipts[0].printPath) {
          window.location.assign(`${receipts[0].printPath}?print=1`);
          return;
        }
        busy = false;
        showBatchResult(result);
      } catch (err) {
        setStatus(err.message || "Receive failed", true);
        busy = false;
        if (btn) btn.disabled = false;
      }
    });

    recalcTotals();
  }

  function partRowHtml(ln) {
    const openQty = Number(ln.openQty) || 0;
    const openKg = Number(ln.openKg) || 0;
    const processBits = [ln.process, ln.partName].filter(Boolean).join(" · ");
    const lotMeta = `${ln.lotNo || ""} · Sent ${ln.sentQty || 0} / Recv ${ln.receivedQty || 0}`;
    return `<fieldset class="in-part is-idle" data-cd="${esc(ln.cdId)}" data-search="${esc(partSearchHay(ln))}"
      data-part-no="${esc(ln.partNo)}" data-lot-meta="${esc(lotMeta)}" data-process="${esc(processBits)}"
      data-open-nos="${esc(openQty)}" data-open-kg="${esc(openKg)}"
      data-recv-nos="0" data-recv-kg="0" data-scrap-nos="0" data-scrap-kg="0"
      data-remarks="" data-qa="" data-qa-remarks="" data-next-stage="0" data-filled="0">
      <div class="in-part__head">
        <label class="in-part__check-wrap" title="Tick to include this part">
          <input class="in-part__check" type="checkbox" aria-label="Include ${esc(ln.partNo)}" />
          <span class="in-part__check-ui" aria-hidden="true">
            <span class="material-symbols-outlined">check</span>
          </span>
          <span class="in-part__check-hint" aria-hidden="true">Tick</span>
        </label>
        <button type="button" class="in-part__toggle" data-open-part aria-disabled="true" title="Tick the checkbox to include this part">
          <span class="in-part__code-row">
            <span class="in-part__code">${esc(ln.partNo)}</span>
            <span class="in-part__qty-badge">${esc(fmtOpenChip(openQty, openKg))}</span>
            <span class="in-part__qa-badge" hidden></span>
          </span>
          <p class="in-part__sub">${esc(lotMeta)}</p>
        </button>
        <span class="in-part__edit-cue" hidden aria-hidden="true">
          <span class="material-symbols-outlined">edit</span>
        </span>
      </div>
    </fieldset>`;
  }

  function renderDcDetail(dc) {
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
                  <span class="material-symbols-outlined" aria-hidden="true">move_to_inbox</span>
                  ${esc(dc.reportNo)}
                </h1>
                <span class="in-badge in-badge--done">
                  <span class="material-symbols-outlined" aria-hidden="true">check_circle</span>
                  Received
                </span>
              </div>
              <div class="in-summary__meta">
                <span class="in-summary__meta-item in-summary__meta-item--date">
                  <span class="material-symbols-outlined" aria-hidden="true">calendar_today</span>
                  ${esc(dc.date)}
                </span>
                <span class="in-summary__meta-item in-summary__meta-item--supplier">
                  <span class="material-symbols-outlined" aria-hidden="true">storefront</span>
                  ${esc(dc.supplierName)}
                </span>
              </div>
            </div>
            <a class="in-print-btn" href="/dc/${esc(dc.reportNo)}/print">
              <span class="material-symbols-outlined" aria-hidden="true">print</span>
              <span>DC print</span>
            </a>
          </div>
        </section>
        <p class="in-empty">This DC is fully received. Open Posted for return QRs.</p>
        ${closedHtml}`;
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
                  <span class="material-symbols-outlined" aria-hidden="true">move_to_inbox</span>
                  ${esc(dc.reportNo)}
                </h1>
                <span class="in-badge in-badge--pending">
                  <span class="material-symbols-outlined" aria-hidden="true">hourglass_top</span>
                  Pending
                </span>
              </div>
              <div class="in-summary__meta">
                <span class="in-summary__meta-item in-summary__meta-item--date">
                  <span class="material-symbols-outlined" aria-hidden="true">calendar_today</span>
                  ${esc(dc.date)}
                </span>
                <span class="in-summary__meta-item in-summary__meta-item--supplier">
                  <span class="material-symbols-outlined" aria-hidden="true">storefront</span>
                  ${esc(dc.supplierName)}
                </span>
              </div>
            </div>
            <a class="in-print-btn" href="/dc/${esc(dc.reportNo)}/print">
              <span class="material-symbols-outlined" aria-hidden="true">print</span>
              <span>DC print</span>
            </a>
          </div>
        </section>

        <section class="in-shared">
          <div>
            <label class="in-field-label" for="in-recv-date">
              <span class="material-symbols-outlined" aria-hidden="true">event</span>
              <span>Receive date</span>
            </label>
            <div class="in-date-ctrl">
              <span class="material-symbols-outlined" aria-hidden="true">calendar_today</span>
              <input id="in-recv-date" name="date" type="date" value="${esc(todayIso())}" required />
            </div>
          </div>
          <div>
            <span class="in-field-label">
              <span class="material-symbols-outlined" aria-hidden="true">upload_file</span>
              <span>Supplier report</span>
            </span>
            <label class="in-file-pick" for="in-supplier-report">
              <span class="in-file-pick__cta">
                <span class="material-symbols-outlined" aria-hidden="true">attach_file</span>
                <span>Choose File</span>
              </span>
              <span id="in-supplier-report-name" class="in-file-pick__name">No file chosen</span>
              <input id="in-supplier-report" name="supplierReport" type="file" accept=".pdf,.jpg,.jpeg,.png,.doc,.docx,.xls,.xlsx,image/*,application/pdf" required />
            </label>
          </div>
        </section>

        <section class="in-parts-block">
          <div class="in-parts-head">
            <h2 class="in-parts-head__title">
              <span class="material-symbols-outlined" aria-hidden="true">checklist</span>
              Parts — tick to include
            </h2>
            <button type="button" id="in-filter-selected" class="in-filter-selected">
              <span class="material-symbols-outlined" aria-hidden="true">filter_list</span>
              <span id="in-selected-badge" class="tabular-nums">0 / ${openLines.length} selected</span>
            </button>
          </div>
          <div class="in-part-search">
            <span class="material-symbols-outlined" aria-hidden="true">search</span>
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
              <span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>
              <span>Recv qty <strong id="in-total-nos">0 nos</strong></span>
            </div>
            <div class="in-foot__line">
              <span class="material-symbols-outlined" aria-hidden="true">scale</span>
              <span>Total wt <strong id="in-total-kg">0 kg</strong></span>
            </div>
          </div>
          <button type="submit" class="in-submit" id="in-submit">
            <span class="material-symbols-outlined" aria-hidden="true">check_circle</span>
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
    setStatus(`Loading ${rn}…`);
    try {
      const dc = await ApiClient.getInwardDc(rn);
      openReportNo = dc.reportNo || rn;
      clearPostedQuery();
      queryEl.value = openReportNo;
      setListTab("pending");
      renderDcDetail(dc);
      setStatus("");
      await refreshLists();
    } catch (err) {
      setStatus(err.message || "DC not found", true);
    }
  }

  function inwardDateSortKey(disp) {
    const m = String(disp || "").trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (!m) return 0;
    return Number(`${m[3]}${m[2]}${m[1]}`);
  }

  function renderPostedDc(report, receipts) {
    const stage = inwardPostedStage(report);
    const hasOpen = (report.lines || []).some((ln) => Number(ln.openQty) > 0);
    const openNos = (report.lines || []).reduce((n, ln) => n + (Number(ln.openQty) || 0), 0);
    const openKg = (report.lines || []).reduce((n, ln) => n + (Number(ln.openKg) || 0), 0);
    const statusCls = stage.key === "partial" ? "in-dc-status--partial" : "in-dc-status--done";
    const statusIcon = stage.key === "partial" ? "timelapse" : "task_alt";
    const statusLabel = stage.key === "partial" ? "Partial" : "Done";
    const openHint =
      stage.key === "partial"
        ? `<span class="in-dc-status__open">Open ${openNos} nos${openKg ? ` · ${Number(openKg.toFixed(3))} kg` : ""}</span>`
        : "";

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
            <span class="material-symbols-outlined" aria-hidden="true">tag</span>
            ${esc(lotRaw)}
          </a>`
        : `<span class="in-qr-rail__lot in-qr-rail__lot--empty">
            <span class="material-symbols-outlined" aria-hidden="true">tag</span>
            —
          </span>`;
      const completeBtn =
        st === "P"
          ? `<button type="button" class="in-qr-rail__complete" data-complete-qa="${esc(r.qdId)}">
              <span class="material-symbols-outlined" aria-hidden="true">fact_check</span>
              <span>Complete QA</span>
            </button>`
          : "";
      return `<div class="in-qr-rail ${meta.rail}" role="group" aria-label="${esc(lotLabel)} QR ${esc(r.qdId)} ${esc(partLabel)}">
        <div class="in-qr-rail__identity">
          ${lotHtml}
          <span class="in-qr-rail__id">
            <span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span>
            QR ${esc(r.qdId)}
          </span>
          <span class="in-qr-rail__part">${esc(partLabel)}</span>
          <span class="in-qr-rail__qty">${qty} nos${kg ? ` · ${kg} kg` : ""}</span>
        </div>
        <div class="in-qr-rail__main">
          <span class="in-qr-rail__status">
            <span class="material-symbols-outlined" aria-hidden="true">${meta.icon}</span>
            <span>${esc(statusLabel)}</span>
          </span>
          <div class="in-qr-rail__acts">
            <a class="in-line-qr__btn" href="${esc(viewPath)}" title="View return QR" aria-label="View return QR ${esc(r.qdId)}">
              <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
            </a>
            <a class="in-line-qr__btn" href="${esc(printPath)}?print=1" title="Print return QR" aria-label="Print return QR ${esc(r.qdId)}">
              <span class="material-symbols-outlined" aria-hidden="true">print</span>
            </a>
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
            const dayPrint =
              qrN > 0
                ? `<button type="button" class="in-day__print" data-print-qrs="${rows
                    .map((r) => esc(r.qdId))
                    .join(",")}" title="Print QRs for ${esc(day)}" aria-label="Print QRs for ${esc(day)}">
                    <span class="material-symbols-outlined" aria-hidden="true">print</span>
                  </button>`
                : "";
            const openAttr = dayIdx === 0 ? " open" : "";
            return `<details class="in-day"${openAttr}>
              <summary class="in-day__head">
                <div class="in-day__title">
                  <span class="material-symbols-outlined in-day__chevron" aria-hidden="true">expand_more</span>
                  <span class="material-symbols-outlined" aria-hidden="true">event</span>
                  <strong>${esc(day)}</strong>
                  <span class="in-day__meta">${qrN} QR${qrN === 1 ? "" : "s"} · ${nos} nos</span>
                </div>
                ${dayPrint}
              </summary>
              <div class="in-day__body">${rows.map(receiptRowHtml).join("")}</div>
            </details>`;
          })
          .join("")
      : `<p class="in-empty">No inward receipts on this DC yet.</p>`;

    const openLines = (report.lines || []).filter((ln) => Number(ln.openQty) > 0);
    const openStrip = openLines.length
      ? `<section class="in-open-strip" aria-label="Still open on this DC">
          <h3 class="in-open-strip__h">
            <span class="material-symbols-outlined" aria-hidden="true">pending</span>
            Still open · ${openLines.length}
          </h3>
          <ul class="in-open-strip__list">
            ${openLines
              .map((ln) => {
                const lot = String(ln.lotNo || "").trim();
                return `<li class="in-open-strip__row">
                  <span class="in-open-strip__part">${esc(ln.partNo || "—")}</span>
                  ${
                    lot
                      ? `<a class="in-open-strip__lot" href="/lot/${esc(lot)}">${esc(lot)}</a>`
                      : ""
                  }
                  <span class="in-open-strip__qty">Open ${Number(ln.openQty) || 0} nos</span>
                </li>`;
              })
              .join("")}
          </ul>
        </section>`
      : "";

    const dcHubPath = report.path || report.dcPath || `/dc/${report.reportNo}`;
    const statusChip = `<span class="in-dc-status in-dc-status--chip ${statusCls}" aria-label="DC inward: ${esc(statusLabel)}">
      <span class="material-symbols-outlined" aria-hidden="true">${statusIcon}</span>
      <span class="in-dc-status__label">${esc(statusLabel)}</span>
      ${openHint}
    </span>`;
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
    const dualSummary = `<div class="in-dual-summary" role="group" aria-label="DC and item status">
        <div class="in-dual-summary__cell">
          <span class="in-dual-summary__k">DC</span>
          ${statusChip}
        </div>
        <div class="in-dual-summary__cell">
          <span class="in-dual-summary__k">Items QA</span>
          ${itemsSummary}
        </div>
      </div>`;
    const receiveMore = hasOpen
      ? `<button type="button" class="out-icon-act out-icon-act--primary" id="in-receive-more" data-dc="${esc(report.reportNo)}">
          <span class="material-symbols-outlined" aria-hidden="true">move_to_inbox</span>
          <span>Receive more</span>
        </button>`
      : "";

    detailEl.classList.add("in-detail--posted");
    detailEl.innerHTML = `
      <div class="in-posted-detail">
        <header class="out-dc-head out-dc-head--compact">
          <div class="out-dc-head-main">
            <div class="out-dc-id-row">
              <div class="out-dc-head-copy">
                <h2 class="out-dc-id">${esc(report.reportNo)}</h2>
                ${
                  report.supplierName
                    ? `<p class="out-dc-sub">${esc(report.supplierName)}</p>`
                    : ""
                }
              </div>
            </div>
            ${dualSummary}
            <div class="in-dc-primary-acts" role="group" aria-label="DC actions">
              ${receiveMore}
              <a class="out-icon-act" href="${esc(dcHubPath)}" title="Logistics, inward and return QRs">
                <span class="material-symbols-outlined" aria-hidden="true">hub</span>
                <span>Open DC status</span>
              </a>
            </div>
          </div>
        </header>
        <section class="out-dc-body">
          <h3 class="out-h">
            <span class="material-symbols-outlined" aria-hidden="true">history</span>
            Inwarded · ${receiptRows.length} QR${receiptRows.length === 1 ? "" : "s"}
          </h3>
          <div class="in-day-timeline">${timelineHtml}</div>
          ${openStrip}
        </section>
      </div>`;

    detailEl.querySelector("#in-receive-more")?.addEventListener("click", () => {
      const rn = detailEl.querySelector("#in-receive-more")?.getAttribute("data-dc");
      if (rn) void openDc(rn);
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
  }

  function printReturnQrs(csv) {
    const ids = String(csv || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!ids.length) {
      setStatus("No QRs to print", true);
      return;
    }
    ids.forEach((id, i) => {
      window.setTimeout(() => {
        window.open(`/return/${encodeURIComponent(id)}/print?print=1`, "_blank");
      }, i * 180);
    });
    setStatus(`Opening ${ids.length} QR print${ids.length === 1 ? "" : "s"}`);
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
    setCompleteQa("");
    qaSheetEl.hidden = false;
    document.body.classList.add("m-sheet-open");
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
    busy = true;
    setCompleteQaStatus("Saving QA…");
    try {
      await ApiClient.completeInwardQa(qdId, {
        qaStatus: activeCompleteQa,
        nextStage: activeCompleteQa === "A" ? nextStage : 0,
        qaRemarks,
      });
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
    setStatus(`Loading ${rn}…`);
    try {
      if (!lastPosted.length) {
        await refreshLists();
      }
      const [report, apiReceipts, openLines] = await Promise.all([
        ApiClient.getOutwardDc(rn),
        ApiClient.getInwardDcReceipts(rn).catch(() => null),
        ApiClient.getInwardDc(rn).catch(() => null),
      ]);
      openReportNo = report.reportNo || rn;
      openDcPayload = null;
      setPostedQuery(openReportNo);
      if (Array.isArray(openLines?.stages) && openLines.stages.length) {
        opStages = openLines.stages;
      }
      queryEl.value = openReportNo;
      setListTab("posted");
      setDetailOpen(true);
      const receipts = Array.isArray(apiReceipts) && apiReceipts.length
        ? apiReceipts
        : receiptsForReport(openReportNo);
      renderPostedDc(report, receipts);
      renderPosted();
      setStatus("");
      if (isPhone()) {
        detailEl.scrollTop = 0;
        window.scrollTo(0, 0);
      }
    } catch (err) {
      setStatus(err.message || "Could not open DC", true);
    }
  }

  function openPosted(qdId) {
    window.location.assign(`/return/${qdId}/print`);
  }

  function handleScan(raw) {
    const parsed = window.ShopFloorScan?.parse(raw);
    if (parsed?.kind === "dc") {
      void openDc(parsed.reportNo);
      return;
    }
    if (parsed?.kind === "return") {
      window.location.assign(`/return/${parsed.qdId}`);
      return;
    }
    if (parsed?.kind === "machine" || parsed?.kind === "bin" || parsed?.kind === "lot") {
      window.SFUI?.handoff(parsed, { where: "Inward" });
      return;
    }
    window.SFUI?.hideHandoff();
    const rn = normalizeDc(raw);
    if (rn) void openDc(rn);
    else setStatus("Scan a DC QR or type DC/plant/FY/n", true);
  }

  function wireCamera() {
    const camBtn = document.getElementById("in-cam");
    const panel = document.getElementById("in-cam-panel");
    const closeBtn = document.getElementById("in-cam-close");
    const photo = document.getElementById("in-photo");
    camBtn?.addEventListener("click", async () => {
      if (window.ShopFloorScan?.hasNativeScanner?.()) {
        try {
          const text = await window.ShopFloorScan.scanNative();
          if (text) handleScan(text);
        } catch (err) {
          setStatus(err.message || "Camera failed", true);
        }
        return;
      }
      photo?.click();
    });
    photo?.addEventListener("change", async () => {
      const file = photo.files && photo.files[0];
      photo.value = "";
      if (!file || !window.ShopFloorScan?.readPhoto) return;
      try {
        const text = await window.ShopFloorScan.readPhoto(file);
        if (text) handleScan(text);
      } catch (err) {
        setStatus(err.message || "Could not read QR", true);
      }
    });
    closeBtn?.addEventListener("click", () => {
      if (panel) panel.hidden = true;
    });
  }

  function boot() {
    if (window.ShopFloorScan && typeof window.ShopFloorScan.wireMachineDprTab === "function") {
      void window.ShopFloorScan.wireMachineDprTab();
    }
    dateFilter = todayIso();
    dateEl.value = dateFilter;
    setRange("month");
    setListTab("pending");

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
    backBtn?.addEventListener("click", () => backToList());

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

    document.getElementById("in-scan")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      handleScan(queryEl.value);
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
    document.getElementById("in-sheet-fill")?.addEventListener("click", () => {
      if (!activePartCard) return;
      const entry = cardEntry(activePartCard);
      document.getElementById("in-sheet-recv-nos").value = String(entry.openNos);
      document.getElementById("in-sheet-recv-kg").value = String(entry.openKg);
      setSheetStatus("");
    });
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

    const posted = readPostedQuery();
    const dc = posted ? null : consumeDcQuery();
    // Returning from Full DC — open card shell immediately (no list flash).
    if (posted) {
      setListTab("posted");
      setPostedQuery(posted);
      setDetailOpen(true);
      detailEl.classList.add("in-detail--posted");
      detailEl.innerHTML = `<p class="in-detail-placeholder">Loading DC…</p>`;
    } else if (!dc) {
      detailEl.innerHTML = `<p class="in-detail-placeholder">Scan a DC report QR or pick a pending DC.</p>`;
    }
    void refreshLists().then(() => {
      if (posted) void openPostedDc(posted);
      else if (dc) void openDc(dc);
    });
  }

  boot();
  return { openDc, openPostedDc, refreshLists };
})();
