/** Tracking: one page for a lot, a DC, a QA QR and a customer dispatch, plus the /track search page.
 *
 *  A lot is a birds-eye stock view through supplier inward QA:
 *    identity · produced · at supplier / in house · DC + return trail
 *  A DC mirrors that for one challan:
 *    identity · sent · at supplier / back · activity (lots, receipts)
 *  A QA QR mirrors that for one inward receipt:
 *    identity · received · QA · timeline · related (DC, lot); details behind More info
 *
 *  Mostly read-only: numbers come from the tracking API as they are. Lot / DC buttons
 *  link into Weighing, Outward and Inward. QA QR can complete Accept / Disposition here. */
(function () {
  const sf = window.SFUI;
  const nav = window.SFNav;
  const scan = window.ShopFloorScan;
  const esc = sf.esc;
  const perms = window.SF_PERMS || {};
  const KIND = (window.SF_TRACK && window.SF_TRACK.kind) || "search";
  const CODE = (window.SF_TRACK && window.SF_TRACK.code) || "";
  const PATH = location.pathname;

  const root = document.getElementById("track");
  const bar = document.getElementById("track-bar");
  const statusEl = document.getElementById("track-status");

  const RECENT_KEY = "sfTrackRecent";
  const RECENT_MAX = 8;
  const CACHE_PREFIX = "sfTrack:";
  const KIND_META = {
    machine: { label: "Machine", plural: "Machines", icon: "factory" },
    bin: { label: "Bin", plural: "Bins", icon: "package" },
    lot: { label: "Lot", plural: "Lots", icon: "tag" },
    dc: { label: "DC", plural: "DCs", icon: "truck" },
    inward: { label: "Inward", plural: "Inward", icon: "inbox" },
    qa: { label: "QA", plural: "QA QRs", icon: "clipboard" },
    dispatch: { label: "Dispatch", plural: "Dispatches", icon: "package" },
    schedule: { label: "Schedule", plural: "Schedules", icon: "calendar" },
    lwbin: { label: "LW bin", plural: "LW bins", icon: "package" },
  };
  /** One sprite icon, drawn by SFUI.icon. */
  function ico(name, size = 20, cls = "") {
    return window.SFUI ? window.SFUI.icon(name, { size, cls }) : "";
  }

  // —— Small formatters ———————————————————————————————————————————————————
  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function has(v) {
    return v !== null && v !== undefined && v !== "";
  }

  function fmtNum(v) {
    return num(v).toLocaleString("en-IN", { maximumFractionDigits: 3 });
  }

  function nos(v) {
    return has(v) ? `${fmtNum(v)} nos` : "";
  }

  function kg(v) {
    return has(v) ? `${fmtNum(v)} kg` : "";
  }

  /** "2026-12-06" or "06-12-2026" → "06 Dec" (with the year when it is not this year). */
  function fmtDate(v) {
    const s = String(v || "").trim();
    if (!s) return "";
    let d = null;
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) d = new Date(+m[1], +m[2] - 1, +m[3]);
    else {
      m = s.match(/^(\d{2})-(\d{2})-(\d{4})/);
      if (m) d = new Date(+m[3], +m[2] - 1, +m[1]);
    }
    if (!d || Number.isNaN(d.getTime())) return s;
    const opts = { day: "2-digit", month: "short" };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString("en-GB", opts);
  }

  function shiftLabel(code) {
    const c = String(code || "").trim().toUpperCase();
    if (!c) return "";
    return c === "G" ? "General shift" : `Shift ${c}`;
  }

  function join(parts, sep) {
    return parts.filter((p) => has(p) && String(p).trim() !== "").join(sep || " · ");
  }

  function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many || `${one}s`}`;
  }

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isError);
  }

  // —— QA and DC vocabulary ————————————————————————————————————————————————
  function qaOpen(status) {
    const s = String(status || "").trim().toUpperCase();
    return s !== "A" && s !== "R";
  }

  function qaChip(status) {
    const s = String(status || "").trim().toUpperCase();
    if (s === "A") return sf.statusChip("done", "QA accepted");
    if (s === "R") return sf.statusChip("danger", "Disposition");
    return sf.statusChip("needsqa", "Needs QA");
  }

  const DC_CHIP = {
    eway: ["pending", "E-Way pending"],
    security: ["pending", "At the gate"],
    dispatched: ["transit", "At supplier"],
    ready: ["transit", "Ready to receive"],
    partial: ["partial", "Partly back"],
    received: ["done", "All back"],
  };

  function dcChip(key) {
    const hit = DC_CHIP[key] || DC_CHIP.eway;
    return sf.statusChip(hit[0], hit[1]);
  }

  /** One DC line of a lot trail → the same stage keys a DC report uses. */
  function eventStage(e) {
    const got = eventReceived(e);
    const open = eventOpen(e);
    if (got > 0) return open > 0 ? "partial" : "received";
    const key = String(e.dispatchStage || "").toLowerCase();
    return DC_CHIP[key] ? key : "eway";
  }

  function eventReceived(e) {
    if (has(e.receivedQty)) return num(e.receivedQty);
    return (e.receipts || []).reduce((n, r) => n + num(r.qty), 0);
  }

  function eventOpen(e) {
    if (has(e.openQty)) return num(e.openQty);
    return Math.max(0, num(e.qty) - eventReceived(e));
  }

  /** Where a lot's material is now, from its trail: lot → dc → inward → qa → end. */
  function progress(trail) {
    const events = (trail && trail.events) || [];
    const receipts = events.flatMap((e) => e.receipts || []);
    const sent = events.reduce((n, e) => n + num(e.qty), 0);
    const got = events.reduce((n, e) => n + eventReceived(e), 0);
    const open = events.reduce((n, e) => n + eventOpen(e), 0);
    const qaRows = receipts.filter((r) => num(r.qdId) > 0);
    const needsQa = qaRows.filter((r) => qaOpen(r.qaStatus)).length;
    let at = "lot";
    if (events.length) at = got <= 0 ? "dc" : open > 0 ? "inward" : needsQa ? "qa" : "end";
    return { events, receipts, qaRows, sent, got, open, needsQa, at };
  }

  // —— Building blocks (the shared anatomy) ————————————————————————————————
  /** 1. Identity: what this is, its full number, one status, the part, optional action + QR.
   *  o.action: { href?, onClick?, label, icon?, short? } — compact button placed just before the QR.
   *  o.route: small "Unit A → Unit B" tucked into the name row (no extra line). */
  function identity(o) {
    let act = "";
    if (o.action && o.action.onClick) {
      act = `<button type="button" class="sf-id__act" data-id-action aria-label="${esc(o.action.label)}">
           ${ico(o.action.icon || "chevron-right")}
           <span>${esc(o.action.short || o.action.label)}</span>
         </button>`;
    } else if (o.action && o.action.href) {
      act = `<a class="sf-id__act" href="${esc(o.action.href)}" aria-label="${esc(o.action.label)}">
           ${ico(o.action.icon || "chevron-right")}
           <span>${esc(o.action.short || o.action.label)}</span>
         </a>`;
    }
    const tools = act || o.qr ? `<div class="sf-id__tools">${act}${o.qr ? sf.qrButton(o.qr) : ""}</div>` : "";
    const route = o.route ? `<span class="sf-plant-route">${esc(o.route)}</span>` : "";
    return `<header class="sf-id">
      <div class="sf-id__top"><span class="sf-kicker">${esc(o.kicker)}</span>${o.chip || ""}</div>
      <div class="sf-id__row">
        <h1 class="sf-id__code sf-mono">${esc(o.code)}</h1>
        ${tools}
      </div>
      ${
        o.part || o.name || route
          ? `<p class="sf-id__part">${o.part ? `<b class="sf-mono">${esc(o.part)}</b>` : ""}${
              o.name ? `<span>${esc(o.name)}</span>` : ""
            }${route}</p>`
          : ""
      }
    </header>`;
  }

  function plantRouteLabel(report) {
    const from = String((report && report.fromPlantName) || "").trim();
    const to = String((report && report.returnPlantName) || "").trim();
    if (!from && !to) return "";
    return `${from || "—"} → ${to || "—"}`;
  }

  /** A tappable upstream or downstream item.
   *  o: { href?, icon, title, mono?, sub?, val?, chip?, qr?, child? } */
  function row(o) {
    const tag = o.href ? "a" : "div";
    const main = `<${tag} class="sf-row__main"${o.href ? ` href="${esc(o.href)}"` : ""}>
        ${ico(o.icon || "chevron-right", 20, "sf-row__ico")}
        <span class="sf-row__body">
          <span class="sf-row__txt">
            <b${o.mono ? ' class="sf-mono"' : ""}>${esc(o.title)}</b>
            ${o.sub ? `<small>${esc(o.sub)}</small>` : ""}
          </span>
          ${
            o.val || o.chip
              ? `<span class="sf-row__end">${o.val ? `<span class="sf-row__val">${esc(o.val)}</span>` : ""}${o.chip || ""}</span>`
              : ""
          }
        </span>
        ${o.href ? ico("chevron-right", 20, "sf-row__chev") : ""}
      </${tag}>`;
    return `<div class="sf-row${o.child ? " sf-row--child" : ""}${o.qr ? " sf-row--split" : ""}${o.href ? "" : " sf-row--static"}">${main}${
      o.qr ? sf.qrButton(o.qr) : ""
    }</div>`;
  }

  /** Rows with everything past the first three behind "Show all (n)". `groups` are html strings. */
  function rowList(groups, limit) {
    const max = limit || 3;
    if (!groups.length) return "";
    const head = groups.slice(0, max).join("");
    const rest = groups.slice(max);
    return `<div class="sf-rows">${head}${
      rest.length
        ? `<div class="sf-rows__rest" hidden>${rest.join("")}</div>
           <button type="button" class="sf-show-all" data-show-all>
             ${ico("sort", 16)}Show all (${groups.length})
           </button>`
        : ""
    }</div>`;
  }

  function section(id, title, body, count) {
    return `<section class="sf-sec" id="${esc(id)}">
      <h2 class="sf-sec__title">${esc(title)}${count ? `<span class="sf-sec__n">${esc(count)}</span>` : ""}</h2>
      ${body}
    </section>`;
  }

  function emptyLine(text) {
    return `<p class="sf-sec__empty">${esc(text)}</p>`;
  }

  /** 7. Action bar: one primary action, everything else behind "More". */
  let overflow = [];
  let primaryAction = null;
  function actionBar(primary, more, title) {
    overflow = (more || []).filter(Boolean);
    primaryAction = primary || null;
    if (!bar) return;
    if (!primary && !overflow.length) {
      bar.hidden = true;
      bar.innerHTML = "";
      document.body.classList.remove("has-actionbar");
      return;
    }
    bar.dataset.title = title || "Actions";
    const primaryHtml = !primary
      ? ""
      : primary.onClick
        ? `<button type="button" class="sf-btn sf-btn--primary sf-btn--block" data-track-primary>
             ${ico(primary.icon)}${esc(primary.label)}
           </button>`
        : `<a class="sf-btn sf-btn--primary sf-btn--block" href="${esc(primary.href)}">
             ${ico(primary.icon)}${esc(primary.label)}
           </a>`;
    bar.innerHTML = `${primaryHtml}${
      overflow.length
        ? `<button type="button" class="sf-btn sf-btn--ghost${primary ? " sf-btn--icon" : " sf-btn--block"}" data-track-more aria-label="More actions">
             ${ico("more")}${primary ? "" : "Actions"}
           </button>`
        : ""
    }`;
    bar.hidden = false;
    document.body.classList.add("has-actionbar");
  }

  function paint(html) {
    root.innerHTML = html;
    root.classList.add("is-ready");
  }

  // —— Lot ————————————————————————————————————————————————————————————————
  function receiptRow(r, extra) {
    const id = num(r.qdId);
    if (!id) {
      return row({
        icon: KIND_META.inward.icon,
        title: `Received ${nos(r.qty)}`,
        sub: fmtDate(r.date),
        child: !!(extra && extra.child),
      });
    }
    const part = (extra && extra.partNo) || r.partNo || "";
    return row({
      href: r.returnPath || sf.paths.ret(id),
      icon: KIND_META.qa.icon,
      title: `QA QR ${id}`,
      sub: join([extra && extra.showPart ? part : "", nos(r.qty), fmtDate(r.date)]),
      chip: qaChip(r.qaStatus),
      child: !!(extra && extra.child),
      qr: {
        title: `QA QR ${id}`,
        sub: join([part, nos(r.qty)]),
        img: `/api/inward/return/${id}/qr.png`,
        code: (extra && extra.lotNo) || r.lotNo || "",
        printHref: r.printPath || `${sf.paths.ret(id)}/print`,
      },
    });
  }

  let lotSheet = null;

  function openLotSheet(title, sub, bodyHtml, icon) {
    if (!sf.sheetCreate) return;
    if (!lotSheet) lotSheet = sf.sheetCreate("sf-lot-sheet");
    lotSheet.classList.add("m-sheet--lot");
    lotSheet.innerHTML = `<button type="button" class="m-sheet__backdrop" aria-label="Close"></button>
      <div class="m-sheet__panel sf-lot-pop" role="dialog" aria-modal="true" aria-labelledby="sf-lot-sheet-title">
        <div class="sf-lot-pop__head">
          <span class="sf-lot-pop__mark" aria-hidden="true">${ico(icon || "package")}</span>
          <div>
            <h3 id="sf-lot-sheet-title">${esc(title)}</h3>
            ${sub ? `<p>${esc(sub)}</p>` : ""}
          </div>
          <button type="button" class="sf-lot-pop__x" data-sf-sheet-close aria-label="Close">${ico("x")}</button>
        </div>
        <div class="sf-lot-sheet__body">${bodyHtml || emptyLine("Nothing here.")}</div>
      </div>`;
    sf.sheetShow(lotSheet);
    const body = lotSheet.querySelector(".sf-lot-sheet__body");
    if (body && sf.waveEnter) sf.waveEnter(body, ".sf-row, .sf-lot-sup");
  }

  function stockChip(atSupplier, inHouse, hadActivity) {
    if (inHouse > 0 && atSupplier <= 0) return sf.statusChip("posted", "In the plant");
    if (atSupplier > 0 && inHouse <= 0) return sf.statusChip("transit", "At supplier");
    if (atSupplier > 0 && inHouse > 0) return sf.statusChip("partial", "Partly out");
    if (hadActivity) return sf.statusChip("pending", "None left");
    return sf.statusChip("pending", "No quantity");
  }

  function houseIcon(key) {
    if (key === "produced") return "factory";
    if (key === "needsQa") return "clipboard";
    return "layers";
  }

  function supplierSheetBody(suppliers) {
    if (!(suppliers || []).length) return emptyLine("Nothing at a supplier.");
    return `<div class="sf-lot-sheet__list">${suppliers
      .map((s) => {
        const dcs = (s.dcs || [])
          .map((dc) =>
            row({
              href: dc.path || (dc.reportNo ? sf.paths.dc(dc.reportNo) : ""),
              icon: KIND_META.dc.icon,
              title: dc.reportNo || "DC",
              mono: true,
              sub: join([dc.process, num(dc.openNos) ? `${fmtNum(dc.openNos)} open` : "", `${fmtNum(dc.receivedNos)} of ${fmtNum(dc.sentNos)} back`]),
              val: nos(dc.openNos),
              child: true,
            }),
          )
          .join("");
        return `<div class="sf-lot-sup">
          <div class="sf-lot-sup__head">
            <b>${esc(s.name || "Supplier")}</b>
            <span>${esc(nos(s.openNos))}</span>
          </div>
          ${dcs || emptyLine("No DC on record.")}
        </div>`;
      })
      .join("")}</div>`;
  }

  function houseSheetBody(rows) {
    if (!(rows || []).length) return emptyLine("Nothing in the plant.");
    return rowList(
      rows.map((p) =>
        row({
          href: p.href || "",
          icon: houseIcon(p.key),
          title: p.name || "Stage",
          sub: p.note || "",
          val: join([nos(p.nos), num(p.kg) ? kg(p.kg) : ""]),
        }),
      ),
      rows.length,
    );
  }

  function dispatchSheetBody(rows) {
    if (!(rows || []).length) return emptyLine("Nothing dispatched yet.");
    return rowList(
      rows.map((d) =>
        row({
          href: d.path || (num(d.dispatchId) ? `/sd/${d.dispatchId}` : ""),
          icon: KIND_META.dispatch.icon,
          title: d.invoiceNo || (num(d.dispatchId) ? `Dispatch ${d.dispatchId}` : "Invoice"),
          mono: !!(d.invoiceNo || num(d.dispatchId)),
          sub: join([d.customerName, fmtDate(d.date), d.pdirNo ? `PDIR ${d.pdirNo}` : ""]),
          val: nos(d.nos),
        }),
      ),
      rows.length,
    );
  }

  function weighSheetBody(origin) {
    return rowList(
      (origin || []).map((b) =>
        row({
          href: b.paths && b.paths.weigh,
          icon: "scale",
          title: (b.machine && b.machine.label) || "Bin card",
          sub: join([fmtDate(b.productionDate), shiftLabel(b.shiftCode), b.operatorLabel]),
          val: nos(b.producedQty),
        }),
      ),
      origin.length,
    );
  }

  function renderLot(d) {
    const lotNo = d.lotNo || CODE;
    const part = d.part || {};
    const origin = d.origin || [];
    const trail = d.trail || {};
    const stock = d.stock || {};
    const one = origin.length === 1 ? origin[0] : null;
    const producedNos = num(stock.producedNos != null ? stock.producedNos : d.producedQty);
    const producedKg = num(stock.producedKg != null ? stock.producedKg : d.weightKg);
    const events = trail.events || [];
    const atSupplier = num(stock.atSupplierNos);
    const inHouse = num(stock.inHouseNos != null ? stock.inHouseNos : d.inHouseNos);
    const dispatched = num(stock.dispatchedNos);
    const sentOut = num(stock.sentNos != null ? stock.sentNos : events.reduce((n, e) => n + num(e.qty), 0));
    const available = num(stock.availableNos != null ? stock.availableNos : Math.max(0, producedNos - sentOut));
    const qaPending = !!stock.productionQaPending || (stock.inHouse || []).some((p) => p.key === "produced");
    const suppliers = stock.suppliers || [];
    const houseRows = stock.inHouse || d.phases || [];
    const dispatchRows = stock.dispatches || [];
    const made = fmtDate(stock.madeOn || (origin[0] && origin[0].productionDate));
    const shift = origin.length === 1 ? shiftLabel(origin[0].shiftCode) : "";
    const producedSub = join([made, shift, origin.length ? plural(origin.length, "bin card") : ""]);
    const chip = stockChip(atSupplier, inHouse, events.length > 0 || origin.length > 0);

    const dcGroups = events.map((e) => {
      const head = row({
        href: e.path || sf.paths.dc(e.reportNo),
        icon: KIND_META.dc.icon,
        title: e.reportNo,
        mono: true,
        sub: join([e.supplierName, e.process, `${fmtNum(eventReceived(e))} of ${fmtNum(e.qty)} back`]),
        chip: dcChip(eventStage(e)),
        val: num(e.openQty) > 0 ? `${fmtNum(e.openQty)} open` : "",
      });
      const kids = (e.receipts || []).map((r) => receiptRow(r, { child: true, lotNo, partNo: part.partNo })).join("");
      return `<div class="sf-row-group">${head}${kids}</div>`;
    });

    paint(`
      ${identity({
        kicker: "Lot",
        code: lotNo,
        chip,
        part: part.partNo,
        name: part.partName,
        qr: one && one.paths && one.paths.qr
          ? { title: "Bin tag", sub: join([part.partNo, lotNo]), img: one.paths.qr, code: lotNo, printHref: one.paths.tag, pageHref: one.paths.tag }
          : null,
      })}
      <section class="sf-qty" id="sec-produced">
        <div class="sf-qty__top">
          <h2 class="sf-sec__title">Produced</h2>
          ${
            origin.length
              ? `<button type="button" class="sf-qty__more" data-lot-weigh>
                   More info${ico("chevron-right", 16)}
                 </button>`
              : ""
          }
        </div>
        <div class="sf-qty__pair">
          <p><b>${esc(fmtNum(producedNos))}</b><span>nos</span></p>
          <p><b>${esc(fmtNum(producedKg))}</b><span>kg</span></p>
        </div>
        ${producedSub ? `<p class="sf-qty__sub">${esc(producedSub)}</p>` : ""}
      </section>
      <section class="sf-where" id="sec-where" aria-label="Where the quantity is">
        <div class="sf-where__card sf-where__card--static${qaPending ? " has-tag" : ""}">
          ${qaPending ? `<span class="sf-where__tag">${esc("QA pending")}</span>` : ""}
          <span class="sf-where__label">Available</span>
          <b class="sf-where__val">${esc(fmtNum(available))}</b>
          <span class="sf-where__unit">nos</span>
          <span class="sf-where__hint">Left for outward</span>
        </div>
        <button type="button" class="sf-where__card" data-lot-supplier>
          <span class="sf-where__label">At supplier</span>
          <b class="sf-where__val">${esc(fmtNum(atSupplier))}</b>
          <span class="sf-where__unit">nos</span>
        </button>
        <button type="button" class="sf-where__card" data-lot-house>
          <span class="sf-where__label">In house</span>
          <b class="sf-where__val">${esc(fmtNum(inHouse))}</b>
          <span class="sf-where__unit">nos</span>
        </button>
        <button type="button" class="sf-where__card" data-lot-dispatch>
          <span class="sf-where__label">Dispatched</span>
          <b class="sf-where__val">${esc(fmtNum(dispatched))}</b>
          <span class="sf-where__unit">nos</span>
          <span class="sf-where__hint">To customer</span>
        </button>
      </section>
      ${section(
        "sec-activity",
        "Activity",
        dcGroups.length ? rowList(dcGroups) : emptyLine("Not sent out yet."),
        dcGroups.length > 1 ? dcGroups.length : "",
      )}
    `);

    root.querySelector("[data-lot-weigh]")?.addEventListener("click", () => {
      if (one && one.paths && one.paths.weigh) {
        nav.go(one.paths.weigh);
        return;
      }
      openLotSheet("Weighing cards", plural(origin.length, "bin card"), weighSheetBody(origin), "scale");
    });
    root.querySelector("[data-lot-supplier]")?.addEventListener("click", () => {
      openLotSheet("At supplier", nos(atSupplier), supplierSheetBody(suppliers), "truck");
    });
    root.querySelector("[data-lot-house]")?.addEventListener("click", () => {
      openLotSheet("In the plant", nos(inHouse), houseSheetBody(houseRows), "factory");
    });
    root.querySelector("[data-lot-dispatch]")?.addEventListener("click", () => {
      openLotSheet("Dispatched", nos(dispatched), dispatchSheetBody(dispatchRows), "truck");
    });

    actionBar(null, []);
    return { title: lotNo, sub: join([part.partNo, producedNos ? nos(producedNos) : ""]) };
  }

  // —— DC —————————————————————————————————————————————————————————————————
  function dcDetailsBody(report, stage, lines) {
    const eway =
      report.eWayBillNo && report.eWayBillNo !== "NA"
        ? join([report.eWayBillNo, report.eWayDate && report.eWayDate !== "NA" ? fmtDate(report.eWayDate) : ""])
        : "";
    const lineList = lines
      .map(
        (ln) => `<li><b class="sf-mono">${esc(ln.partNo)}</b>${ln.lotNo ? ` <span>${esc(ln.lotNo)}</span>` : ""}
          <small>${esc(join([ln.process, nos(ln.qty), kg(ln.kgQty), ln.remarks]))}</small></li>`,
      )
      .join("");
    const details =
      sf.kv([
        { label: "From", value: report.fromPlantName },
        { label: "Return to", value: report.returnPlantName },
        { label: "Supplier", value: report.supplierName },
        { label: "E-Way bill", value: eway, mono: true },
        { label: "Value", value: num(report.totalValue) ? `Rs ${fmtNum(report.totalValue)}` : "" },
        { label: "Stage", value: stage.label },
      ]) + (lineList ? `<ul class="sf-linelist" aria-label="Lines">${lineList}</ul>` : "");
    return details || emptyLine("No extra details.");
  }

  function renderDc(d) {
    const report = d.report;
    const receipts = d.receipts || [];
    const lines = report.lines || [];
    const no = report.reportNo || CODE;
    const stage = sf.dcStage(report, { withInward: true });
    const needsQa = receipts.filter((r) => qaOpen(r.qaStatus)).length;
    const sent = lines.reduce((n, ln) => n + num(ln.qty), 0);
    const got = lines.reduce((n, ln) => n + num(ln.receivedQty), 0);
    const openNos = lines.reduce((n, ln) => n + num(ln.openQty), 0);
    const hasOpen = lines.some((ln) => num(ln.openQty) > 0);
    const internal = !!report.internal || String(no).toUpperCase().startsWith("INT/");
    const out =
      internal || String(report.dispatchStage || "").toLowerCase() === "dispatched";
    const printPath = report.printPath || sf.paths.dcPrint(no);
    const weight = has(report.totalWt) && num(report.totalWt) ? num(report.totalWt) : lines.reduce((n, ln) => n + num(ln.kgQty), 0);
    const sentSub = join([fmtDate(report.date), report.supplierName]);

    const lots = [];
    lines.forEach((ln) => {
      const lot = String(ln.lotNo || "").trim();
      const key = lot || `part:${ln.partNo}`;
      let hit = lots.find((x) => x.key === key);
      if (!hit) {
        hit = { key, lot, partNo: ln.partNo, process: ln.process, qty: 0, received: 0, open: 0 };
        lots.push(hit);
      }
      hit.qty += num(ln.qty);
      hit.received += num(ln.receivedQty);
      hit.open += num(ln.openQty);
      if (!hit.process && ln.process) hit.process = ln.process;
    });

    const usedReceipts = new Set();
    const lotGroups = lots.map((x) => {
      const kids = [];
      receipts.forEach((r) => {
        const rLot = String(r.lotNo || "").trim();
        const match = x.lot ? rLot === x.lot : !rLot && String(r.partNo || "") === String(x.partNo || "");
        if (!match) return;
        usedReceipts.add(r);
        kids.push(receiptRow(r, { child: true, showPart: !x.lot, lotNo: x.lot, partNo: x.partNo }));
      });
      if (out && x.open > 0) {
        kids.push(
          row({
            icon: "clock",
            title: internal ? "Still in transit" : "Still at supplier",
            sub: join([x.partNo, x.process]),
            val: nos(x.open),
            child: true,
          }),
        );
      }
      const stageKey = x.received <= 0 ? (out || x.open > 0 ? (internal ? "ready" : "dispatched") : "eway") : x.open > 0 ? "partial" : "received";
      const head = row({
        href: x.lot ? sf.paths.lot(x.lot) : "",
        icon: KIND_META.lot.icon,
        title: x.lot || x.partNo,
        mono: true,
        sub: join([x.lot ? x.partNo : "", x.process, x.received > 0 ? `${fmtNum(x.received)} of ${fmtNum(x.qty)} back` : ""]),
        chip: dcChip(stageKey),
        val: x.open > 0 ? `${fmtNum(x.open)} open` : nos(x.qty),
      });
      return `<div class="sf-row-group">${head}${kids.join("")}</div>`;
    });
    const orphanReceipts = receipts.filter((r) => !usedReceipts.has(r)).map((r) => receiptRow(r, { showPart: true }));
    const activity = lotGroups.concat(orphanReceipts);
    const activityEmpty = {
      eway: "Waiting for the E-Way bill. Nothing has left yet.",
      security: "Waiting at the gate. Nothing has left yet.",
      dispatched: "At the supplier. Nothing received yet.",
      ready: "Ready to receive. Nothing received yet.",
    }[stage.key];

    const canReceive = !!perms.inward && hasOpen && out;
    paint(`
      ${identity({
        kicker: internal ? "Transfer" : "DC",
        code: no,
        chip: dcChip(stage.key),
        name: report.supplierName,
        route: plantRouteLabel(report),
        action: canReceive
          ? { href: sf.paths.inwardReceive(no), label: "Receive inward", short: "Receive", icon: "inbox" }
          : null,
        qr: {
          title: no,
          sub: report.supplierName,
          img: `/api/outward/dc/${no}/qr.png`,
          code: no,
          printHref: printPath,
          pageHref: printPath,
        },
      })}
      <section class="sf-qty" id="sec-sent">
        <div class="sf-qty__top">
          <h2 class="sf-sec__title">Sent</h2>
          <button type="button" class="sf-qty__more" data-dc-more>
            More info${ico("chevron-right", 16)}
          </button>
        </div>
        <div class="sf-qty__pair">
          <p><b>${esc(fmtNum(sent))}</b><span>nos</span></p>
          <p><b>${esc(fmtNum(weight))}</b><span>kg</span></p>
        </div>
        ${sentSub ? `<p class="sf-qty__sub">${esc(sentSub)}</p>` : ""}
      </section>
      <section class="sf-where" id="sec-where" aria-label="Where the quantity is">
        <div class="sf-where__card sf-where__card--static${out && openNos > 0 ? " has-tag" : ""}">
          ${out && openNos > 0 ? `<span class="sf-where__tag">${esc(internal ? "In transit" : "At supplier")}</span>` : ""}
          <span class="sf-where__label">Open</span>
          <b class="sf-where__val">${esc(fmtNum(openNos))}</b>
          <span class="sf-where__unit">nos</span>
          <span class="sf-where__hint">Still out</span>
        </div>
        <div class="sf-where__card sf-where__card--static${needsQa ? " has-tag" : ""}">
          ${needsQa ? `<span class="sf-where__tag">${esc("Needs QA")}</span>` : ""}
          <span class="sf-where__label">Back</span>
          <b class="sf-where__val">${esc(fmtNum(got))}</b>
          <span class="sf-where__unit">nos</span>
          <span class="sf-where__hint">${esc(`of ${fmtNum(sent)} sent`)}</span>
        </div>
      </section>
      ${section(
        "sec-activity",
        "Activity",
        activity.length ? rowList(activity) : emptyLine(activityEmpty || "No lots or receipts yet."),
        lotGroups.length > 1 ? lotGroups.length : "",
      )}
    `);

    root.querySelector("[data-dc-more]")?.addEventListener("click", () => {
      openLotSheet(no, join([report.supplierName, fmtDate(report.date)]), dcDetailsBody(report, stage, lines), "truck");
    });

    actionBar(null, [], no);
    return { title: no, sub: join([report.supplierName, fmtDate(report.date)]) };
  }

  // —— Complete QA sheet (same markup/CSS as Inward; stays on this page) ————
  const qaSheetEl = document.getElementById("in-qa-sheet");
  let qaWired = false;
  let qaBusy = false;
  let qaChoice = "";
  let qaReceipt = null;
  let qaStages = [];
  let qaReload = null;
  const QA_PILL = {
    A: "in-qa-pill--accepted",
    R: "in-qa-pill--disposition",
  };

  function qaStageOptionsHtml() {
    const opts = [`<option value="">--select--</option>`].concat(
      (qaStages || []).map((st) => {
        const id = Number(st.id) || 0;
        return `<option value="${esc(id)}">${esc(st.name || id)}</option>`;
      }),
    );
    return opts.join("");
  }

  function setQaStatus(msg, focusEl) {
    const el = document.getElementById("in-qa-sheet-status");
    if (el) el.textContent = msg || "";
    qaSheetEl?.querySelectorAll(".in-sheet__field.is-invalid").forEach((f) => f.classList.remove("is-invalid"));
    if (!msg || !focusEl) return;
    const field = focusEl.closest?.(".in-sheet__field");
    if (field) field.classList.add("is-invalid");
    try {
      focusEl.focus({ preventScroll: false });
    } catch (_) {
      focusEl.focus?.();
    }
  }

  function setQaChoice(status) {
    qaChoice = status === "A" || status === "R" ? status : "";
    qaSheetEl?.querySelectorAll(".in-qa-pill").forEach((pill) => {
      const key = pill.getAttribute("data-qa");
      const on = key === qaChoice;
      pill.classList.toggle("is-on", on);
      pill.setAttribute("aria-pressed", on ? "true" : "false");
      pill.classList.toggle(QA_PILL.A, on && key === "A");
      pill.classList.toggle(QA_PILL.R, on && key === "R");
    });
    const stageWrap = document.getElementById("in-qa-sheet-stage-wrap");
    const remarksWrap = document.getElementById("in-qa-sheet-remarks-wrap");
    const stageEl = document.getElementById("in-qa-sheet-next-stage");
    const showStage = qaChoice === "A";
    const showFields = qaChoice === "A" || qaChoice === "R";
    if (stageWrap) stageWrap.hidden = !showStage;
    if (remarksWrap) remarksWrap.hidden = !showFields;
    if (stageEl) {
      stageEl.disabled = !showStage;
      if (!showStage) stageEl.value = "";
    }
    setQaStatus("");
  }

  function closeCompleteQa() {
    if (!qaSheetEl || qaSheetEl.hidden) {
      qaReceipt = null;
      qaChoice = "";
      return;
    }
    window.SFNav?.overlay.close("in-qa-sheet");
    qaSheetEl.classList.add("is-closing");
    window.setTimeout(() => {
      qaSheetEl.hidden = true;
      qaSheetEl.classList.remove("is-closing");
      document.body.classList.remove("m-sheet-open");
      qaReceipt = null;
      qaChoice = "";
      setQaStatus("");
    }, 160);
  }

  function wireCompleteQa() {
    if (!qaSheetEl || qaWired) return;
    qaWired = true;
    document.getElementById("in-qa-sheet-backdrop")?.addEventListener("click", () => closeCompleteQa());
    document.getElementById("in-qa-sheet-close")?.addEventListener("click", () => closeCompleteQa());
    document.getElementById("in-qa-sheet-cancel")?.addEventListener("click", () => closeCompleteQa());
    document.getElementById("in-qa-sheet-save")?.addEventListener("click", () => {
      void saveCompleteQa();
    });
    qaSheetEl.querySelectorAll(".in-qa-pill").forEach((pill) => {
      pill.addEventListener("click", () => setQaChoice(pill.getAttribute("data-qa") || ""));
    });
    qaSheetEl.addEventListener("input", () => {
      if (document.getElementById("in-qa-sheet-status")?.textContent) setQaStatus("");
    });
    qaSheetEl.addEventListener("change", () => {
      if (document.getElementById("in-qa-sheet-status")?.textContent) setQaStatus("");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && qaSheetEl && !qaSheetEl.hidden) closeCompleteQa();
    });
  }

  async function openCompleteQa(receipt) {
    if (!qaSheetEl || !receipt) return;
    wireCompleteQa();
    qaReceipt = receipt;
    const rn = String(receipt.reportNo || "").trim();
    qaStages = [];
    if (rn) {
      try {
        const dc = await ApiClient.getInwardDc(rn);
        qaStages = Array.isArray(dc?.stages) ? dc.stages : [];
      } catch (_) {
        qaStages = [];
      }
    }
    const partEl = document.getElementById("in-qa-sheet-part");
    const offeredEl = document.getElementById("in-qa-sheet-offered");
    const metaEl = document.getElementById("in-qa-sheet-meta");
    const stageEl = document.getElementById("in-qa-sheet-next-stage");
    const remarksEl = document.getElementById("in-qa-sheet-remarks");
    const qty = num(receipt.offeredQty || receipt.qty);
    const kgQty = num(receipt.kgQty);
    if (partEl) partEl.textContent = receipt.partNo || "—";
    if (offeredEl) offeredEl.textContent = `Offered ${qty} / ${kgQty} kg`;
    if (metaEl) {
      const bits = [`QR ${receipt.qdId}`];
      if (receipt.lotNo) bits.push(`Lot ${receipt.lotNo}`);
      metaEl.textContent = bits.join(" · ");
    }
    if (stageEl) stageEl.innerHTML = qaStageOptionsHtml();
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
    if (receivedKgEl) receivedKgEl.value = String(kgQty);
    setQaChoice("");
    qaSheetEl.hidden = false;
    document.body.classList.add("m-sheet-open");
    window.SFNav?.overlay.open("in-qa-sheet", () => closeCompleteQa());
  }

  async function saveCompleteQa() {
    if (!qaReceipt || qaBusy) return;
    const qdId = num(qaReceipt.qdId);
    if (!qdId) {
      setQaStatus("Missing QR id");
      return;
    }
    if (qaChoice !== "A" && qaChoice !== "R") {
      setQaStatus("Select Accept or Disposition");
      return;
    }
    const stageEl = document.getElementById("in-qa-sheet-next-stage");
    const remarksEl = document.getElementById("in-qa-sheet-remarks");
    const nextStage = Number(stageEl?.value) || 0;
    const qaRemarks = String(remarksEl?.value || "").trim();
    if (qaChoice === "A" && nextStage <= 0) {
      setQaStatus("Next Stage is required when Accept", stageEl);
      return;
    }
    if (!qaRemarks) {
      setQaStatus("QA remarks are required", remarksEl);
      return;
    }
    const payload = {
      qaStatus: qaChoice,
      nextStage: qaChoice === "A" ? nextStage : 0,
      qaRemarks,
    };
    const receivedWrap = document.getElementById("in-qa-sheet-received-wrap");
    if (receivedWrap && !receivedWrap.hidden) {
      const receivedQtyEl = document.getElementById("in-qa-sheet-received-qty");
      const receivedKgEl = document.getElementById("in-qa-sheet-received-kg");
      const receivedQtyRaw = String(receivedQtyEl?.value ?? "").trim();
      const receivedKgRaw = String(receivedKgEl?.value ?? "").trim();
      if (receivedQtyRaw === "" || receivedKgRaw === "") {
        setQaStatus("Enter received quantity in nos and kg", receivedQtyRaw === "" ? receivedQtyEl : receivedKgEl);
        return;
      }
      const receivedQty = Number(receivedQtyRaw);
      const receivedKg = Number(receivedKgRaw);
      const offered = Number(qaReceipt.offeredQty || qaReceipt.qty) || 0;
      if (!Number.isFinite(receivedQty) || receivedQty < 0 || !Number.isInteger(receivedQty)) {
        setQaStatus("Received quantity must be a whole number", receivedQtyEl);
        return;
      }
      if (receivedQty > offered) {
        setQaStatus(`Received quantity cannot exceed offered quantity (${offered})`, receivedQtyEl);
        return;
      }
      if (!Number.isFinite(receivedKg) || receivedKg < 0) {
        setQaStatus("Received kg cannot be negative", receivedKgEl);
        return;
      }
      payload.qaReceivedQty = receivedQty;
      payload.qaReceivedKg = receivedKg;
    }
    qaBusy = true;
    setQaStatus("Saving QA…");
    const savedChoice = qaChoice;
    try {
      await ApiClient.completeInwardQa(qdId, payload);
      closeCompleteQa();
      if (typeof qaReload === "function") await qaReload();
      setStatus(savedChoice === "A" ? `QR ${qdId} accepted` : `QR ${qdId} sent to disposition`);
    } catch (err) {
      setQaStatus(err.message || "Could not save QA");
    } finally {
      qaBusy = false;
    }
  }

  // —— QA QR ——————————————————————————————————————————————————————————————
  function qaDetailsBody(r, d, open) {
    const status = String(r.qaStatus || "").trim().toUpperCase();
    const outcomeLabel = status === "R" ? "Disposition qty" : "Accepted";
    return (
      sf.kv([
        { label: "Received on", value: fmtDate(r.date) },
        { label: "Supplier", value: r.supplierName },
        { label: "Process", value: r.process },
        { label: "DC", value: r.reportNo, mono: true },
        { label: "Offered to QA", value: num(r.offeredQty) ? nos(r.offeredQty) : "" },
        { label: outcomeLabel, value: !open && has(r.receivedQty) ? nos(r.receivedQty) : "" },
        { label: "QA date", value: open ? "" : fmtDate(d.qaDate) },
        { label: "QA remarks", value: d.qaRemarks },
        { label: "Receipt remarks", value: r.remarks },
      ]) || emptyLine("No extra details.")
    );
  }

  /**
   * What happened to this QR, oldest first: received → QA → into the stage →
   * where it went. Only moves the records tie to this QR are shown as its own;
   * once its pieces were mixed with other stock, the lot's moves are shown instead.
   */
  function qaTimeline(r, d, o) {
    const p = d.paths || {};
    const steps = [];
    steps.push(
      row({
        icon: "inbox",
        title: "Received",
        sub: join([r.supplierName, r.process]),
        val: fmtDate(r.date),
      }),
    );
    if (o.open) {
      steps.push(row({ icon: "clock", title: "Waiting for QA", sub: `${nos(o.offered)} offered` }));
      return steps;
    }
    if (o.status === "R") {
      steps.push(
        row({
          icon: "alert-circle",
          title: "Sent for disposition",
          sub: join([nos(o.qty), d.qaRemarks]),
          val: fmtDate(d.qaDate),
        }),
      );
      return steps;
    }
    steps.push(
      row({
        icon: "check-circle",
        title: "QA accepted",
        sub: o.stageName ? `Sent to ${o.stageName}` : "",
        val: fmtDate(d.qaDate),
      }),
    );
    const stage = o.stageName || "next stage";
    const ss = d.stageStock && d.stageStock.traced ? d.stageStock : null;
    steps.push(
      row({
        icon: "log-in",
        title: `Into ${stage}`,
        sub: nos(ss ? ss.bookedNos : o.qty),
        val: ss ? fmtDate(ss.inDate) : "",
      }),
    );
    const exact = !ss || ss.exact !== false;
    const still = ss ? num(ss.stillNos) : num(o.qty);
    const qaWord = (s) => (s === "A" ? "Accepted" : s === "R" ? "Disposition" : "QA pending");

    /** Rows for one move out of the stage. lot: the whole lot's move, no share for this QR. */
    function moveRows(out, lot) {
      const rows = [];
      if (out.kind === "dispatch") return rows;
      if (!out.reportNo) return rows;
      const share = lot
        ? nos(out.dcNos || out.outNos)
        : num(out.dcNos) > num(out.nos)
          ? `${nos(out.nos)} of ${nos(out.dcNos)} on this DC`
          : nos(out.nos);
      rows.push(
        row({
          href: out.path,
          icon: KIND_META.dc.icon,
          title: `${lot ? "Lot sent" : "Sent"} on ${out.reportNo}`,
          mono: true,
          sub: join([share, out.supplierName, out.process]),
          val: fmtDate(out.date),
          child: lot,
        }),
      );
      for (const back of out.returns || []) {
        rows.push(
          row({
            href: back.path,
            icon: KIND_META.qa.icon,
            title: `Back as QA QR ${back.qdId}`,
            sub: join([nos(back.nos), qaWord(back.qaStatus)]),
            val: fmtDate(back.date),
            child: true,
          }),
        );
      }
      if (out.openNos !== null && out.openNos !== undefined && num(out.openNos) > 0) {
        const mixedDc = lot || num(out.dcNos) > num(out.nos);
        rows.push(
          row({
            icon: "clock",
            title: "Not back yet",
            sub: mixedDc
              ? `${nos(out.openNos)} open on this DC (all QRs on it)`
              : `${nos(out.openNos)} still at ${out.supplierName || "supplier"}`,
            child: true,
          }),
        );
      }
      return rows;
    }

    /** One invoice row per dispatch, under a "Dispatched" step. Opens the posted dispatch card. */
    function invoiceRows(list, lot) {
      return list.map((out) => {
        const share = lot
          ? nos(out.outNos)
          : num(out.outNos) > num(out.nos)
            ? `${nos(out.nos)} of ${nos(out.outNos)} on this invoice`
            : nos(out.nos);
        return row({
          href: out.path || (num(out.sdId) ? `/sd/${encodeURIComponent(out.sdId)}` : ""),
          icon: "file-text",
          title: out.invoiceNo || "Invoice",
          mono: true,
          sub: join([share, out.customerName, out.pdirNo ? `PDIR ${out.pdirNo}` : ""]),
          val: fmtDate(out.date),
          child: true,
        });
      });
    }
    function dispatchedStep(list, sub) {
      return row({ icon: "send", title: "Dispatched", sub, val: fmtDate(list[0].date) });
    }
    const invoiceCount = (n) => (n === 1 ? "1 invoice" : `${n} invoices`);

    // This QR's own moves: each one is exactly this QR's pieces.
    const outs = ss && Array.isArray(ss.outs) ? ss.outs : [];
    for (const out of outs) steps.push(...moveRows(out, false));
    const myDispatches = outs.filter((x) => x.kind === "dispatch");
    if (myDispatches.length) {
      const total = myDispatches.reduce((t, x) => t + num(x.nos), 0);
      steps.push(dispatchedStep(myDispatches, `${nos(total)} on ${invoiceCount(myDispatches.length)}`));
      steps.push(...invoiceRows(myDispatches, false));
    }
    const inPlant = outs.filter((x) => !x.reportNo && x.kind !== "dispatch");
    const inPlantNos = inPlant.reduce((t, x) => t + num(x.nos), 0);
    if (inPlantNos > 0) {
      const last = inPlant[inPlant.length - 1].date;
      steps.push(
        row({
          icon: "log-out",
          title: `Moved on from ${stage}`,
          sub: `${nos(inPlantNos)} within the plant`,
          val: last ? `by ${fmtDate(last)}` : "",
        }),
      );
    }

    if (exact) {
      if (still > 0) {
        steps.push(row({ icon: "history", title: `Still at ${stage}`, sub: nos(still) }));
      }
      // The lot reaching FG only adds something when this QR went in elsewhere and
      // the lot got to FG after it (otherwise it is either "Into FG" again or older news).
      const intoFg = String(o.stageName || "").trim().toUpperCase() === "FG";
      const fgAfter = !ss || !ss.inDate || !d.lotFg || String(d.lotFg.date || "") >= String(ss.inDate);
      if (inPlantNos > 0 && !intoFg && fgAfter && d.lotFg && num(d.lotFg.nos) > 0) {
        steps.push(
          row({
            href: p.lot,
            icon: "package",
            title: "Lot reached FG",
            sub: `${nos(d.lotFg.nos)} · whole lot, all QRs`,
            val: fmtDate(d.lotFg.date),
          }),
        );
      }
      return steps;
    }

    // Past here the records do not say whose pieces moved: show the lot's moves only.
    const shared = (ss.sharedWith || []).map((id) => `QR ${id}`);
    const sharedText = shared.length
      ? `Shared with ${shared.slice(0, 3).join(", ")}${shared.length > 3 ? ` +${shared.length - 3}` : ""}`
      : "Shared with other stock";
    const lotOuts = Array.isArray(ss.lotOuts) ? ss.lotOuts : [];
    const lotDispatches = lotOuts.filter((x) => x.kind === "dispatch");
    if (lotDispatches.length && lotDispatches.length === lotOuts.length) {
      // Everything that left the stage was dispatched: say so, for the whole lot.
      const total = lotDispatches.reduce((t, x) => t + num(x.outNos), 0);
      steps.push(
        dispatchedStep(
          lotDispatches,
          `Whole lot · ${nos(total)} on ${invoiceCount(lotDispatches.length)} · ${sharedText.toLowerCase().replace(/qr /g, "QR ")}`,
        ),
      );
      steps.push(...invoiceRows(lotDispatches, true));
    } else {
      steps.push(
        row({
          href: p.lot,
          icon: "split",
          title: `Mixed with other stock at ${stage}`,
          sub: `${sharedText}. Moves below are for the whole lot.`,
          val: fmtDate(ss.mixedDate),
        }),
      );
      for (const out of lotOuts) steps.push(...moveRows(out, true));
      steps.push(...invoiceRows(lotDispatches, true));
    }
    const lotInPlant = lotOuts.filter((x) => !x.reportNo && x.kind !== "dispatch");
    const lotInPlantNos = lotInPlant.reduce((t, x) => t + num(x.outNos), 0);
    if (lotInPlantNos > 0) {
      const last = lotInPlant[lotInPlant.length - 1].date;
      steps.push(
        row({
          icon: "log-out",
          title: `Lot moved on from ${stage}`,
          sub: `${nos(lotInPlantNos)} within the plant`,
          val: last ? `by ${fmtDate(last)}` : "",
          child: true,
        }),
      );
    }
    if (num(ss.lotAtStageNos) > 0) {
      steps.push(
        row({
          icon: "history",
          title: `Lot still at ${stage}`,
          sub: `${nos(ss.lotAtStageNos)} · all QRs`,
          child: true,
        }),
      );
    }
    return steps;
  }

  /** Laser welding on a QA tag: pieces inspected so far, each step, and the bins made. */
  function lwSection(lw) {
    if (!lw) return "";
    const done = Math.max(0, num(lw.qty) - num(lw.remaining));
    const pct = num(lw.qty) ? Math.min(100, Math.round((done / num(lw.qty)) * 100)) : 0;
    const head = `
      <div class="sf-lw-head">
        <p class="sf-lw-head__nums"><b>${esc(fmtNum(lw.remaining))}</b> of ${esc(fmtNum(lw.qty))} left to inspect</p>
        <span class="sf-lw-bar" aria-hidden="true"><span style="width:${pct}%"></span></span>
      </div>`;
    const steps = (lw.events || []).slice().reverse().map((e) => {
      const bits = [];
      if (e.status === "open") bits.push("running");
      else {
        if (e.in) bits.push(`${fmtNum(e.in)} in`);
        if (e.ok) bits.push(`${fmtNum(e.ok)} ${e.task === "packing" ? "packed" : e.task === "qa_disposition" ? "passed" : "OK"}`);
        if (e.qa) bits.push(`${fmtNum(e.qa)} QA`);
        if (e.scrap) bits.push(`${fmtNum(e.scrap)} scrap`);
        if (e.rework) bits.push(`${fmtNum(e.rework)} rework`);
      }
      const when = String(e.endedAt || e.startedAt || "").replace("T", " ").slice(0, 16);
      return row({
        icon: LW_TASK_ICON[e.task] || "factory",
        title: `${e.taskLabel}${e.fromBin ? " · from bin" : ""}`,
        sub: join([e.operatorName, when, e.minutes ? `${e.minutes} min` : ""]),
        val: bits.join(" · "),
        chip: e.status === "open" ? sf.statusChip("waiting", "Running") : "",
      });
    });
    const bins = (lw.bins || []).map((b) =>
      row({
        icon: "package",
        title: `${b.kindLabel} bin`,
        sub: join([`from ${b.fromTask}`, b.lotNo]),
        val: `${fmtNum(b.remaining)} of ${fmtNum(b.qty)} left`,
        href: b.path,
        qr: perms.lw
          ? { title: `${b.kindLabel} bin`, sub: join([b.partNo, `${fmtNum(b.qty)} nos`]), img: `/api/lw-floor/bin-qr/${b.code}.png`, code: b.lotNo, printHref: `/lw/bins?codes=${encodeURIComponent(b.code)}`, pageHref: `/lw/bins?codes=${encodeURIComponent(b.code)}` }
          : null,
      }),
    );
    return `
      ${section("sec-lw", "Laser welding", `${head}${steps.length ? rowList(steps, 4) : emptyLine("No laser welding steps yet.")}`)}
      ${bins.length ? section("sec-lw-bins", "Bin tags from this QA tag", rowList(bins, 4), bins.length) : ""}`;
  }

  function renderQa(d) {
    const r = d.receipt || {};
    const p = d.paths || {};
    const id = r.qdId || CODE;
    const status = String(r.qaStatus || "").trim().toUpperCase();
    const open = qaOpen(status);
    const offered = num(r.offeredQty) || num(r.qty);
    const qty = open ? offered : num(has(r.receivedQty) ? r.receivedQty : r.qty);
    const stageName = d.nextStageName || r.nextStageName || (num(r.nextStage) ? `Stage ${r.nextStage}` : "");
    const receivedSub = join([fmtDate(r.date), r.supplierName, r.process]);
    // QA card: status word big, then where it went and when, one line each.
    const qa = open
      ? { val: "Pending", lines: [`${nos(offered)} offered`], tone: "warn" }
      : status === "R"
        ? { val: "Disposition", lines: [join([nos(qty), d.qaRemarks]), fmtDate(d.qaDate)], tone: "danger" }
        : { val: "Accepted", lines: [stageName ? `Sent to ${stageName}` : nos(qty), fmtDate(d.qaDate)], tone: "ok" };

    const related = [];
    if (r.reportNo) {
      related.push(
        row({ href: p.dc, icon: KIND_META.dc.icon, title: r.reportNo, mono: true, sub: join([r.supplierName, r.process]) }),
      );
    }
    if (r.lotNo) {
      related.push(row({ href: p.lot, icon: KIND_META.lot.icon, title: r.lotNo, mono: true, sub: "Parent lot" }));
    }
    const timeline = qaTimeline(r, d, { status, open, offered, qty, stageName });


    paint(`
      ${identity({
        kicker: "QA QR",
        code: String(id),
        chip: qaChip(status),
        part: r.partNo,
        name: r.partName,
        action:
          perms.inward && open
            ? { label: "Complete QA", short: "QA", icon: "clipboard", onClick: true }
            : null,
        qr: { title: `QA QR ${id}`, sub: join([r.partNo, nos(r.qty)]), img: p.qr, code: r.lotNo, printHref: p.print, pageHref: p.print },
      })}
      <div class="sf-qa-top">
      <section class="sf-qty" id="sec-received">
        <div class="sf-qty__top">
          <h2 class="sf-sec__title">Received</h2>
          <button type="button" class="sf-qty__more" data-qa-more>
            More info${ico("chevron-right", 16)}
          </button>
        </div>
        <div class="sf-qty__pair">
          <p><b>${esc(fmtNum(r.qty))}</b><span>nos</span></p>
          <p><b>${esc(fmtNum(r.kgQty))}</b><span>kg</span></p>
        </div>
        ${receivedSub ? `<p class="sf-qty__sub">${esc(receivedSub)}</p>` : ""}
      </section>
      <section class="sf-where sf-where--qa" id="sec-outcome" aria-label="QA status">
        <div class="sf-where__card sf-where__card--static sf-where__card--${qa.tone}">
          <span class="sf-where__label">QA</span>
          <b class="sf-where__val sf-where__val--text">${esc(qa.val)}</b>
          ${qa.lines.filter(Boolean).map((t) => `<span class="sf-where__hint">${esc(t)}</span>`).join("")}
        </div>
      </section>
      </div>
      ${section("sec-timeline", "Timeline", rowList(timeline, timeline.length))}
      ${lwSection(d.laserWelding)}
      ${section("sec-related", "Related", related.length ? rowList(related) : emptyLine("No DC or lot on record."))}
    `);

    root.querySelector("[data-qa-more]")?.addEventListener("click", () => {
      openLotSheet(`QA QR ${id}`, join([r.partNo, nos(r.qty)]), qaDetailsBody(r, d, open), "clipboard");
    });
    root.querySelector("[data-id-action]")?.addEventListener("click", () => {
      void openCompleteQa(r);
    });

    actionBar(null, []);
    return { title: `QA QR ${id}`, sub: join([r.partNo, r.reportNo]) };
  }

  // —— Laser welding bin QR ——————————————————————————————————————————————————
  const LW_TASK_ICON = {
    inspection: "eye", qa_disposition: "alert-circle", packing: "boxes",
    sub_assembly: "layers", sa_inspection: "eye", sa_rework: "refresh",
    laser_welding: "zap", lw_cleaning: "sun", lw_inspection: "eye", lw_rework: "refresh",
  };

  function lwQty(e) {
    if (!e || e.status === "open") return "";
    const bits = [];
    if (e.in) bits.push(`${fmtNum(e.in)} in`);
    if (e.ok) bits.push(`${fmtNum(e.ok)} ${e.task === "packing" ? "packed" : e.task === "qa_disposition" ? "passed" : "OK"}`);
    if (e.qa) bits.push(`${fmtNum(e.qa)} QA`);
    if (e.scrap) bits.push(`${fmtNum(e.scrap)} scrap`);
    if (e.rework) bits.push(`${fmtNum(e.rework)} rework`);
    return bits.join(" · ");
  }

  function lwWhen(e) {
    return String((e && (e.endedAt || e.startedAt)) || "").replace("T", " ").slice(0, 16);
  }

  function lwBinQr(b) {
    if (!perms.lw) return null;
    const print = `/lw/bins?codes=${encodeURIComponent(b.code)}`;
    return {
      title: `${b.kindLabel} bin`,
      sub: join([b.partNo, `${fmtNum(b.qty)} nos`]),
      img: `/api/lw-floor/bin-qr/${b.code}.png`,
      code: b.lotNo || "",
      printHref: print,
      pageHref: print,
      trackHref: b.path,
    };
  }

  function lwBinRow(b, child) {
    return row({
      href: b.path,
      icon: "package",
      title: `${b.kindLabel} bin`,
      sub: join([b.process, b.lotNo]),
      val: b.kind === "pk" ? nos(b.qty) : `${fmtNum(b.remaining)} of ${fmtNum(b.qty)} left`,
      child: !!child,
      qr: lwBinQr(b),
    });
  }

  function lwStepRow(e, extra) {
    return row({
      icon: LW_TASK_ICON[e.task] || "factory",
      title: e.taskLabel,
      sub: join([e.operatorName, lwWhen(e), e.minutes ? `${e.minutes} min` : ""]),
      val: lwQty(e),
      chip: e.status === "open" ? sf.statusChip("waiting", "Running") : "",
      ...(extra || {}),
    });
  }

  function binProgress(b) {
    const qty = num(b.qty);
    if (!qty || b.kind === "pk") return "";
    const left = Math.max(0, Math.min(qty, num(b.remaining)));
    const pct = Math.min(100, Math.round(((qty - left) / qty) * 100));
    return `
        <div class="sf-bin-progress">
          <p class="sf-bin-progress__nums"><b>${esc(fmtNum(left))}</b> of ${esc(fmtNum(qty))} left</p>
          <span class="sf-lw-bar" role="progressbar" aria-label="Pieces taken out of this bin" aria-valuemin="0" aria-valuemax="${qty}" aria-valuenow="${qty - left}"><span style="width:${pct}%"></span></span>
        </div>`;
  }

  function renderLwBin(d) {
    const b = d.bin || {};
    const src = d.source;
    const chipKind = { waiting: "waiting", working: "pending", partial: "partial", empty: "done", packed: "posted" }[d.state] || "waiting";
    // /lw can start the next floor step from any waiting bin that still has pieces.
    const workable = perms.lw && b.kind !== "pk" && b.next && b.next !== "Finished goods"
      && num(b.remaining) > 0 && d.state !== "working";
    const tone = d.state === "empty" ? "ok" : d.state === "packed" ? "ok" : d.state === "working" ? "warn" : "warn";
    const stateLines = [
      d.state === "packed" ? "Finished goods" : d.state === "empty" ? "Everything in it was processed" : b.next ? `Next: ${b.next}` : "",
      d.downstream && d.downstream.length ? `${d.downstream.length} later ${plural(d.downstream.length, "step", "steps")}` : "",
    ];

    const from = [];
    if (b.tagId) from.push(row({ href: `/return/${b.tagId}`, icon: KIND_META.qa.icon, title: `QA QR ${b.tagId}`, mono: true, sub: "QA tag the pieces came on" }));
    const fills = (d.fills && d.fills.length) ? d.fills : [{ source: src, inputs: d.inputs || [] }];
    fills.forEach((fill) => {
      const fillSrc = fill.source;
      const inputs = fill.inputs || [];
      if (inputs.length) {
        inputs.forEach((x) => {
          from.push(row({
            href: x.path,
            icon: "package",
            title: join([`${x.kindLabel} bin`, x.partNo]),
            sub: join([x.partName, x.lotNo, "LW bin it was produced from"]),
            val: x.consumedQty ? `${fmtNum(x.consumedQty)} used` : `${fmtNum(x.remaining)} of ${fmtNum(x.qty)} left`,
            qr: lwBinQr(x),
          }));
        });
      } else if (fillSrc && String(fillSrc.scanCode || "").startsWith("/lwbin/")) {
        from.push(row({ href: fillSrc.scanCode, icon: "package", title: "Bin it came from", sub: join([fillSrc.taskLabel, b.lotNo]) }));
      }
      if (fillSrc) from.push(lwStepRow(fillSrc, { title: `Filled by ${fillSrc.taskLabel}` }));
    });
    if (b.lotNo) from.push(row({ href: `/lot/${encodeURIComponent(b.lotNo)}`, icon: KIND_META.lot.icon, title: b.lotNo, mono: true, sub: "Lot" }));

    const later = [];
    (d.downstream || []).forEach((e) => {
      later.push(lwStepRow(e));
      (e.bins || []).forEach((x) => later.push(lwBinRow(x, true)));
    });
    const siblings = (d.siblings || []).map((x) => lwBinRow(x));

    paint(`
      ${identity({
        kicker: "LW bin QR",
        code: b.lotNo || `${b.kindLabel || "LW"} bin`,
        chip: sf.statusChip(chipKind, d.stateLabel),
        part: b.partNo,
        name: b.partName,
        action: workable ? { href: `/lw?bin=${encodeURIComponent(b.code)}`, label: "Work on this bin", short: "Work", icon: "play" } : null,
        qr: lwBinQr(b),
      })}
      <div class="sf-qa-top">
      <section class="sf-qty" id="sec-bin">
        <div class="sf-qty__top"><h2 class="sf-sec__title">${esc(b.kindLabel)} bin</h2></div>
        <div class="sf-qty__pair">
          <p><b>${esc(fmtNum(b.kind === "pk" ? b.qty : b.remaining))}</b><span>${b.kind === "pk" ? "nos" : "nos left"}</span></p>
          <p><b>${esc(fmtNum(b.qty))}</b><span>nos filled</span></p>
        </div>
        ${binProgress(b)}
        <p class="sf-qty__sub">${esc(join([b.process, fmtDate(b.workDate), b.operators]))}</p>
      </section>
      <section class="sf-where sf-where--qa" id="sec-state" aria-label="Bin state">
        <div class="sf-where__card sf-where__card--static sf-where__card--${tone}">
          <span class="sf-where__label">State</span>
          <b class="sf-where__val sf-where__val--text">${esc(d.stateLabel)}</b>
          ${stateLines.filter(Boolean).map((t) => `<span class="sf-where__hint">${esc(t)}</span>`).join("")}
        </div>
      </section>
      </div>
      ${section("sec-lw-from", "Came from", from.length ? rowList(from, from.length) : emptyLine("No source on record."))}
      ${section("sec-lw-later", "Later steps", later.length ? rowList(later, 6) : emptyLine("Nothing has been taken out of this bin yet."), (d.downstream || []).length)}
      ${siblings.length ? section("sec-lw-siblings", "Other bins from the same step", rowList(siblings), siblings.length) : ""}
    `);
    actionBar(workable ? { href: `/lw?bin=${encodeURIComponent(b.code)}`, label: "Work on this bin", icon: "play" } : null, []);
    return { title: `${b.kindLabel} bin · ${b.partNo || ""}`, sub: join([b.lotNo, b.process]) };
  }

  function dispatchTone(label) {
    const low = String(label || "").toLowerCase();
    if (low.includes("cancel")) return "void";
    if (low.includes("return")) return "return";
    if (low.includes("short")) return "short";
    return "posted";
  }

  function dispatchChip(it) {
    const tone = String((it && it.tone) || "");
    const label = (it && it.statusLabel) || "Posted";
    if (tone === "void") return sf.statusChip("danger", label);
    if (tone === "return") return sf.statusChip("partial", label);
    if (tone === "short") return sf.statusChip("pending", label);
    return sf.statusChip("posted", label);
  }

  function renderDispatch(d) {
    const it = d.dispatch || {};
    const paths = d.paths || {};
    const id = it.sdId || CODE;
    const printPath = paths.print || "";
    const lots = (it.lots || []).map((l) =>
      row({
        href: l.lotNo ? sf.paths.lot(l.lotNo) : "",
        icon: KIND_META.lot.icon,
        title: l.active === false ? `${l.lotNo} · released` : l.lotNo,
        mono: true,
        val: nos(l.qty),
      }),
    );
    const when = join([fmtDate(it.ddate || it.sdate), it.csPlantId ? `Unit ${it.csPlantId}` : ""]);
    const scheduleRow = it.csId
      ? row({
          href: it.schedulePath || `/cs/${encodeURIComponent(it.csId)}`,
          icon: "calendar",
          title: it.scheduleName || it.partNo || `Schedule ${it.csId}`,
          mono: true,
          sub: join([fmtDate(it.sdate), it.partNo, has(it.csQty) ? `${fmtNum(it.csQty)} required` : ""]),
          val: has(it.aqty) ? `${fmtNum(it.aqty)} left` : "",
        })
      : "";
    paint(`
      ${scheduleRow ? section("sec-schedule", "Schedule", scheduleRow) : ""}
      ${identity({
        kicker: "Dispatch",
        code: String(id),
        chip: dispatchChip(it),
        part: it.partNo,
        name: it.partName,
        route: it.custName || "",
        qr: {
          title: `Dispatch ${id}`,
          sub: join([it.partNo, it.custName]),
          img: paths.qr || it.qr || `/api/dispatch/${id}/qr.png`,
          code: String(id),
          printHref: printPath,
          pageHref: printPath,
        },
      })}
      <section class="sf-qty" id="sec-qty">
        <div class="sf-qty__top">
          <h2 class="sf-sec__title">Quantity</h2>
          <button type="button" class="sf-qty__more" data-dsp-more>
            More info${ico("chevron-right", 16)}
          </button>
        </div>
        <div class="sf-qty__pair">
          <p><b>${esc(fmtNum(it.lotSize))}</b><span>nos</span></p>
          <p><b>${esc(it.noCards || "—")}</b><span>cards</span></p>
        </div>
        ${when ? `<p class="sf-qty__sub">${esc(when)}</p>` : ""}
      </section>
      <section class="sf-where" id="sec-refs" aria-label="Dispatch references">
        <div class="sf-where__card sf-where__card--static">
          <span class="sf-where__label">Control</span>
          <b class="sf-where__val sf-where__val--text">${esc(it.controlNo || "—")}</b>
        </div>
        <div class="sf-where__card sf-where__card--static">
          <span class="sf-where__label">${it.invoice ? "Invoice" : "Note"}</span>
          <b class="sf-where__val sf-where__val--text">${esc(it.invoice || it.shortReason || "—")}</b>
        </div>
      </section>
      ${section("sec-lots", "FG lots", lots.length ? rowList(lots, lots.length) : emptyLine("No lot lines."), lots.length || "")}
    `);
    root.querySelector("[data-dsp-more]")?.addEventListener("click", () => {
      openLotSheet(
        `Dispatch ${id}`,
        join([it.partNo, it.custName]),
        sf.kv([
          { label: "Customer", value: it.custName },
          { label: "Part", value: it.partName },
          { label: "Schedule date", value: it.sdate },
          { label: "Dispatch date", value: it.ddate },
          { label: "Schedule qty", value: has(it.csQty) ? `${fmtNum(it.csQty)} nos` : "" },
          { label: "Control no", value: it.controlNo, mono: true },
          { label: "Invoice", value: it.invoice, mono: true },
          { label: "Unit weight", value: it.unitWt },
          { label: "Short supply", value: it.shortReason },
          { label: "Unit", value: it.csPlantId ? `Unit ${it.csPlantId}` : "" },
          { label: "Status", value: it.statusLabel },
        ]) || emptyLine("No extra details."),
        "package",
      );
    });
    actionBar(null, [], `Dispatch ${id}`);
    return { title: `Dispatch ${id}`, sub: join([it.partNo, it.custName]) };
  }

  function refCard(label, value) {
    if (!value) return "";
    return `<div class="sf-where__card sf-where__card--static">
      <span class="sf-where__label">${esc(label)}</span>
      <b class="sf-where__val sf-where__val--text">${esc(value)}</b>
    </div>`;
  }

  function renderSchedule(d) {
    const it = d.schedule || {};
    const paths = d.paths || {};
    const left = num(it.aqty);
    const dispatchHref = (() => {
      if (!perms.dispatch || left < 1 || !it.csId) return "";
      if (paths.dispatch) return paths.dispatch;
      const q = new URLSearchParams();
      q.set("cs", String(it.csId));
      if (it.sdateIso) q.set("on", String(it.sdateIso));
      return `/dispatch?${q.toString()}`;
    })();
    const when = join([
      fmtDate(it.sdate),
      it.plantName || (it.csPlantId ? `Unit ${it.csPlantId}` : ""),
      `${fmtNum(it.dispatchedQty)} dispatched`,
    ]);
    const refs = [
      refCard("Customer PO part", it.custPOPartNo),
      refCard("Unit wt", it.partWt),
      refCard("Customer date", fmtDate(it.custDate)),
      refCard("Customer qty", num(it.custQty) ? nos(it.custQty) : ""),
      refCard("Make at", it.mfgPlantName),
      refCard("Remarks", it.remarks),
      refCard("Customer note", it.custRemarks),
      refCard("Production note", it.prodRemarks),
      it.npd ? refCard("NPD", "Yes") : "",
    ].join("");
    const dispatchRows = (it.dispatches || []).map((x) => {
      const cards = String(x.noCards || "").trim();
      const printPath = cards && cards !== "0" ? `/dispatch/cards/${encodeURIComponent(x.sdId)}` : "";
      return row({
        href: x.path || `/sd/${encodeURIComponent(x.sdId)}`,
        icon: KIND_META.dispatch.icon,
        title: x.invoice || `Dispatch ${x.sdId}`,
        mono: true,
        sub: join([fmtDate(x.ddate), x.statusLabel, x.shortReason]),
        val: nos(x.lotSize),
        chip: dispatchChip(x),
        qr: {
          title: `Dispatch ${x.sdId}`,
          sub: join([it.partNo, x.invoice]),
          img: x.qr || `/api/dispatch/${x.sdId}/qr.png`,
          code: String(x.sdId),
          printHref: printPath,
          pageHref: printPath,
          trackHref: x.path || `/sd/${x.sdId}`,
        },
      });
    });
    const name = it.scheduleName || it.partNo || String(it.csId || CODE);
    paint(`
      ${identity({
        kicker: "Schedule",
        code: name,
        chip: left > 0 ? sf.statusChip("partial", "Open") : sf.statusChip("posted", "Done"),
        part: it.partNo,
        name: it.partName,
        route: it.custName || "",
        action: dispatchHref
          ? { href: dispatchHref, label: "Dispatch the rest", short: "Dispatch", icon: "truck" }
          : null,
        qr: {
          title: name,
          sub: join([it.partNo, it.custName]),
          img: paths.qr || it.qr || `/api/dispatch/schedule/${it.csId}/qr.png`,
          code: String(it.csId || ""),
          trackHref: paths.track || it.path || "",
        },
      })}
      <section class="sf-qty" id="sec-qty">
        <div class="sf-qty__top"><h2 class="sf-sec__title">Quantity</h2></div>
        <div class="sf-qty__pair">
          <p><b>${esc(fmtNum(it.csQty))}</b><span>required</span></p>
          <p><b>${esc(fmtNum(left))}</b><span>left</span></p>
        </div>
        ${when ? `<p class="sf-qty__sub">${esc(when)}</p>` : ""}
      </section>
      ${refs ? `<section class="sf-where" id="sec-refs" aria-label="Schedule references">${refs}</section>` : ""}
      ${section(
        "sec-dispatches",
        "Dispatches",
        dispatchRows.length ? rowList(dispatchRows, dispatchRows.length) : emptyLine("Nothing dispatched yet."),
        dispatchRows.length || "",
      )}
    `);
    actionBar(null, [], name);
    return { title: name, sub: join([it.partNo, it.custName]) };
  }

  // —— Item page: load, paint, remember ————————————————————————————————————
  const LOADERS = {
    lot: () => ApiClient.getTrackLot(CODE),
    qa: () => ApiClient.getTrackQa(CODE),
    lwbin: async () => {
      const res = await fetch(`/api/track/lwbin/${encodeURIComponent(CODE)}`, { credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not load this bin");
      return data;
    },
    dispatch: async () => {
      const res = await fetch(`/api/track/dispatch/${encodeURIComponent(CODE)}`, { credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not load this dispatch");
      return data;
    },
    schedule: async () => {
      const res = await fetch(`/api/track/schedule/${encodeURIComponent(CODE)}`, { credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not load this schedule");
      return data;
    },
    dc: async () => {
      const [report, receipts] = await Promise.all([
        ApiClient.getOutwardDc(CODE),
        ApiClient.getInwardDcReceipts(CODE).catch(() => []),
      ]);
      return { report, receipts: Array.isArray(receipts) ? receipts : [] };
    },
  };
  const RENDERERS = { lot: renderLot, dc: renderDc, qa: renderQa, lwbin: renderLwBin, dispatch: renderDispatch, schedule: renderSchedule };

  function readStore(store, key) {
    try {
      return JSON.parse(store.getItem(key) || "null");
    } catch (_) {
      return null;
    }
  }

  function writeStore(store, key, value) {
    try {
      store.setItem(key, JSON.stringify(value));
    } catch (_) {
      /* private mode / quota */
    }
  }

  function remember(info) {
    if (!info || !info.title) return;
    const list = (readStore(localStorage, RECENT_KEY) || []).filter((x) => x && x.path && x.path !== PATH);
    list.unshift({ kind: KIND, title: info.title, sub: info.sub || "", path: PATH, at: Date.now() });
    writeStore(localStorage, RECENT_KEY, list.slice(0, RECENT_MAX));
  }

  function navType() {
    const entry = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
    return entry ? entry.type : "navigate";
  }

  function notFound(message) {
    actionBar(null, []);
    paint(`${sf.stateHtml("error", "Could not open this", message || "Not found.")}
      <p class="sf-state-act"><a class="sf-btn sf-btn--ghost" href="/track">
        ${ico("route")}Search instead</a></p>`);
  }

  async function bootItem() {
    nav.wireBack(document.getElementById("track-back"), "/track");
    const render = RENDERERS[KIND];
    const load = LOADERS[KIND];
    if (!render || !load || !CODE) {
      notFound("Nothing to show.");
      return;
    }
    const viewKey = `track:${PATH}`;
    const saved = nav.view.load(viewKey);
    const returning = navType() === "back_forward" || navType() === "reload";
    nav.view.autosave(viewKey, () => ({ scroll: nav.view.readScroll([]) }));

    // Coming back: paint what was on screen at once, then refresh quietly.
    let shown = "";
    const cached = returning ? readStore(sessionStorage, CACHE_PREFIX + PATH) : null;
    if (cached) {
      try {
        render(cached);
        shown = JSON.stringify(cached);
        if (saved && saved.scroll) nav.view.applyScroll(saved.scroll, []);
      } catch (err) {
        console.warn(err);
      }
    }

    const refresh = async (quiet) => {
      try {
        const data = await load();
        const json = JSON.stringify(data);
        if (json !== shown) {
          const y = window.scrollY;
          const info = render(data);
          if (shown) window.scrollTo(0, y);
          else if (returning && saved && saved.scroll) nav.view.applyScroll(saved.scroll, []);
          shown = json;
          writeStore(sessionStorage, CACHE_PREFIX + PATH, data);
          remember(info);
        }
        setStatus("");
      } catch (err) {
        if (shown) setStatus(quiet ? "" : "Showing the last loaded view. Could not refresh.", !quiet);
        else notFound(err && err.message);
      }
    };
    qaReload = () => refresh(false);
    await refresh(false);
    window.addEventListener("pageshow", (ev) => {
      if (ev.persisted) refresh(true);
    });
  }

  // —— Search page ————————————————————————————————————————————————————————
  function bootSearch() {
    const form = document.getElementById("track-scan");
    const input = document.getElementById("track-query");
    const cam = document.getElementById("track-cam");
    let seq = 0;
    let timer = 0;
    let results = [];

    function resultRow(r) {
      const meta = KIND_META[r.kind] || KIND_META.lot;
      let chip = "";
      if (r.kind === "qa") chip = qaChip(r.status);
      else if (r.kind === "dispatch" && r.status) chip = dispatchChip({ statusLabel: r.status, tone: dispatchTone(r.status) });
      else if (r.status === "pending") chip = sf.statusChip("waiting", "Waiting");
      return row({ href: r.path, icon: meta.icon, title: r.title, mono: r.kind !== "bin", sub: r.sub, chip });
    }

    function showHome() {
      const recent = (readStore(localStorage, RECENT_KEY) || []).filter((x) => x && x.path && x.title);
      const rows = recent.map((x) =>
        row({ href: x.path, icon: (KIND_META[x.kind] || KIND_META.lot).icon, title: x.title, mono: x.kind !== "bin", sub: x.sub }),
      );
      paint(`
        ${
          rows.length
            ? `<section class="sf-sec" id="sec-recent">
                <h2 class="sf-sec__title">Recently viewed
                  <button type="button" class="sf-sec__act" data-clear-recent>Clear</button>
                </h2>
                ${rowList(rows, RECENT_MAX)}
              </section>`
            : ""
        }
        <div class="sf-state sf-state--hint sf-desk-empty">
          ${ico("qr-finder", 40)}
          <strong>Scan any tag, or type a number</strong>
          <span>Bin tag, lot (LN/…), DC (DC/…), QA QR, dispatch number or part number. A few characters are enough.</span>
        </div>`);
    }

    function showResults(q) {
      if (!results.length) {
        paint(sf.stateHtml("empty", `Nothing found for “${q}”`, "Try part of a lot, DC or part number."));
        return;
      }
      const html = ["bin", "lot", "dc", "qa", "dispatch"]
        .map((kind) => {
          const hits = results.filter((r) => r.kind === kind);
          if (!hits.length) return "";
          return section(`sec-${kind}`, KIND_META[kind].plural, rowList(hits.map(resultRow), 5), hits.length);
        })
        .join("");
      paint(html);
    }

    async function run(q) {
      const mine = ++seq;
      const text = String(q || "").trim();
      nav.replaceUrl(text ? `/track?q=${encodeURIComponent(text)}` : "/track");
      if (text.length < 2) {
        results = [];
        setStatus("");
        showHome();
        return;
      }
      setStatus("Searching…");
      try {
        const res = await ApiClient.searchTrack(text);
        if (mine !== seq) return;
        results = (res && res.results) || [];
        setStatus("");
        showResults(text);
      } catch (err) {
        if (mine !== seq) return;
        results = [];
        setStatus("");
        paint(sf.stateHtml("error", "Search did not work", (err && err.message) || "Try again."));
      }
    }

    function open(text) {
      const hit = scan.route(text, "track");
      if (hit.action === "go" && hit.dest) {
        nav.go(hit.dest);
        return true;
      }
      return false;
    }

    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => run(input.value), 220);
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearTimeout(timer);
      const text = input.value.trim();
      if (!text) return;
      if (open(text)) return;
      await run(text);
      if (results.length === 1) nav.go(results[0].path);
      else input.blur();
    });

    cam.addEventListener("click", async () => {
      const text = await scan.capture({ hint: "Point at a bin tag, DC, lot, dispatch or QA QR" });
      if (!text) return;
      if (open(text)) return;
      input.value = text;
      run(text);
    });

    root.addEventListener("click", (e) => {
      if (!e.target.closest("[data-clear-recent]")) return;
      try {
        localStorage.removeItem(RECENT_KEY);
      } catch (_) {
        /* ignore */
      }
      showHome();
    });

    window.addEventListener("pageshow", (ev) => {
      if (ev.persisted && input.value.trim().length < 2) showHome();
    });

    const q0 = (new URLSearchParams(location.search).get("q") || "").trim();
    input.value = q0;
    run(q0);
  }

  // —— Shared wiring ——————————————————————————————————————————————————————
  root.addEventListener("click", (e) => {
    const all = e.target.closest("[data-show-all]");
    if (all) {
      const rest = all.parentElement.querySelector(".sf-rows__rest");
      if (rest) rest.hidden = false;
      all.remove();
      return;
    }
    // Journey steps that point at a section of this page: scroll there, no history entry.
    const jump = e.target.closest('a[href^="#sec-"]');
    if (jump) {
      e.preventDefault();
      const target = document.getElementById(jump.getAttribute("href").slice(1));
      if (!target) return;
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      target.classList.remove("is-flash");
      void target.offsetWidth;
      target.classList.add("is-flash");
    }
  });

  if (bar) {
    bar.addEventListener("click", (e) => {
      if (e.target.closest("[data-track-primary]")) {
        e.preventDefault();
        primaryAction?.onClick?.();
        return;
      }
      if (!e.target.closest("[data-track-more]")) return;
      sf.actions(bar.dataset.title || "Actions", overflow);
    });
  }

  if (KIND === "search") bootSearch();
  else bootItem();
})();
