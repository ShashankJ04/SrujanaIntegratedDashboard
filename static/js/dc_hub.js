window.DcHubPage = (() => {
  const root = document.getElementById("dc-hub");
  const statusEl = document.getElementById("dc-hub-status");
  const backEl = document.getElementById("dc-hub-back");
  const reportNo = String(window.DC_HUB_REPORT_NO || root?.dataset.reportNo || "").trim();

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
    window.SFUI?.wireBack(backEl, "/app");
  }

  function render(report, receipts) {
    const sf = window.SFUI;
    const perms = window.SF_PERMS || {};
    const block = sf.dcStageBlock(report, { withInward: true });

    const hasOpen = (report.lines || []).some((ln) => Number(ln.openQty) > 0);
    const canReceive =
      !!perms.inward && hasOpen && String(report.dispatchStage || "").toLowerCase() === "dispatched";
    const printPath = report.printPath || sf.paths.dcPrint(report.reportNo);
    const metaLine = sf.dcMetaLine(report);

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
            const viewPath = r.returnPath || sf.paths.ret(r.qdId);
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
              <a class="sf-lot-link" href="${esc(sf.paths.lot(line.lotNo))}" title="View lot trail">${esc(line.lotNo)}</a>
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
    const lineCount = (report.lines || []).length;
    const phone = window.matchMedia("(max-width: 768px)").matches;

    root.innerHTML = `
      <div class="in-posted-detail">
        <header class="out-dc-head out-dc-head--compact">
          <div class="out-dc-head-main">
            <div class="out-dc-id-row">
              <div class="out-dc-head-copy">
                <h1 class="out-dc-id">${esc(report.reportNo)}</h1>
                ${report.supplierName ? `<p class="out-dc-sub">${esc(report.supplierName)}</p>` : ""}
              </div>
              ${block.badge}
            </div>
            ${block.rail}
            ${metaLine ? `<p class="out-dc-meta-line">${metaLine}</p>` : ""}
            ${sf.crossLinks(
              [
                canReceive ? { href: sf.paths.inwardReceive(report.reportNo), label: "Receive inward", icon: "move_to_inbox", primary: true } : null,
                perms.outward ? { href: sf.paths.outwardPosted(report.reportNo), label: "Outward", icon: "local_shipping", up: true, title: "Open in Outward" } : null,
                { href: printPath, label: "View DC", icon: "visibility" },
                { href: `${printPath}?print=1`, label: "Print", icon: "print" },
              ],
              "DC actions",
            )}
          </div>
        </header>
        <section class="out-dc-body out-dc-body--bare">
          ${sf.more(
            "Lines & return QRs",
            `<ul class="out-dc-lines">${lines || '<li class="out-dc-lines__empty">No lines</li>'}</ul>`,
            { icon: "list_alt", count: lineCount, open: !phone || lineCount <= 3 },
          )}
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
