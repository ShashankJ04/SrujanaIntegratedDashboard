window.LotTrailPage = (() => {
  const root = document.getElementById("lot-trail");
  const statusEl = document.getElementById("lot-trail-status");
  const lotNo = String(window.LOT_TRAIL_NO || root?.dataset.lotNo || "").trim();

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

  function render(trail) {
    const events = Array.isArray(trail.events) ? trail.events : [];
    const stages = Array.isArray(trail.stages) ? trail.stages : [];
    const outward = events.filter((ev) => ev.kind === "outward_dc");

    let body = "";
    if (!outward.length && !stages.length) {
      body = `<p class="in-empty">No outward DCs or stage stock for this lot yet.</p>`;
    } else {
      if (outward.length) {
        body += `<ul class="out-dc-lines lot-trail-list">`;
        for (const ev of outward) {
          const href = ev.path || (ev.reportNo ? `/dc/${ev.reportNo}` : "");
          const title = href
            ? `<a class="out-dc-line__part" href="${esc(href)}">${esc(ev.reportNo || "DC")}</a>`
            : `<strong class="out-dc-line__part">${esc(ev.reportNo || "DC")}</strong>`;
          const meta = [ev.date, ev.supplierName, ev.process, ev.qty != null ? `${ev.qty} nos` : ""]
            .filter(Boolean)
            .map((x) => esc(x))
            .join(" · ");
          const recv = Array.isArray(ev.receipts) ? ev.receipts : [];
          const receipts = recv
            .map((r) => {
              const viewPath = r.returnPath || (r.qdId ? `/return/${r.qdId}` : "");
              const printPath = r.printPath || (viewPath ? `${viewPath}/print` : "");
              const bits = [r.date, r.qty != null ? `${r.qty} nos` : ""].filter(Boolean).join(" · ");
              if (!viewPath) {
                return `<li class="lot-trail-receipt"><span>Received ${esc(bits)}</span></li>`;
              }
              return `<div class="in-line-qr" role="group" aria-label="Return QR ${esc(r.qdId)}">
                <span class="in-line-qr__id">
                  <span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span>
                  QR ${esc(r.qdId)}${bits ? ` · ${esc(bits)}` : ""}
                </span>
                <span class="in-line-qr__acts">
                  <a class="in-line-qr__btn" href="${esc(viewPath)}" title="View return QR" aria-label="View return QR ${esc(r.qdId)}">
                    <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
                  </a>
                  <a class="in-line-qr__btn" href="${esc(printPath)}?print=1" title="Print return QR" aria-label="Print return QR ${esc(r.qdId)}">
                    <span class="material-symbols-outlined" aria-hidden="true">print</span>
                  </a>
                </span>
              </div>`;
            })
            .join("");
          body += `<li>
            <div class="out-dc-line__top">
              ${title}
              <span class="out-dc-line__qty">${esc(ev.qty || 0)} nos${
                ev.kgQty ? ` · ${esc(ev.kgQty)} kg` : ""
              }</span>
            </div>
            ${meta ? `<p class="out-dc-line__name">${meta}</p>` : ""}
            ${receipts || `<p class="in-line-qr__empty">Not inwarded yet</p>`}
          </li>`;
        }
        body += `</ul>`;
      }
      if (stages.length) {
        body += `<div class="lot-trail-stock">
          <h3 class="out-h"><span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>On hand by stage</h3>
          <div class="out-dc-facts">${stages
            .map(
              (s) => `<div class="out-dc-fact">
              <dt>${esc(s.name || `Stage ${s.id}`)}</dt>
              <dd>${esc(s.availableQty)} nos</dd>
            </div>`,
            )
            .join("")}</div>
        </div>`;
      }
    }

    root.innerHTML = `
      <div class="in-posted-detail">
        <header class="out-dc-head">
          <div class="out-dc-head-main">
            <div class="out-dc-head-top">
              <a class="out-dc-back" href="/weighing" title="Back" aria-label="Back">
                <span class="material-symbols-outlined" aria-hidden="true">chevron_left</span>
              </a>
              <div class="out-dc-head-copy">
                <span class="out-kicker">
                  <span class="material-symbols-outlined" aria-hidden="true">tag</span>
                  <span>Lot · Trail</span>
                </span>
                <h1 class="out-dc-id">${esc(trail.lotNo || lotNo)}</h1>
                <p class="out-dc-sub">Parent lot identity — DCs and return QRs branch from here</p>
              </div>
            </div>
          </div>
        </header>
        <section class="out-dc-body">
          <h2 class="out-h">
            <span class="material-symbols-outlined" aria-hidden="true">timeline</span>
            Forward trail
          </h2>
          ${body}
        </section>
      </div>`;
  }

  async function boot() {
    if (!lotNo || !root) {
      setStatus("Lot number missing", true);
      return;
    }
    setStatus(`Loading ${lotNo}…`);
    try {
      const trail = await ApiClient.getLotTrail(lotNo);
      render(trail || { lotNo, events: [], stages: [] });
      setStatus("");
    } catch (err) {
      root.innerHTML = `<p class="in-detail-placeholder">${esc(err.message || "Lot not found")}</p>`;
      setStatus(err.message || "Could not load lot trail", true);
    }
  }

  boot();
  return { boot };
})();
