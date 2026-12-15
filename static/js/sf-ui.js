/** Shop-floor presentational helpers shared by Machine DPR, Weighing, Outward, Inward and the tracking page.
 *  Markup, sheets and printing only — no API calls. */
(function (global) {
  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]),
    );
  }

  /** One sprite icon, the same markup PhoneUI.icon and the icon() macro write. */
  function icon(name, opts = {}) {
    const cls = ["m-ico", `m-ico--${opts.size || 20}`, opts.cls || ""].join(" ").trim();
    return `<svg class="${cls}" aria-hidden="true" focusable="false"><use href="#i-${name}"></use></svg>`;
  }

  function perms() {
    return global.SF_PERMS || {};
  }

  // —— DC logistics stages (E-Way → Gate → Out → In) ——————————————————————
  const DC_STAGES = [
    { key: "eway", label: "Pending E-WayBill", short: "E-Way", icon: "receipt_long" },
    { key: "security", label: "Security Dispatch", short: "Gate", icon: "shield_person" },
    { key: "dispatched", label: "At supplier", short: "Supplier", icon: "local_shipping" },
    { key: "received", label: "Inwarded", short: "In", icon: "move_to_inbox" },
  ];
  const DISPATCH_STAGES = DC_STAGES.slice(0, 3);

  /** Dispatch stage from ERP dispatchStage; with withInward, line qty promotes to Partial / Inwarded. */
  function dcStage(report, opts) {
    const withInward = !!(opts && opts.withInward);
    if (withInward) {
      const lines = report?.lines || [];
      const hasOpen = lines.some((ln) => Number(ln.openQty) > 0);
      const hasRecv = lines.some((ln) => Number(ln.receivedQty) > 0);
      if (hasRecv && hasOpen) return { key: "partial", label: "Partial inward", icon: "move_to_inbox", index: 3 };
      if (hasRecv && !hasOpen) return { key: "received", label: "Inwarded", icon: "move_to_inbox", index: 3 };
    }
    const key = String(report?.dispatchStage || "").toLowerCase();
    const hit = DISPATCH_STAGES.find((s) => s.key === key) || DISPATCH_STAGES[0];
    const label =
      hit.key === "dispatched" ? hit.label : report?.dispatchStageLabel || hit.label;
    return {
      key: hit.key,
      label,
      icon: hit.icon,
      short: hit.short,
      index: DC_STAGES.findIndex((s) => s.key === hit.key),
    };
  }

  function dcPipeHtml(stage, opts) {
    const stages = opts && opts.withInward ? DC_STAGES : DISPATCH_STAGES;
    const activeI = Math.max(0, stage.index);
    return stages
      .map((s, i) => {
        const cls = i < activeI ? "is-done" : i === activeI ? "is-active" : "";
        const icon = i < activeI ? "check" : i === activeI ? stage.icon || s.icon : s.icon;
        const node = `<span class="out-dc-stage__node ${cls}">
          <span class="out-dc-stage__step" title="${esc(s.short)}">
            <span class="material-symbols-outlined">${icon}</span>
          </span>
          <span class="out-dc-stage__caption">${esc(s.short)}</span>
        </span>`;
        return node + (i < stages.length - 1 ? `<span class="out-dc-stage__line ${cls}"></span>` : "");
      })
      .join("");
  }

  /** Badge + pipe rail for a DC header. */
  function dcStageBlock(report, opts) {
    const stage = dcStage(report, opts);
    return {
      stage,
      badge: `<span class="out-dc-stage-badge out-dc-stage-badge--${esc(stage.key)}">
          <span class="material-symbols-outlined" aria-hidden="true">${stage.icon}</span>
          <span>${esc(stage.label)}</span>
        </span>`,
      rail: `<div class="out-dc-stage out-dc-stage--rail out-dc-stage--${esc(stage.key)}" aria-label="Stage: ${esc(stage.label)}">
          <span class="out-dc-stage__glow" aria-hidden="true"></span>
          <span class="out-dc-stage__pipe" aria-hidden="true">${dcPipeHtml(stage, opts)}</span>
        </div>`,
    };
  }

  /** Compact list chip for a dispatch stage (outward posted cards). */
  function dcStageChip(stage) {
    const short = DC_STAGES.find((s) => s.key === stage.key)?.short || stage.label;
    return `<span class="out-pick__chip out-pick__chip--stage out-pick__chip--stage-${esc(stage.key)}" title="${esc(stage.label)}" aria-label="Stage: ${esc(stage.label)}">
      <span class="material-symbols-outlined" aria-hidden="true">${esc(stage.icon)}</span>
      ${esc(short)}
    </span>`;
  }

  /** DC meta line: date · from → to · kg · value · E-Way. */
  function dcMetaLine(report) {
    const bits = [
      report.date ? esc(report.date) : "",
      `${esc(report.fromPlantName || "—")} → ${esc(report.returnPlantName || "—")}`,
      report.totalWt != null && report.totalWt !== "" ? `${esc(report.totalWt)} kg` : "",
      report.totalValue != null && report.totalValue !== "" ? esc(report.totalValue) : "",
    ];
    if (report.eWayBillNo && report.eWayBillNo !== "NA") {
      bits.push(
        `E-Way ${esc(report.eWayBillNo)}${report.eWayDate && report.eWayDate !== "NA" ? ` · ${esc(report.eWayDate)}` : ""}`,
      );
    }
    return bits.filter(Boolean).join(" · ");
  }

  // —— Status chips: one vocabulary ———————————————————————————————————————
  const STATUS = {
    draft: { label: "Draft", icon: "edit_note" },
    waiting: { label: "Waiting", icon: "hourglass_top" },
    pending: { label: "Pending", icon: "hourglass_top" },
    posted: { label: "Posted", icon: "task_alt" },
    partial: { label: "Partial", icon: "timelapse" },
    done: { label: "Done", icon: "task_alt" },
    needsqa: { label: "Needs QA", icon: "fact_check" },
    transit: { label: "In transit", icon: "local_shipping" },
  };

  function statusChip(kind, label) {
    const s = STATUS[kind] || { label: kind, icon: "info" };
    return `<span class="sf-chip sf-chip--${esc(kind)}"><span class="material-symbols-outlined" aria-hidden="true">${s.icon}</span>${esc(label || s.label)}</span>`;
  }

  // —— Cross-links ————————————————————————————————————————————————————————
  const paths = {
    lot: (lotNo) => `/lot/${String(lotNo).trim()}`,
    dc: (reportNo) => `/dc/${String(reportNo).trim()}`,
    dcPrint: (reportNo) => `/dc/${String(reportNo).trim()}/print`,
    inwardReceive: (reportNo) => `/inward?dc=${encodeURIComponent(String(reportNo).trim())}`,
    inwardPosted: (reportNo) => `/inward?posted=${encodeURIComponent(String(reportNo).trim())}`,
    outwardPosted: (reportNo) => `/outward?dc=${encodeURIComponent(String(reportNo).trim())}`,
    ret: (qdId) => `/return/${Number(qdId)}`,
    binWeigh: (token) => `/weighing?card=${encodeURIComponent(token)}`,
    binTag: (token) => `/bin/${encodeURIComponent(token)}/tag`,
  };

  /** items: [{ href, label, icon, up?, primary? }] — falsy items are skipped. */
  function crossLinks(items, ariaLabel) {
    const html = (items || [])
      .filter((it) => it && it.href)
      .map((it) => {
        const cls = ["sf-xlink", it.up ? "sf-xlink--up" : "", it.primary ? "sf-xlink--primary" : ""].filter(Boolean).join(" ");
        return `<a class="${cls}" href="${esc(it.href)}"${it.title ? ` title="${esc(it.title)}"` : ""}>
          ${it.icon ? `<span class="material-symbols-outlined" aria-hidden="true">${esc(it.icon)}</span>` : ""}${esc(it.label)}
        </a>`;
      })
      .join("");
    return html ? `<nav class="sf-xlinks" aria-label="${esc(ariaLabel || "Related")}">${html}</nav>` : "";
  }

  /** Native <details> disclosure. */
  function more(summary, bodyHtml, opts) {
    const o = opts || {};
    if (!bodyHtml) return "";
    return `<details class="sf-more${o.cls ? ` ${esc(o.cls)}` : ""}"${o.open ? " open" : ""}>
      <summary>${o.icon ? `<span class="material-symbols-outlined" aria-hidden="true">${esc(o.icon)}</span>` : ""}<span>${esc(summary)}</span>${
        o.count != null ? `<span class="sf-more__n">${esc(o.count)}</span>` : ""
      }</summary>
      <div class="sf-more__body">${bodyHtml}</div>
    </details>`;
  }

  /** Up to four key facts, read at a glance. items: [{ label, value, mono?, html? }] */
  function facts(items) {
    const html = (items || [])
      .filter((it) => it && (it.html || (it.value != null && it.value !== "")))
      .slice(0, 4)
      .map(
        (it) =>
          `<div class="sf-fact"><dt>${esc(it.label)}</dt><dd${it.mono ? ' class="sf-mono"' : ""}>${it.html || esc(it.value)}</dd></div>`,
      )
      .join("");
    return html ? `<dl class="sf-facts">${html}</dl>` : "";
  }

  /** Label / value rows for "More details". Empty values are skipped. */
  function kv(items) {
    const html = (items || [])
      .filter((it) => it && (it.html || (it.value != null && String(it.value).trim() !== "")))
      .map(
        (it) =>
          `<div class="sf-kv__row"><dt>${esc(it.label)}</dt><dd${it.mono ? ' class="sf-mono"' : ""}>${it.html || esc(it.value)}</dd></div>`,
      )
      .join("");
    return html ? `<dl class="sf-kv">${html}</dl>` : "";
  }

  /** The one way into tracking from a module screen. o: { href, label, sub?, icon? } */
  function trackLink(o) {
    if (!o || !o.href) return "";
    return `<a class="sf-track-link" href="${esc(o.href)}">
      <span class="material-symbols-outlined" aria-hidden="true">${esc(o.icon || "travel_explore")}</span>
      <span class="sf-track-link__txt"><b>${esc(o.label)}</b>${o.sub ? `<small>${esc(o.sub)}</small>` : ""}</span>
      <span class="material-symbols-outlined sf-track-link__chev" aria-hidden="true">chevron_right</span>
    </a>`;
  }

  function stateHtml(kind, title, text) {
    const icon = kind === "error" ? "error" : kind === "loading" ? "progress_activity" : "inbox";
    return `<div class="sf-state sf-state--${esc(kind)} sf-desk-empty" ${kind === "error" ? 'role="alert"' : ""}>
      <span class="material-symbols-outlined" aria-hidden="true">${icon}</span>
      ${title ? `<strong>${esc(title)}</strong>` : ""}${text ? `<span>${esc(text)}</span>` : ""}
    </div>`;
  }

  // —— Navigation ————————————————————————————————————————————————————————
  function go(url) {
    if (!url) return;
    if (global.SFNav) global.SFNav.go(url);
    else global.location.assign(url);
  }

  /** Where a parsed code is tracked (same rule as every scanner). */
  function trackDestination(parsed) {
    return global.ShopFloorScan ? global.ShopFloorScan.destinationFor(parsed) : null;
  }

  /** Back link: the previous shop-floor page when there is one, else the logical parent. */
  function wireBack(el, fallback) {
    if (!el) return;
    if (global.SFNav) {
      global.SFNav.wireBack(el, fallback);
      return;
    }
    el.addEventListener("click", (e) => {
      e.preventDefault();
      if (global.history.length > 1) global.history.back();
      else global.location.assign((typeof fallback === "function" ? fallback() : fallback) || "/app");
    });
  }

  // —— Sheets: the shared .m-sheet (m-base.css), closed by X, backdrop, Escape or the phone's Back ——
  const sheetPhone = global.matchMedia("(max-width: 768px)");
  const sheetCalm = global.matchMedia("(prefers-reduced-motion: reduce)");

  function sheetShow(el) {
    el.hidden = false;
    el.classList.remove("is-closing");
    el.classList.add("is-open");
    document.body.classList.add("m-sheet-open");
    if (global.SFNav && el.id) global.SFNav.overlay.open(el.id, () => sheetHide(el));
  }

  /** Close: .is-closing until the panel's animation ends (320 ms at most), then hidden.
      Reduced motion, or wider than a phone: hidden at once. */
  function sheetHide(el) {
    if (!el || el.hidden || el.classList.contains("is-closing")) return;
    if (global.SFNav && el.id) global.SFNav.overlay.close(el.id);
    el.classList.remove("is-open");
    el.classList.add("is-closing");
    const panel = el.querySelector(".m-sheet__panel");
    let timer = 0;
    const finish = (e) => {
      if (e && e.target !== panel) return; // an animation inside the panel ended
      if (panel) panel.removeEventListener("animationend", finish);
      clearTimeout(timer);
      if (!el.classList.contains("is-closing")) return; // shown again meanwhile
      el.hidden = true;
      el.classList.remove("is-closing");
      if (!document.querySelector(".m-sheet.is-open, .mdpr-sheet:not([hidden])")) {
        document.body.classList.remove("m-sheet-open");
      }
    };
    if (!panel || !sheetPhone.matches || sheetCalm.matches) {
      finish();
      return;
    }
    panel.addEventListener("animationend", finish);
    timer = setTimeout(finish, 320);
  }

  function sheetCreate(id) {
    const el = document.createElement("div");
    el.className = "m-sheet m-sheet--floor";
    el.id = id;
    el.hidden = true;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => {
      if (e.target.closest(".m-sheet__backdrop, [data-sf-sheet-close]")) sheetHide(el);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && el.classList.contains("is-open")) sheetHide(el);
    });
    return el;
  }

  function sheetHeadHtml(titleId, title, sub) {
    return `<div class="m-sheet__grab" aria-hidden="true"></div>
        <div class="m-sheet__head">
          <div>
            <h3 id="${titleId}">${esc(title)}</h3>
            ${sub ? `<p>${esc(sub)}</p>` : ""}
          </div>
          <button type="button" class="m-sheet__x" data-sf-sheet-close aria-label="Close"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>
        </div>`;
  }

  // —— Print: one way to print a tag, DC or QA QR without leaving the page ——————————
  function printUrl(url) {
    if (!url) return;
    const abs = new URL(url, global.location.href);
    if (global.OpsHubAndroid && typeof global.OpsHubAndroid.printUrl === "function") {
      global.OpsHubAndroid.printUrl(abs.href);
      return;
    }
    // A fresh frame each time: re-pointing a frame adds a history entry and breaks Back.
    document.getElementById("sf-print-frame")?.remove();
    const frame = document.createElement("iframe");
    frame.id = "sf-print-frame";
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:480px;height:1200px;border:0;";
    frame.onload = () => {
      const win = frame.contentWindow;
      const doc = frame.contentDocument;
      if (!win || !doc) return;
      const pending = [...doc.images].filter((img) => !img.complete);
      const run = () => {
        win.focus();
        win.print();
      };
      if (!pending.length) {
        run();
        return;
      }
      let left = pending.length;
      pending.forEach((img) => {
        const done = () => {
          left -= 1;
          if (left === 0) run();
        };
        img.addEventListener("load", done, { once: true });
        img.addEventListener("error", done, { once: true });
      });
    };
    abs.searchParams.delete("print");
    abs.searchParams.set("t", String(Date.now()));
    frame.src = abs.pathname + abs.search;
    document.body.appendChild(frame);
  }

  // —— QR: every QR in the app is shown the same way ————————————————————————
  function qrData(o) {
    return ["img", "code", "caption", "printHref", "pageHref", "trackHref", "title", "sub"]
      .filter((k) => o[k])
      .map((k) => ` data-qr-${k.toLowerCase()}="${esc(o[k])}"`)
      .join("");
  }

  /** Compact "QR" button for a row that already has its own content. Same options as qrRow. */
  function qrButton(o) {
    if (!o || !o.img) return "";
    return `<button type="button" class="sf-qr-btn"${qrData(o)} data-sf-qr aria-label="Show QR${o.title ? ` for ${esc(o.title)}` : ""}">
      <span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span><span>QR</span>
    </button>`;
  }

  /** Posted outward DC: QR, view challan, print, and global track hub. */
  function dcActionGrid(o) {
    if (!o || !o.img) return "";
    const rn = String(o.reportNo || o.title || "").trim();
    const viewHref = o.viewHref || paths.dcPrint(rn);
    const printHref = o.printHref || viewHref;
    const trackHref = o.trackHref || paths.dc(rn);
    const qrOpts = {
      img: o.img,
      title: o.title || rn,
      sub: o.sub || "",
      code: o.code || rn,
      printHref,
      pageHref: viewHref,
      trackHref: perms().track ? trackHref : "",
    };
    const tiles = [
      `<button type="button" class="sf-dc-act"${qrData(qrOpts)} data-sf-qr>
        <span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span><span>QR</span>
      </button>`,
      `<a class="sf-dc-act" href="${esc(viewHref)}">
        <span class="material-symbols-outlined" aria-hidden="true">visibility</span><span>View</span>
      </a>`,
      `<button type="button" class="sf-dc-act" data-sf-dc-print="${esc(printHref)}">
        <span class="material-symbols-outlined" aria-hidden="true">print</span><span>Print</span>
      </button>`,
    ];
    if (perms().track) {
      tiles.push(`<a class="sf-dc-act sf-dc-act--track" href="${esc(trackHref)}">
        <span class="material-symbols-outlined" aria-hidden="true">travel_explore</span>
        <span class="sf-dc-act__stack"><b>Track</b><small>Lots sent, receipts &amp; QA</small></span>
      </a>`);
    }
    return `<nav class="sf-dc-acts" aria-label="DC actions">${tiles.join("")}</nav>`;
  }

  /** A row that opens the QR sheet.
   *  o: { label, rowSub?, chip?, title, sub?, img, code?, printHref?, pageHref?, trackHref? } */
  function qrRow(o) {
    if (!o || !o.img) return "";
    const data = qrData(o);
    return `<button type="button" class="sf-qr-row"${data} data-sf-qr>
      <span class="sf-qr-row__ico material-symbols-outlined" aria-hidden="true">qr_code_2</span>
      <span class="sf-qr-row__txt"><b>${esc(o.label || o.title || "QR code")}</b>${o.rowSub ? `<small>${esc(o.rowSub)}</small>` : ""}</span>
      ${o.chip || ""}
      <span class="sf-qr-row__chev material-symbols-outlined" aria-hidden="true">chevron_right</span>
    </button>`;
  }

  let qrSheetEl = null;

  /** o: { title, sub?, img, code?, printHref?, pageHref?, trackHref? } */
  function qrSheet(o) {
    if (!o || !o.img) return;
    if (!qrSheetEl) {
      qrSheetEl = sheetCreate("sf-qr-sheet");
      qrSheetEl.addEventListener("click", (e) => {
        const print = e.target.closest("[data-sf-qr-print]");
        if (print) {
          printUrl(print.getAttribute("data-sf-qr-print"));
          return;
        }
        const page = e.target.closest("[data-sf-qr-go]");
        if (page) {
          e.preventDefault();
          const href = page.getAttribute("href");
          sheetHide(qrSheetEl);
          go(href);
        }
      });
    }
    const qrAct = (href, icon, label, primary, print) => {
      const cls = `sf-qr__act${primary ? " sf-qr__act--go" : ""}`;
      const ico = `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span><span>${label}</span>`;
      return print
        ? `<button type="button" class="${cls}" data-sf-qr-print="${esc(href)}">${ico}</button>`
        : `<a class="${cls}" data-sf-qr-go href="${esc(href)}">${ico}</a>`;
    };
    const qrActs = [
      o.printHref ? qrAct(o.printHref, "print", "Print", false, true) : "",
      o.pageHref ? qrAct(o.pageHref, "visibility", "View", false, false) : "",
      o.trackHref && perms().track ? qrAct(o.trackHref, "travel_explore", "Track", true, false) : "",
    ]
      .filter(Boolean)
      .join("");
    const under = o.caption
      ? `<p class="sf-qr__cap">${esc(o.caption)}</p>`
      : o.code
        ? `<p class="sf-qr__code">${esc(o.code)}</p>`
        : "";
    qrSheetEl.innerHTML = `<button type="button" class="m-sheet__backdrop" aria-label="Close"></button>
      <div class="m-sheet__panel sf-qr" role="dialog" aria-modal="true" aria-labelledby="sf-qr-title">
        <div class="sf-qr__head">
          <span class="sf-qr__mark" aria-hidden="true"><span class="material-symbols-outlined">qr_code_2</span></span>
          <div>
            <h3 id="sf-qr-title">${esc(o.title || "QR code")}</h3>
            ${o.sub ? `<p>${esc(o.sub)}</p>` : ""}
          </div>
          <button type="button" class="sf-qr__x" data-sf-sheet-close aria-label="Close"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>
        </div>
        <div class="sf-qr__frame">
          <img src="${esc(o.img)}" alt="QR code for ${esc(o.title || "this item")}" width="148" height="148" />
          ${under}
        </div>
        ${qrActs ? `<div class="sf-qr__acts">${qrActs}</div>` : ""}
      </div>`;
    sheetShow(qrSheetEl);
  }

  // —— Confirm sheet: replaces window.confirm on Android WebView ——————————
  let confirmSheetEl = null;
  let confirmPending = null;

  /** Promise-based confirm. opts: string | { title?, message, okLabel?, cancelLabel?, danger? } */
  function confirm(opts) {
    const o = typeof opts === "string" ? { message: opts } : opts || {};
    const title = o.title || "Confirm";
    const message = o.message || "";
    const okLabel = o.okLabel || "OK";
    const cancelLabel = o.cancelLabel || "Cancel";
    const danger = !!o.danger;

    return new Promise((resolve) => {
      if (confirmPending) {
        const prev = confirmPending;
        confirmPending = null;
        prev(false);
      }
      confirmPending = resolve;

      if (!confirmSheetEl) {
        confirmSheetEl = sheetCreate("sf-confirm-sheet");
        confirmSheetEl.classList.add("m-sheet--confirm");
        new MutationObserver(() => {
          if (confirmSheetEl.hidden && confirmPending) {
            const pending = confirmPending;
            confirmPending = null;
            pending(false);
          }
        }).observe(confirmSheetEl, { attributes: true, attributeFilter: ["hidden"] });
      }

      const okCls = danger ? "sf-btn sf-btn--danger" : "sf-btn sf-btn--primary";
      confirmSheetEl.innerHTML = `<button type="button" class="m-sheet__backdrop" aria-label="Close"></button>
        <div class="m-sheet__panel" role="dialog" aria-modal="true" aria-labelledby="sf-confirm-title" aria-describedby="sf-confirm-msg">
          <div class="m-sheet__grab" aria-hidden="true"></div>
          <div class="sf-confirm__head">
            <h3 id="sf-confirm-title">${esc(title)}</h3>
            ${message ? `<p id="sf-confirm-msg" class="sf-confirm__copy">${esc(message)}</p>` : `<p id="sf-confirm-msg" class="sf-confirm__copy" hidden></p>`}
          </div>
          <div class="sf-confirm__acts">
            <button type="button" class="sf-btn sf-btn--ghost" data-sf-confirm-cancel>${esc(cancelLabel)}</button>
            <button type="button" class="${okCls}" data-sf-confirm-ok>${esc(okLabel)}</button>
          </div>
        </div>`;

      confirmSheetEl.querySelector("[data-sf-confirm-cancel]")?.addEventListener("click", () => {
        sheetHide(confirmSheetEl);
      });
      confirmSheetEl.querySelector("[data-sf-confirm-ok]")?.addEventListener("click", () => {
        const pending = confirmPending;
        confirmPending = null;
        sheetHide(confirmSheetEl);
        if (pending) pending(true);
      });

      sheetShow(confirmSheetEl);
      setTimeout(() => confirmSheetEl.querySelector("[data-sf-confirm-ok]")?.focus(), 60);
    });
  }

  // —— Action sheet: secondary actions for a card ————————————————————————
  let actionSheet = null;

  function closeActions() {
    if (actionSheet) sheetHide(actionSheet);
  }

  /** actions: [{ label, sub?, icon, onClick?, href? }] — falsy items are skipped. */
  function actions(title, items, opts) {
    const list = (items || []).filter(Boolean);
    if (!list.length) return;
    if (!actionSheet) actionSheet = sheetCreate("sf-action-sheet");
    const sub = opts && opts.sub;
    actionSheet.innerHTML = `<button type="button" class="m-sheet__backdrop" aria-label="Close"></button>
      <div class="m-sheet__panel" role="dialog" aria-modal="true" aria-labelledby="sf-actions-title">
        ${sheetHeadHtml("sf-actions-title", title, sub)}
        <div class="sf-action-list"></div>
      </div>`;
    const host = actionSheet.querySelector(".sf-action-list");
    list.forEach((it) => {
      const el = document.createElement(it.href ? "a" : "button");
      el.className = "sf-action";
      if (it.href) el.href = it.href;
      else el.type = "button";
      el.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${esc(it.icon || "chevron_right")}</span>
        <span><b>${esc(it.label)}</b>${it.sub ? `<small>${esc(it.sub)}</small>` : ""}</span>`;
      el.addEventListener("click", (e) => {
        // Close first, then act: the sheet's history entry must be gone before the page changes.
        e.preventDefault();
        closeActions();
        if (it.onClick) it.onClick();
        if (it.href) go(it.href);
      });
      host.appendChild(el);
    });
    sheetShow(actionSheet);
    setTimeout(() => host.querySelector(".sf-action")?.focus(), 60);
  }

  function init() {
    document.addEventListener("click", (e) => {
      const lotsBtn = e.target.closest("[data-sf-rec-lots]");
      if (lotsBtn) {
        e.preventDefault();
        const panel = document.getElementById(lotsBtn.getAttribute("aria-controls") || "");
        const chev = lotsBtn.querySelector(".sf-rec__chev");
        if (panel) {
          const open = panel.hidden;
          panel.hidden = !open;
          lotsBtn.setAttribute("aria-expanded", open ? "true" : "false");
          if (chev) chev.textContent = open ? "expand_less" : "expand_more";
        }
        return;
      }
      const printDc = e.target.closest("[data-sf-dc-print]");
      if (printDc) {
        e.preventDefault();
        printUrl(printDc.getAttribute("data-sf-dc-print"));
        return;
      }
      const qr = e.target.closest("[data-sf-qr]");
      if (qr) {
        e.preventDefault();
        qrSheet({
          title: qr.getAttribute("data-qr-title") || qr.querySelector("b")?.textContent || "QR code",
          sub: qr.getAttribute("data-qr-sub") || "",
          img: qr.getAttribute("data-qr-img"),
          code: qr.getAttribute("data-qr-code") || "",
          caption: qr.getAttribute("data-qr-caption") || "",
          printHref: qr.getAttribute("data-qr-printhref") || "",
          pageHref: qr.getAttribute("data-qr-pagehref") || "",
          trackHref: qr.getAttribute("data-qr-trackhref") || "",
        });
        return;
      }
      const tab = e.target.closest("#sf-tab-dpr[aria-disabled='true']");
      if (tab) e.preventDefault();
    });
    if (global.ShopFloorScan && document.getElementById("sf-tab-dpr")) {
      global.ShopFloorScan.wireMachineDprTab();
    }
  }

  /** Staggered fade-up wave for queue cards (same feel as Outward posted). */
  function waveEnter(list, selector, opts) {
    if (!list) return;
    const max = (opts && opts.max) || 8;
    const stepMs = (opts && opts.stepMs) || 45;
    const reduce =
      typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const items = [...list.querySelectorAll(selector)];
    items.forEach((el) => {
      el.classList.remove("m-enter", "sf-pick--enter", "out-pick--enter");
      el.style.removeProperty("--sf-stagger");
      el.style.removeProperty("--out-stagger");
    });
    if (reduce || !items.length) return;
    items.forEach((el, i) => {
      el.style.setProperty("--sf-stagger", `${Math.min(i, max) * stepMs}ms`);
    });
    void list.offsetWidth;
    items.forEach((el) => el.classList.add("sf-pick--enter"));
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  global.SFUI = {
    esc,
    icon,
    DC_STAGES,
    dcStage,
    dcPipeHtml,
    dcStageBlock,
    dcStageChip,
    dcMetaLine,
    statusChip,
    crossLinks,
    more,
    facts,
    kv,
    trackLink,
    stateHtml,
    paths,
    trackDestination,
    actions,
    closeActions,
    confirm,
    wireBack,
    go,
    printUrl,
    qrRow,
    qrButton,
    qrSheet,
    sheetCreate,
    sheetShow,
    sheetHide,
    sheetHeadHtml,
    dcActionGrid,
    waveEnter,
  };
})(window);
