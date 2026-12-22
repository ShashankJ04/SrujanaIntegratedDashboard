const ApiClient = (() => {
  const BASE = "/api";

  function buildQuery(params) {
    const searchParams = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (value === undefined || value === null || value === "") return;
      searchParams.set(key, String(value));
    });
    return searchParams.toString();
  }

  function goLogin() {
    const next = encodeURIComponent(
      `${window.location.pathname}${window.location.search}`,
    );
    window.location.replace(`/login?next=${next}`);
  }

  async function handleResponse(res) {
    if (res.status === 401) {
      goLogin();
      throw new Error("Session expired");
    }
    if (!res.ok) {
      let msg = `Request failed: ${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody && errBody.error) msg = String(errBody.error);
      } catch (_) {
        /* ignore */
      }
      throw new Error(msg);
    }
    return res.json();
  }

  async function getDashboardRows(params) {
    const qs = buildQuery(params);
    const res = await fetch(`${BASE}/dashboard-rows?${qs}`);
    return handleResponse(res);
  }

  async function refreshDashboard() {
    const res = await fetch(`${BASE}/dashboard-refresh`, { method: "POST" });
    return handleResponse(res);
  }

  async function updateBufferConfig(partNo, bufferQty) {
    const res = await fetch(
      `${BASE}/buffer-config/${encodeURIComponent(partNo)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buffer_qty: bufferQty }),
      },
    );
    return handleResponse(res);
  }

  function buildExportUrl(params) {
    const qs = buildQuery(params);
    return `${BASE}/export?${qs}`;
  }

  async function getReportSummary() {
    const res = await fetch(`${BASE}/reports/summary`);
    return handleResponse(res);
  }

  async function getProductionVsRequirement(limit = 15) {
    const qs = buildQuery({ limit });
    const res = await fetch(`${BASE}/reports/production-vs-requirement?${qs}`);
    return handleResponse(res);
  }

  async function getCompletionBuckets() {
    const res = await fetch(`${BASE}/reports/completion-buckets`);
    return handleResponse(res);
  }

  async function getTopShortfalls(limit = 20) {
    const qs = buildQuery({ limit });
    const res = await fetch(`${BASE}/reports/top-shortfalls?${qs}`);
    return handleResponse(res);
  }

  async function getPendingTreemap(limit = 40) {
    const qs = buildQuery({ limit });
    const res = await fetch(`${BASE}/reports/pending-treemap?${qs}`);
    return handleResponse(res);
  }

  async function getRmChartData(limit = 20) {
    const qs = buildQuery({ limit });
    const res = await fetch(`${BASE}/dashboard/rm-charts?${qs}`);
    return handleResponse(res);
  }

  async function getDprVersion(date) {
    const qs = buildQuery({ date });
    const res = await fetch(`${BASE}/dpr/version?${qs}`);
    return handleResponse(res);
  }

  async function getMachineDprToday(token, date, shift) {
    const qs = buildQuery({ date, shift });
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/dpr/machine/${encodeURIComponent(token)}/today${suffix}`);
    return handleResponse(res);
  }

  async function putMachineProduced(token, payload) {
    const res = await fetch(`${BASE}/dpr/machine/${encodeURIComponent(token)}/produced`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return handleResponse(res);
  }

  async function getMachineBinCards(token, date, shift) {
    const qs = buildQuery({ date, shift });
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/dpr/machine/${encodeURIComponent(token)}/bin-cards${suffix}`);
    return handleResponse(res);
  }

  async function getDprDerived(partNo, plannedQty, date, toolNo) {
    const qs = buildQuery({ partNo, plannedQty, date, toolNo });
    const res = await fetch(`${BASE}/dpr/derived?${qs}`);
    return handleResponse(res);
  }

  async function saveDprRow(payload) {
    const res = await fetch(`${BASE}/dpr/rows`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return handleResponse(res);
  }

  async function deleteDprRow(id) {
    const res = await fetch(`${BASE}/dpr/rows/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    return handleResponse(res);
  }

  async function getDprOptions() {
    const res = await fetch(`${BASE}/dpr/options`);
    return handleResponse(res);
  }

  async function getMachineRmBatches(token, partNo, date) {
    const qs = buildQuery({ partNo, date });
    const res = await fetch(
      `${BASE}/dpr/machine/${encodeURIComponent(token)}/rm-batches?${qs}`,
    );
    return handleResponse(res);
  }

  async function postMachineBinCard(token, payload) {
    const res = await fetch(`${BASE}/dpr/machine/${encodeURIComponent(token)}/bin-cards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return handleResponse(res);
  }

  async function getPendingBinCards(date, range) {
    const params = {};
    if (date) {
      params.date = date;
      if (range === "month") params.range = "month";
    }
    const qs = buildQuery(params);
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/dpr/bin-cards${suffix}`);
    return handleResponse(res);
  }

  async function getPostedBinCards(date, range) {
    const params = { scope: "posted" };
    if (date) {
      params.date = date;
      if (range === "month") params.range = "month";
    }
    const qs = buildQuery(params);
    const res = await fetch(`${BASE}/dpr/bin-cards?${qs}`);
    return handleResponse(res);
  }

  async function getBinByToken(qrToken) {
    const res = await fetch(`${BASE}/dpr/bin/${encodeURIComponent(qrToken)}`);
    return handleResponse(res);
  }

  async function readBinQr(file) {
    const body = new FormData();
    body.append("photo", file);
    const res = await fetch(`${BASE}/dpr/bin/scan`, { method: "POST", body });
    const payload = await handleResponse(res);
    return (payload && payload.text) || "";
  }

  async function getBinCardForm(cardId) {
    const res = await fetch(`${BASE}/dpr/bin-cards/${encodeURIComponent(cardId)}`);
    return handleResponse(res);
  }

  async function postBinCard(cardId, payload) {
    const res = await fetch(`${BASE}/dpr/bin-cards/${encodeURIComponent(cardId)}/post`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return handleResponse(res);
  }

  async function getOutwardOptions(kind) {
    const qs = buildQuery({ kind: kind || undefined });
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/outward/options${suffix}`);
    return handleResponse(res);
  }

  async function resolveOutwardLot(scan, stageId, plantId, kind) {
    const body = { scan };
    if (stageId != null && stageId !== "") body.stageId = stageId;
    if (plantId != null && plantId !== "") body.plantId = plantId;
    if (kind) body.kind = kind;
    const res = await fetch(`${BASE}/outward/resolve-lot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return handleResponse(res);
  }

  async function resolveDispatchLot(scan, plantId, csId) {
    const body = { scan };
    if (plantId != null && plantId !== "") body.plantId = plantId;
    if (csId != null && csId !== "") body.csId = csId;
    const res = await fetch(`${BASE}/dispatch/resolve-lot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return handleResponse(res);
  }

  async function getOutwardStockStages(plantId, kind) {
    const qs = buildQuery({ plantId, kind: kind || undefined });
    const res = await fetch(`${BASE}/outward/stock/stages?${qs}`);
    return handleResponse(res);
  }

  async function getOutwardStockParts(plantId, stageId, q, kind) {
    const qs = buildQuery({ plantId, stageId, q: q || undefined, kind: kind || undefined });
    const res = await fetch(`${BASE}/outward/stock/parts?${qs}`);
    return handleResponse(res);
  }

  async function getOutwardStockLots(plantId, stageId, compId, kind) {
    const qs = buildQuery({ plantId, stageId, compId, kind: kind || undefined });
    const res = await fetch(`${BASE}/outward/stock/lots?${qs}`);
    return handleResponse(res);
  }

  async function createOutwardDc(payload) {
    const res = await fetch(`${BASE}/outward/dc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return handleResponse(res);
  }

  async function getOutwardDc(reportNo) {
    const res = await fetch(`${BASE}/outward/dc/${String(reportNo || "").replace(/^\/+/, "")}`);
    return handleResponse(res);
  }

  async function getOutwardDrafts(date, range, kind) {
    const params = {};
    if (date) {
      params.date = date;
      if (range === "month") params.range = "month";
    }
    if (kind) params.kind = kind;
    const qs = buildQuery(params);
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/outward/drafts${suffix}`);
    return handleResponse(res);
  }

  async function getOutwardPosted(date, range, kind) {
    const params = {};
    if (date) {
      params.date = date;
      if (range === "month") params.range = "month";
    }
    if (kind) params.kind = kind;
    const qs = buildQuery(params);
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/outward/posted${suffix}`);
    return handleResponse(res);
  }

  async function createOutwardDraft(payload) {
    const res = await fetch(`${BASE}/outward/drafts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    return handleResponse(res);
  }

  async function getOutwardDraft(draftId) {
    const res = await fetch(`${BASE}/outward/drafts/${encodeURIComponent(draftId)}`);
    return handleResponse(res);
  }

  async function patchOutwardDraft(draftId, payload) {
    const res = await fetch(`${BASE}/outward/drafts/${encodeURIComponent(draftId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    return handleResponse(res);
  }

  async function deleteOutwardDraft(draftId) {
    const res = await fetch(`${BASE}/outward/drafts/${encodeURIComponent(draftId)}`, {
      method: "DELETE",
    });
    return handleResponse(res);
  }

  async function createOutwardDcFromDraft(draftId) {
    const res = await fetch(`${BASE}/outward/drafts/${encodeURIComponent(draftId)}/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    return handleResponse(res);
  }

  async function getInwardPending(params = {}) {
    const qs = buildQuery(params);
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/inward/pending${suffix}`);
    return handleResponse(res);
  }

  async function getInwardPosted(params = {}) {
    const qs = buildQuery(params);
    const suffix = qs ? `?${qs}` : "";
    const res = await fetch(`${BASE}/inward/posted${suffix}`);
    return handleResponse(res);
  }

  async function getInwardDc(reportNo) {
    const res = await fetch(
      `${BASE}/inward/dc/${String(reportNo || "").replace(/^\/+/, "")}`,
    );
    return handleResponse(res);
  }

  async function receiveInward(payload) {
    const res = await fetch(`${BASE}/inward/receive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    return handleResponse(res);
  }

  async function receiveInwardBatch(formData) {
    const res = await fetch(`${BASE}/inward/receive-batch`, {
      method: "POST",
      body: formData,
    });
    return handleResponse(res);
  }

  async function getInwardReturn(qdId) {
    const res = await fetch(`${BASE}/inward/return/${encodeURIComponent(qdId)}`);
    return handleResponse(res);
  }

  async function completeInwardQa(qdId, payload) {
    const res = await fetch(`${BASE}/inward/return/${encodeURIComponent(qdId)}/qa`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    return handleResponse(res);
  }

  async function getInwardDcReceipts(reportNo) {
    const res = await fetch(
      `${BASE}/inward/dc/${String(reportNo || "").replace(/^\/+/, "")}/receipts`,
    );
    return handleResponse(res);
  }

  async function getLotTrail(lotNo, params = {}) {
    const qs = buildQuery(params);
    const suffix = qs ? `?${qs}` : "";
    const lot = String(lotNo || "").replace(/^\/+/, "");
    const res = await fetch(`${BASE}/lots/${lot}/trail${suffix}`);
    return handleResponse(res);
  }

  // Tracking (read-only): one item with its upstream and downstream links.
  async function getTrackLot(lotNo) {
    const lot = String(lotNo || "").replace(/^\/+/, "");
    const res = await fetch(`${BASE}/track/lot/${lot}`);
    return handleResponse(res);
  }

  async function getTrackQa(qdId) {
    const res = await fetch(`${BASE}/track/qa/${encodeURIComponent(qdId)}`);
    return handleResponse(res);
  }

  async function searchTrack(query) {
    const res = await fetch(`${BASE}/track/search?q=${encodeURIComponent(query || "")}`);
    return handleResponse(res);
  }

  return {
    getDashboardRows,
    updateBufferConfig,
    refreshDashboard,
    buildExportUrl,
    getReportSummary,
    getProductionVsRequirement,
    getCompletionBuckets,
    getTopShortfalls,
    getPendingTreemap,
    getRmChartData,
    getDprVersion,
    getMachineDprToday,
    putMachineProduced,
    getMachineBinCards,
    getMachineRmBatches,
    getDprOptions,
    getDprDerived,
    saveDprRow,
    deleteDprRow,
    postMachineBinCard,
    getPendingBinCards,
    getPostedBinCards,
    getBinByToken,
    readBinQr,
    getBinCardForm,
    postBinCard,
    getOutwardOptions,
    resolveOutwardLot,
    resolveDispatchLot,
    getOutwardStockStages,
    getOutwardStockParts,
    getOutwardStockLots,
    createOutwardDc,
    getOutwardDc,
    getOutwardDrafts,
    getOutwardPosted,
    createOutwardDraft,
    getOutwardDraft,
    patchOutwardDraft,
    deleteOutwardDraft,
    createOutwardDcFromDraft,
    getInwardPending,
    getInwardPosted,
    getInwardDc,
    getInwardDcReceipts,
    receiveInward,
    receiveInwardBatch,
    getInwardReturn,
    completeInwardQa,
    getLotTrail,
    getTrackLot,
    getTrackQa,
    searchTrack,
  };
})();
