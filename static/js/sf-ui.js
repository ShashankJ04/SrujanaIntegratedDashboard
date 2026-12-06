/** Shop-floor presentational helpers shared by Machine DPR, Weighing, Outward, Inward, DC hub and lot trail.
 *  Markup only — no API calls except what the Track sheet's QR photo fallback already uses (ShopFloorScan.readPhoto). */
(function (global) {
  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]),
    );
  }

  function perms() {
    return global.SF_PERMS || {};
  }

  // —— DC logistics stages (E-Way → Gate → Out → In) ——————————————————————
  const DC_STAGES = [
    { key: "eway", label: "Pending E-WayBill", short: "E-Way", icon: "receipt_long" },
    { key: "security", label: "Security Dispatch", short: "Gate", icon: "shield_person" },
    { key: "dispatched", label: "Dispatched", short: "Out", icon: "local_shipping" },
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
    return {
      key: hit.key,
      label: report?.dispatchStageLabel || hit.label,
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

  function stateHtml(kind, title, text) {
    const icon = kind === "error" ? "error" : kind === "loading" ? "progress_activity" : "inbox";
    return `<div class="sf-state sf-state--${esc(kind)}" ${kind === "error" ? 'role="alert"' : ""}>
      <span class="material-symbols-outlined" aria-hidden="true">${icon}</span>
      ${title ? `<strong>${esc(title)}</strong>` : ""}${text ? `<span>${esc(text)}</span>` : ""}
    </div>`;
  }

  // —— Track: read-only destination for any shop-floor code ————————————————
  function trackDestination(parsed) {
    if (!parsed) return null;
    const p = perms();
    if (parsed.kind === "bin") return p.weighing ? paths.binWeigh(parsed.token) : paths.binTag(parsed.token);
    return global.ShopFloorScan ? global.ShopFloorScan.destinationFor(parsed) : null;
  }

  function codeLabel(parsed) {
    if (!parsed) return "";
    if (parsed.kind === "dc") return `DC ${parsed.reportNo}`;
    if (parsed.kind === "lot") return `lot ${parsed.lotNo}`;
    if (parsed.kind === "return") return `return QR ${parsed.qdId}`;
    if (parsed.kind === "bin") return "a bin card";
    if (parsed.kind === "machine") return "a machine QR";
    return "a shop-floor code";
  }

  // —— Scan handoff chip (foreign code scanned in a module) ———————————————
  function handoffActions(parsed) {
    const p = perms();
    const acts = [];
    if (parsed.kind === "dc") {
      if (p.inward) acts.push({ href: paths.inwardReceive(parsed.reportNo), label: "Receive in Inward", icon: "move_to_inbox", primary: true });
      if (p.outward) acts.push({ href: paths.outwardPosted(parsed.reportNo), label: "Open in Outward", icon: "local_shipping" });
      if (p.track) acts.push({ href: paths.dc(parsed.reportNo), label: "Track DC", icon: "travel_explore" });
    } else if (parsed.kind === "lot") {
      if (p.track) acts.push({ href: paths.lot(parsed.lotNo), label: "Track lot", icon: "travel_explore", primary: true });
    } else if (parsed.kind === "bin") {
      if (p.weighing) acts.push({ href: paths.binWeigh(parsed.token), label: "Open in Weighing", icon: "scale", primary: true });
      acts.push({ href: paths.binTag(parsed.token), label: "View tag", icon: "label" });
    } else if (parsed.kind === "machine") {
      acts.push({ href: `/machine/${encodeURIComponent(parsed.token)}`, label: "Open Machine DPR", icon: "precision_manufacturing", primary: true });
    } else if (parsed.kind === "return") {
      if (p.track) acts.push({ href: paths.ret(parsed.qdId), label: "Track return QR", icon: "travel_explore", primary: true });
    }
    return acts;
  }

  let handoffEl = null;
  function hideHandoff() {
    if (handoffEl) handoffEl.hidden = true;
  }

  /** Show "This is DC …" with links to where it belongs. Returns true when shown. */
  function handoff(parsed, opts) {
    if (!parsed) return false;
    const where = (opts && opts.where) || "this screen";
    const acts = handoffActions(parsed);
    if (!handoffEl) {
      handoffEl = document.createElement("div");
      handoffEl.className = "sf-handoff";
      handoffEl.setAttribute("role", "status");
      const top = document.querySelector(".sf-shop-top");
      if (top && top.parentNode) top.parentNode.insertBefore(handoffEl, top.nextSibling);
      else document.body.prepend(handoffEl);
      handoffEl.addEventListener("click", (e) => {
        if (e.target.closest(".sf-handoff__x")) hideHandoff();
      });
    }
    const links = acts.length
      ? crossLinks(acts, "Open where this belongs").replace('class="sf-xlinks"', 'class="sf-xlinks" style="margin:0"')
      : `<span>You don't have access to where this belongs.</span>`;
    handoffEl.innerHTML = `<span class="sf-handoff__msg">This is <b>${esc(codeLabel(parsed))}</b> — not used on ${esc(where)}.</span>
      ${links}
      <button type="button" class="sf-handoff__x" aria-label="Dismiss"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>`;
    handoffEl.hidden = false;
    return true;
  }

  // —— Track sheet ————————————————————————————————————————————————————————
  let trackSheet = null;
  let trackReader = null;

  function stopTrackCamera() {
    if (trackReader) {
      const r = trackReader;
      trackReader = null;
      r.stop().catch(() => {}).finally(() => {
        try { r.clear(); } catch (_) { /* ignore */ }
      });
    }
  }

  function closeTrack() {
    stopTrackCamera();
    if (trackSheet) trackSheet.hidden = true;
    document.body.classList.remove("m-sheet-open");
  }

  function goTrack(raw) {
    const errEl = trackSheet.querySelector(".sf-track-err");
    const text = String(raw || "").trim();
    if (!text) return;
    const scan = global.ShopFloorScan;
    const parsed = scan ? scan.parse(text) : null;
    const dest = trackDestination(parsed);
    if (!dest) {
      errEl.textContent = "Not a bin, lot, DC, return or machine code.";
      return;
    }
    errEl.textContent = "";
    closeTrack();
    global.location.assign(dest);
  }

  function startTrackCamera() {
    const scan = global.ShopFloorScan;
    const errEl = trackSheet.querySelector(".sf-track-err");
    errEl.textContent = "";
    if (scan && scan.hasNativeScanner()) {
      scan.scanNative().then(goTrack).catch(() => {});
      return;
    }
    if (global.Html5Qrcode && global.isSecureContext) {
      const host = trackSheet.querySelector(".sf-track-reader");
      host.id = host.id || "sf-track-reader";
      trackReader = new global.Html5Qrcode(host.id);
      trackReader
        .start({ facingMode: "environment" }, { fps: 10, qrbox: 240 }, (text) => {
          stopTrackCamera();
          goTrack(text);
        })
        .catch(() => {
          trackReader = null;
          trackSheet.querySelector(".sf-track-photo").click();
        });
      return;
    }
    trackSheet.querySelector(".sf-track-photo").click();
  }

  function buildTrackSheet() {
    const el = document.createElement("div");
    el.className = "sf-sheet";
    el.hidden = true;
    el.innerHTML = `<button type="button" class="sf-sheet__backdrop" aria-label="Close Track"></button>
      <div class="sf-sheet__panel" role="dialog" aria-modal="true" aria-labelledby="sf-track-title">
        <div class="sf-sheet__grab" aria-hidden="true"></div>
        <div class="sf-sheet__head">
          <span class="material-symbols-outlined" aria-hidden="true" style="color:var(--sf-primary)">travel_explore</span>
          <div>
            <h3 id="sf-track-title">Track</h3>
            <p>Scan or type any bin, lot, DC or return code. Opens read-only.</p>
          </div>
          <button type="button" class="sf-handoff__x" data-sf-track-close aria-label="Close"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>
        </div>
        <form class="sf-track-form" autocomplete="off">
          <span class="sf-track-input-wrap">
            <span class="material-symbols-outlined sf-track-search-ico" aria-hidden="true">search</span>
            <input type="search" enterkeyhint="go" placeholder="LN/… · DC/… · QR text" aria-label="Code to track" />
          </span>
          <button type="button" class="sf-btn sf-btn--scan" data-sf-track-cam aria-label="Scan with camera"><span class="material-symbols-outlined" aria-hidden="true">qr_code_scanner</span></button>
          <button type="submit" class="sf-btn">Go</button>
        </form>
        <input class="sf-track-photo" type="file" accept="image/*" capture="environment" hidden />
        <div class="sf-track-reader"></div>
        <p class="sf-track-err" role="alert"></p>
        <p class="sf-track-hint">Bin → ${perms().weighing ? "Weighing card" : "bin tag"} · Lot → lot trail · DC → DC status · Return → return QR</p>
      </div>`;
    document.body.appendChild(el);
    el.querySelector(".sf-sheet__backdrop").addEventListener("click", closeTrack);
    el.querySelector("[data-sf-track-close]").addEventListener("click", closeTrack);
    el.querySelector("form").addEventListener("submit", (e) => {
      e.preventDefault();
      goTrack(el.querySelector("input[type=search]").value);
    });
    el.querySelector("[data-sf-track-cam]").addEventListener("click", startTrackCamera);
    el.querySelector(".sf-track-photo").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file || !global.ShopFloorScan) return;
      try {
        goTrack(await global.ShopFloorScan.readPhoto(file));
      } catch (err) {
        el.querySelector(".sf-track-err").textContent = err.message || "Could not read that photo.";
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !el.hidden) closeTrack();
    });
    return el;
  }

  function openTrack() {
    if (!trackSheet) trackSheet = buildTrackSheet();
    trackSheet.hidden = false;
    trackSheet.querySelector(".sf-track-err").textContent = "";
    document.body.classList.add("m-sheet-open");
    const input = trackSheet.querySelector("input[type=search]");
    input.value = "";
    setTimeout(() => input.focus(), 60);
  }

  /** Back link: same-origin referrer when there is one, else the fallback (Home). */
  function wireBack(el, fallback) {
    if (!el) return;
    let ref = null;
    try {
      ref = document.referrer ? new URL(document.referrer) : null;
    } catch (_) {
      ref = null;
    }
    const usable = ref && ref.origin === global.location.origin && ref.href !== global.location.href;
    el.setAttribute("href", usable ? ref.pathname + ref.search : fallback || "/app");
    if (!usable) return;
    el.addEventListener("click", (e) => {
      if (global.history.length <= 1) return;
      e.preventDefault();
      global.history.back();
    });
  }

  // —— Action sheet: secondary actions for a card ————————————————————————
  let actionSheet = null;

  function closeActions() {
    if (!actionSheet) return;
    actionSheet.hidden = true;
    if (!trackSheet || trackSheet.hidden) document.body.classList.remove("m-sheet-open");
  }

  /** actions: [{ label, sub?, icon, onClick?, href? }] — falsy items are skipped. */
  function actions(title, items, opts) {
    const list = (items || []).filter(Boolean);
    if (!list.length) return;
    if (!actionSheet) {
      actionSheet = document.createElement("div");
      actionSheet.className = "sf-sheet";
      actionSheet.hidden = true;
      document.body.appendChild(actionSheet);
      actionSheet.addEventListener("click", (e) => {
        if (e.target.closest(".sf-sheet__backdrop, [data-sf-actions-close]")) closeActions();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !actionSheet.hidden) closeActions();
      });
    }
    const sub = opts && opts.sub;
    actionSheet.innerHTML = `<button type="button" class="sf-sheet__backdrop" aria-label="Close"></button>
      <div class="sf-sheet__panel" role="dialog" aria-modal="true" aria-labelledby="sf-actions-title">
        <div class="sf-sheet__grab" aria-hidden="true"></div>
        <div class="sf-sheet__head">
          <div>
            <h3 id="sf-actions-title">${esc(title)}</h3>
            ${sub ? `<p>${esc(sub)}</p>` : ""}
          </div>
          <button type="button" class="sf-handoff__x" data-sf-actions-close aria-label="Close"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>
        </div>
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
      if (it.onClick) {
        el.addEventListener("click", (e) => {
          if (!it.href) e.preventDefault();
          closeActions();
          it.onClick();
        });
      }
      host.appendChild(el);
    });
    actionSheet.hidden = false;
    document.body.classList.add("m-sheet-open");
    setTimeout(() => host.querySelector(".sf-action")?.focus(), 60);
  }

  function init() {
    document.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-sf-track]");
      if (!btn) return;
      e.preventDefault();
      openTrack();
    });
    document.addEventListener("click", (e) => {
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
    DC_STAGES,
    dcStage,
    dcPipeHtml,
    dcStageBlock,
    dcStageChip,
    dcMetaLine,
    statusChip,
    crossLinks,
    more,
    stateHtml,
    paths,
    handoff,
    hideHandoff,
    openTrack,
    trackDestination,
    actions,
    closeActions,
    wireBack,
    waveEnter,
  };
})(window);
