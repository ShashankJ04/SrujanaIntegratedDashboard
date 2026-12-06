window.DcHubPage = (() => {
  const root = document.getElementById("dc-hub");
  const statusEl = document.getElementById("dc-hub-status");
  const backEl = document.getElementById("dc-hub-back");
  const reportNo = String(window.DC_HUB_REPORT_NO || root?.dataset.reportNo || "").trim();

  const STAGES = [
    { key: "eway", label: "Pending E-WayBill", short: "E-Way", icon: "receipt_long" },
    { key: "security", label: "Security Dispatch", short: "Gate", icon: "shield_person" },
    { key: "dispatched", label: "Dispatched", short: "Out", icon: "local_shipping" },
    { key: "received", label: "Inwarded", short: "In", icon: "move_to_inbox" },
  ];

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]),
    );
  }

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isError);
  }

  function resolveStage(report) {
    const hasOpen = (report?.lines || []).some((ln) => Number(ln.openQty) > 0);
    const hasRecv = (report?.lines || []).some((ln) => Number(ln.receivedQty) > 0);
    const dispatchKey = String(report?.dispatchStage || "").toLowerCase();
    if (hasRecv && hasOpen) {
      return { key: "partial", label: "Partial inward", icon: "move_to_inbox", index: 3 };
    }
    if (hasRecv && !hasOpen) {
      return { key: "received", label: "Inwarded", icon: "move_to_inbox", index: 3 };
    }
    const hit = STAGES.find((s) => s.key === dispatchKey) || STAGES[0];
    return {
      key: hit.key,
      label: report?.dispatchStageLabel || hit.label,
      icon: hit.icon,
      index: STAGES.findIndex((s) => s.key === hit.key),
    };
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

  function wireBack() {
    if (!backEl) return;
    backEl.setAttribute("href", "#");
    backEl.addEventListener("click", (e) => {
      e.preventDefault();
      window.history.back();
    });
  }

  function render(report, receipts) {
    const stage = resolveStage(report);
    const activeI = Math.max(0, stage.index);
    const pipe = STAGES.map((s, i) => {
      const nodeClass = i < activeI ? "is-done" : i === activeI ? "is-active" : "";
      const lineClass = i < activeI ? "is-done" : i === activeI ? "is-active" : "";
      const stepIcon = i < activeI ? "check" : i === activeI ? stage.icon : s.icon;
      const caption = i === activeI && stage.key === "partial" ? "In" : s.short;
      return `<span class="out-dc-stage__node ${nodeClass}">
          <span class="out-dc-stage__step" title="${esc(caption)}">
            <span class="material-symbols-outlined">${stepIcon}</span>
          </span>
          <span class="out-dc-stage__caption">${esc(caption)}</span>
        </span>${
          i < STAGES.length - 1
            ? `<span class="out-dc-stage__line ${lineClass}"></span>`
            : ""
        }`;
    }).join("");

    const hasOpen = (report.lines || []).some((ln) => Number(ln.openQty) > 0);
    const canReceive = hasOpen && String(report.dispatchStage || "").toLowerCase() === "dispatched";
    const printPath = report.printPath || `/dc/${encodeURIComponent(report.reportNo)}/print`;
    const receiveHref = `/inward?dc=${encodeURIComponent(report.reportNo)}`;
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

    const lines = (report.lines || [])
      .map((line) => {
        const hits = receiptsForLine(line, receipts);
        const recvNos = hits.reduce((n, r) => n + (Number(r.qty) || 0), 0);
        const recvKg = hits.reduce((n, r) => n + (Number(r.kgQty) || 0), 0);
        const qtyLabel = hits.length
          ? `In ${recvNos} / ${line.qty} nos · ${Number(recvKg.toFixed(3))} kg`
          : `${esc(line.qty)} nos · ${esc(line.kgQty)} kg`;
        const qrActions = hits
          .map((r) => {
            const viewPath = r.returnPath || `/return/${r.qdId}`;
            const pPath = r.printPath || `${viewPath}/print`;
            return `<div class="in-line-qr" role="group" aria-label="Return QR ${esc(r.qdId)}">
              <span class="in-line-qr__id">
                <span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span>
                QR ${esc(r.qdId)}${r.date ? ` · ${esc(r.date)}` : ""}
              </span>
              <span class="in-line-qr__acts">
                <a class="in-line-qr__btn" href="${esc(viewPath)}" title="View return QR" aria-label="View return QR ${esc(r.qdId)}">
                  <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
                </a>
                <a class="in-line-qr__btn" href="${esc(pPath)}?print=1" title="Print return QR" aria-label="Print return QR ${esc(r.qdId)}">
                  <span class="material-symbols-outlined" aria-hidden="true">print</span>
                </a>
              </span>
            </div>`;
          })
          .join("");
        return `<li>
          <div class="out-dc-line__top">
            <strong class="out-dc-line__part">${esc(line.partNo)}</strong>
            <span class="out-dc-line__qty">${qtyLabel}</span>
          </div>
          ${line.partName ? `<span class="out-dc-line__name">${esc(line.partName)}</span>` : ""}
          <div class="out-dc-line__meta">
            ${
              line.lotNo
                ? `<span class="out-dc-pill out-dc-pill--lot">
              <span class="material-symbols-outlined" aria-hidden="true">tag</span>
              <a class="in-lot-link" href="/lot/${esc(line.lotNo)}">${esc(line.lotNo)}</a>
            </span>`
                : ""
            }
            ${line.process ? `<span class="out-dc-line__process">${esc(line.process)}</span>` : ""}
          </div>
          ${qrActions || (Number(line.openQty) > 0
            ? `<p class="in-line-qr__empty">Open ${esc(line.openQty)} nos — not inwarded yet</p>`
            : `<p class="in-line-qr__empty">No return QR for this part</p>`)}
        </li>`;
      })
      .join("");

    root.innerHTML = `
      <div class="in-posted-detail">
        <header class="out-dc-head out-dc-head--compact">
          <div class="out-dc-head-main">
            <div class="out-dc-id-row">
              <div class="out-dc-head-copy">
                <h1 class="out-dc-id">${esc(report.reportNo)}</h1>
                ${report.supplierName ? `<p class="out-dc-sub">${esc(report.supplierName)}</p>` : ""}
              </div>
              <span class="out-dc-stage-badge out-dc-stage-badge--${esc(stage.key)}">
                <span class="material-symbols-outlined" aria-hidden="true">${stage.icon}</span>
                <span>${esc(stage.label)}</span>
              </span>
            </div>
            <div class="out-dc-stage out-dc-stage--rail out-dc-stage--${esc(stage.key)}" aria-label="Current stage: ${esc(stage.label)}">
              <span class="out-dc-stage__glow" aria-hidden="true"></span>
              <span class="out-dc-stage__pipe" aria-hidden="true">${pipe}</span>
            </div>
            ${metaLine ? `<p class="out-dc-meta-line">${metaLine}</p>` : ""}
            <div class="out-icon-row" role="group" aria-label="DC documents">
              <a class="out-icon-act" href="${esc(printPath)}">
                <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
                <span>View DC Report</span>
              </a>
              <a class="out-icon-act" href="${esc(printPath)}?print=1">
                <span class="material-symbols-outlined" aria-hidden="true">print</span>
                <span>Print DC</span>
              </a>
            </div>
            ${
              canReceive
                ? `<a class="out-icon-act out-icon-act--primary out-icon-act--solo" href="${esc(receiveHref)}">
              <span class="material-symbols-outlined" aria-hidden="true">move_to_inbox</span>
              <span>Receive inward</span>
            </a>`
                : ""
            }
          </div>
        </header>
        <section class="out-dc-body">
          <h2 class="out-h">
            <span class="material-symbols-outlined" aria-hidden="true">list_alt</span>
            Lines · ${(report.lines || []).length}
          </h2>
          <ul class="out-dc-lines">${lines || '<li class="out-dc-lines__empty">No lines</li>'}</ul>
        </section>
      </div>`;
  }

  async function boot() {
    wireBack();
    if (!reportNo || !root) {
      setStatus("DC number missing", true);
      return;
    }
    setStatus(`Loading ${reportNo}…`);
    try {
      const [report, receipts] = await Promise.all([
        ApiClient.getOutwardDc(reportNo),
        ApiClient.getInwardDcReceipts(reportNo).catch(() => []),
      ]);
      render(report, Array.isArray(receipts) ? receipts : []);
      setStatus("");
    } catch (err) {
      root.innerHTML = `<p class="in-detail-placeholder">${esc(err.message || "DC not found")}</p>`;
      setStatus(err.message || "Could not load DC", true);
    }
  }

  boot();
  return { boot };
})();
