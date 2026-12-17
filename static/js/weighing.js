window.WeighingPage = (() => {
  const statusEl = document.getElementById("weigh-status");
  const pendingEl = document.getElementById("weigh-pending");
  const postedEl = document.getElementById("weigh-posted");
  const detailEl = document.getElementById("weigh-detail");
  const dateEl = document.getElementById("weigh-date");
  const rangeDayBtn = document.getElementById("weigh-range-day");
  const rangeMonthBtn = document.getElementById("weigh-range-month");
  const queryEl = document.getElementById("weigh-query");
  const listTabWaiting = document.getElementById("weigh-tab-waiting");
  const listTabPosted = document.getElementById("weigh-tab-posted");
  const SHIFT_LABELS = { "1": "1st", "2": "2nd", "3": "3rd", G: "General" };
  let openToken = "";
  let dateFilter = "";
  /** Waiting + posted lists: "day" = exact date, "month" = calendar month of dateFilter. */
  let pendingRange = "month";
  /** Active rail list tab: "waiting" | "posted". */
  let listTab = "waiting";
  let lastPending = [];
  let lastPosted = [];

  function todayIso() {
    const t = new Date();
    const m = String(t.getMonth() + 1).padStart(2, "0");
    const d = String(t.getDate()).padStart(2, "0");
    return `${t.getFullYear()}-${m}-${d}`;
  }

  function shiftLabel(code) {
    const key = String(code || "").trim().toUpperCase() || "1";
    return SHIFT_LABELS[key] || key;
  }

  function isOtCard(card) {
    return String(card?.otFlag || "").trim().toUpperCase() === "Y";
  }

  function formatOtClock(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const parts = s.split(":");
    if (parts.length < 2) return s;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return s.slice(0, 5);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  function prodTolerancePct(payload) {
    const pct = Number(payload && payload.prodTolerancePct);
    return Number.isFinite(pct) && pct > 0 ? pct : 0;
  }

  function maxProducibleQty(available, tolerancePct) {
    const rem = Math.max(0, Number(available) || 0);
    const pct = Math.max(0, Number(tolerancePct) || 0);
    return rem * (1 + pct / 100);
  }

  function setStatus(msg, isError) {
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isError);
  }

  function phoneToast(msg, ok) {
    if (!window.matchMedia("(max-width: 768px)").matches) return;
    let el = document.getElementById("m-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "m-toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    el.className = "m-toast " + (ok ? "m-toast--ok" : "m-toast--err");
    el.innerHTML = (ok
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path class="m-toast__tick" d="m8 12.5 3 3 5-6.5"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>') +
      "<span>" + esc(msg) + "</span>";
    void el.offsetWidth;
    el.classList.add("is-in");
    if (ok && navigator.vibrate) navigator.vibrate(10);
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("is-in"), ok ? 2500 : 4000);
  }

  function tokenFrom(raw) {
    const parsed = window.ShopFloorScan?.parse(raw);
    if (parsed && parsed.kind === "bin") return parsed.token;
    const s = String(raw || "").trim();
    const match = s.match(/\/bin\/([^/?#]+)/);
    if (match) return decodeURIComponent(match[1]);
    return s;
  }

  /** Bin QR resolves on the server (weighing card or lot); other codes go to tracking. */
  function openScannedQr(raw) {
    setStatus("");
    window.ShopFloorScan.follow(raw, "weighing", {
      local: (parsed) => {
        const dest = `/bin/${encodeURIComponent(parsed.token)}`;
        if (window.SFNav) window.SFNav.go(dest);
        else window.location.assign(dest);
      },
      unknown: (text) => window.ShopFloorScan.globalSearch(text),
    });
  }

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
    );
  }

  function fmt(v) {
    if (v === null || v === undefined || v === "") return "—";
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : String(v);
  }

  function cardTagCode(card) {
    const lot = String(card?.lotNo || "").trim();
    if (lot) return lot;
    return String(card?.partNo || "").trim();
  }

  function cardTagDisplay(card) {
    const code = cardTagCode(card);
    if (!code) return "";
    return String(card?.lotNo || "").trim() ? `# ${code}` : code;
  }

  function groupByMachine(cards) {
    const groups = new Map();
    cards.forEach((card) => {
      const key = card.machineLabel || card.machineId || "Machine";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(card);
    });
    return groups;
  }

  function findQuery() {
    return queryEl && queryEl.value ? String(queryEl.value).trim().toLowerCase() : "";
  }

  function cardMatches(card, query) {
    if (!query) return true;
    const hay = [
      card.partNo,
      card.partName,
      card.machineLabel,
      card.machineId,
      card.operatorLabel,
      card.lotNo,
      card.qrToken,
      card.productionDate,
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(query);
  }

  function looksLikeTag(raw) {
    if (window.ShopFloorScan?.looksLike(raw)) return true;
    const text = String(raw || "").trim();
    if (!text) return false;
    if (/\/bin\//i.test(text) || /\/machine\//i.test(text)) return true;
    return !/\s/.test(text) && text.length >= 16;
  }

  function partFields(card) {
    const partNo = String(card?.partNo || "").trim();
    const partName = String(card?.partName || "").trim();
    return {
      partNo: partNo || partName || "Part",
      partName: partName && partName !== partNo ? partName : "",
    };
  }

  /** Badge only when Accept/Disposition was stamped on weigh post (`qaViaWeigh`). */
  function weighQaListBadge(card) {
    const s = String(card?.qaViaWeigh || "").trim().toUpperCase();
    if (s === "A") {
      return window.SFUI
        ? window.SFUI.statusChip("done", "QA Accept")
        : `<span class="weigh-pick-qa weigh-pick-qa--accept">QA Accept</span>`;
    }
    if (s === "R") {
      return window.SFUI
        ? window.SFUI.statusChip("danger", "Disposition")
        : `<span class="weigh-pick-qa weigh-pick-qa--disp">Disposition</span>`;
    }
    return "";
  }

  function formatProdDate(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    return text;
  }

  function cardButton(card, posted) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "weigh-pick" + (card.qrToken === openToken ? " is-on" : "");
    const qty = posted ? card.producedQty : card.machineQty;
    const { partNo, partName } = partFields(card);
    const tagDisplay = String(card?.lotNo || "").trim() ? cardTagDisplay(card) : "";
    const operator = card.operatorLabel || "";
    const prodDate = formatProdDate(card.productionDate);
    const qaBadge = posted ? weighQaListBadge(card) : "";
    btn.innerHTML = `
      <span class="weigh-pick-body">
        <span class="weigh-pick-top">
          <strong class="weigh-pick-title">
            <span class="material-symbols-outlined weigh-pick-part-ico" aria-hidden="true">deployed_code</span>
            <span class="weigh-pick-partno">${esc(partNo)}</span>
          </strong>
          ${
            qaBadge || prodDate
              ? `<span class="weigh-pick-top-end">${qaBadge}${
                  prodDate
                    ? `<span class="weigh-pick-date" title="Production date">${esc(prodDate)}</span>`
                    : ""
                }</span>`
              : ""
          }
        </span>
        ${partName ? `<span class="weigh-pick-name">${esc(partName)}</span>` : ""}
        <span class="weigh-pick-meta">
          ${
            tagDisplay
              ? `<span class="weigh-pick-part"><span class="material-symbols-outlined" aria-hidden="true">tag</span>${esc(tagDisplay)}</span>`
              : ""
          }
          ${
            operator
              ? `<span class="weigh-pick-op"><span class="material-symbols-outlined" aria-hidden="true">person</span><span>${esc(operator)}</span></span>`
              : ""
          }
          ${
            qty != null && qty !== ""
              ? `<span class="weigh-pick-qty"><span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>${esc(fmt(qty))}${posted ? " nos" : " est nos."}</span>`
              : ""
          }
        </span>
      </span>
      <span class="weigh-pick-chev" aria-hidden="true">
        <span class="material-symbols-outlined">chevron_right</span>
      </span>`;
    btn.addEventListener("click", () => openCard(card.qrToken));
    return btn;
  }

  const WEIGH_FILTER_KEY = "sfWeighFilters";
  /** Where the list was scrolled before a card covered it (or before the page was left). */
  let listScroll = null;

  function listScrollEls() {
    return [pendingEl, postedEl, document.querySelector(".weigh-rail")];
  }

  function keepListScroll() {
    if (!openToken && window.SFNav) listScroll = window.SFNav.view.readScroll(listScrollEls());
  }

  function restoreListScroll() {
    if (listScroll && window.SFNav) window.SFNav.view.applyScroll(listScroll, listScrollEls());
    listScroll = null;
  }

  function saveWeighFilters() {
    try {
      sessionStorage.setItem(
        WEIGH_FILTER_KEY,
        JSON.stringify({
          dateFilter: dateEl?.value || dateFilter || todayIso(),
          pendingRange,
          listTab,
          query: queryEl?.value || "",
          // With a card open the list is covered, so keep the offset it had before.
          scroll: openToken ? listScroll : window.SFNav?.view.readScroll(listScrollEls()) || null,
        })
      );
    } catch (_) {
      /* private mode */
    }
  }

  function restoreWeighFilters(withView) {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(WEIGH_FILTER_KEY) || "null");
    } catch (_) {
      saved = null;
    }
    if (!saved || typeof saved !== "object") return false;
    if (withView) {
      if (queryEl && typeof saved.query === "string") queryEl.value = saved.query;
      listScroll = saved.scroll || null;
    }
    const nextDate = String(saved.dateFilter || "").trim();
    if (nextDate && dateEl) {
      dateEl.value = nextDate;
      dateFilter = nextDate;
    }
    if (saved.pendingRange === "day" || saved.pendingRange === "month") {
      setPendingRange(saved.pendingRange);
    }
    if (saved.listTab === "waiting" || saved.listTab === "posted") {
      setListTab(saved.listTab);
    }
    return true;
  }

  function tagUrl(card, print) {
    const params = new URLSearchParams();
    if (card.binsCount) params.set("bins", String(card.binsCount));
    if (print) params.set("print", "1");
    const qs = params.toString();
    return `/bin/${encodeURIComponent(card.qrToken)}/tag${qs ? `?${qs}` : ""}`;
  }

  function printTag(card) {
    window.SFUI.printUrl(tagUrl(card));
  }

  function renderGroup(parent, cards, posted) {
    groupByMachine(cards).forEach((groupCards, machine) => {
      const group = document.createElement("div");
      group.className =
        "weigh-group" + (posted ? " weigh-group--posted" : " weigh-group--waiting");
      const head = document.createElement("div");
      head.className = "weigh-group-head";
      head.innerHTML = `
        <div class="weigh-group-machine">
          <span class="material-symbols-outlined weigh-group-status" aria-hidden="true">precision_manufacturing</span>
          <h3 class="weigh-group-name">${esc(machine)}</h3>
        </div>
        <span class="weigh-group-hint">${
          posted
            ? `${groupCards.length}`
            : `<span class="material-symbols-outlined" aria-hidden="true">touch_app</span>Tap to weigh`
        }</span>`;
      group.appendChild(head);
      groupCards.forEach((card) => group.appendChild(cardButton(card, posted)));
      parent.appendChild(group);
    });
  }

  function setListCounts(waitingCount, postedCount) {
    const waitEl = document.getElementById("weigh-waiting-count");
    const postEl = document.getElementById("weigh-posted-count");
    if (waitEl) waitEl.textContent = String(waitingCount);
    if (postEl) postEl.textContent = String(postedCount);
  }

  function renderLists(pending, posted) {
    const query = findQuery();
    const waiting = pending.filter((card) => cardMatches(card, query));
    const done = posted.filter((card) => cardMatches(card, query));
    pendingEl.innerHTML = "";
    postedEl.innerHTML = "";
    setListCounts(waiting.length, done.length);
    if (!waiting.length) {
      const waitScope =
        !dateFilter ? "" : pendingRange === "month" ? " this month" : " on this date";
      pendingEl.innerHTML = isPhone()
        ? `<div class="weigh-empty m-empty"><svg class="m-ico m-ico--40" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-inbox"></use></svg><p>${query ? "No waiting bins match that search." : `Nothing waiting${waitScope}.`}</p></div>`
        : `<p class="weigh-empty">${query ? "No waiting bins match that search." : `Nothing waiting${waitScope}.`}</p>`;
    } else {
      renderGroup(pendingEl, waiting, false);
      if (window.SFUI?.waveEnter) SFUI.waveEnter(pendingEl, ".weigh-pick");
      else if (window.PhoneUI) PhoneUI.stagger(pendingEl, ".weigh-pick");
    }
    if (!done.length) {
      const postScope =
        !dateFilter ? "" : pendingRange === "month" ? " this month" : " on this date";
      postedEl.innerHTML = isPhone()
        ? `<div class="weigh-empty m-empty"><svg class="m-ico m-ico--40" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-check-circle"></use></svg><p>${query ? "No posted bins match that search." : `Nothing posted${postScope}.`}</p></div>`
        : `<p class="weigh-empty">${query ? "No posted bins match that search." : `Nothing posted${postScope}.`}</p>`;
    } else {
      renderGroup(postedEl, done, true);
      if (window.SFUI?.waveEnter) SFUI.waveEnter(postedEl, ".weigh-pick");
      else if (window.PhoneUI) PhoneUI.stagger(postedEl, ".weigh-pick");
    }
  }

  async function refreshLists() {
    const [pendingRes, postedRes] = await Promise.all([
      ApiClient.getPendingBinCards(dateFilter || undefined, pendingRange),
      ApiClient.getPostedBinCards(dateFilter || undefined, pendingRange),
    ]);
    lastPending = (pendingRes && pendingRes.cards) || [];
    lastPosted = (postedRes && postedRes.cards) || [];
    renderLists(lastPending, lastPosted);
  }

  function setPendingRange(next) {
    pendingRange = next === "day" ? "day" : "month";
    if (rangeDayBtn) {
      rangeDayBtn.classList.toggle("is-on", pendingRange === "day");
      rangeDayBtn.setAttribute("aria-pressed", pendingRange === "day" ? "true" : "false");
    }
    if (rangeMonthBtn) {
      rangeMonthBtn.classList.toggle("is-on", pendingRange === "month");
      rangeMonthBtn.setAttribute("aria-pressed", pendingRange === "month" ? "true" : "false");
    }
    const dateCap = document.querySelector(".weigh-date-cap");
    if (dateCap) dateCap.textContent = pendingRange === "month" ? "Month of" : "Day";
  }

  function setListTab(next) {
    listTab = next === "posted" ? "posted" : "waiting";
    const waitingOn = listTab === "waiting";
    if (listTabWaiting) {
      listTabWaiting.classList.toggle("is-on", waitingOn);
      listTabWaiting.setAttribute("aria-selected", waitingOn ? "true" : "false");
    }
    if (listTabPosted) {
      listTabPosted.classList.toggle("is-on", !waitingOn);
      listTabPosted.setAttribute("aria-selected", waitingOn ? "false" : "true");
    }
    if (pendingEl) pendingEl.hidden = !waitingOn;
    if (postedEl) postedEl.hidden = waitingOn;
    if (window.SFUI?.waveEnter) {
      SFUI.waveEnter(waitingOn ? pendingEl : postedEl, ".weigh-pick");
    }
  }

  function isCompactChrome() {
    return window.matchMedia("(max-width: 860px)").matches;
  }

  function setCardOpen(open) {
    detailEl.classList.toggle("is-open", !!open);
    const layout = document.querySelector(".weigh-layout");
    if (layout) layout.classList.toggle("is-card", !!open);
    const compact = !!open && isCompactChrome();
    document.body.classList.toggle("weigh-detail-open", compact);
    const headerBack = document.getElementById("weigh-back-header");
    if (headerBack) headerBack.hidden = !compact;
    const scanForm = document.getElementById("weigh-scan");
    if (scanForm) scanForm.hidden = compact;
  }

  function backToList() {
    openToken = "";
    emptyDetail();
    renderLists(lastPending, lastPosted);
    restoreListScroll();
  }

  function isPhone() {
    return window.matchMedia("(max-width: 768px)").matches;
  }

  function phoneShake(el) {
    if (!el || !isPhone()) return;
    if (window.PhoneUI) PhoneUI.shake(el);
    else {
      el.classList.remove("m-shake");
      void el.offsetWidth;
      el.classList.add("m-shake");
    }
  }

  function iconButton(className, label, path, glyph, showLabel = true) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className + (isPhone() && glyph && showLabel ? " m-act" : "");
    btn.setAttribute("aria-label", label);
    if (isPhone() && glyph) {
      const word = label.replace(/\s+(card|tag)$/i, "");
      btn.innerHTML =
        `<svg class="m-ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-${glyph}"></use></svg>` +
        (showLabel ? `<span>${esc(word)}</span>` : "");
    } else {
      btn.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="${path}"/></svg>`;
    }
    return btn;
  }

  function backButton() {
    const btn = iconButton("weigh-back weigh-icon", "Back to bins", "M15.4 19.4 8 12l7.4-7.4 1.4 1.4L10.8 12l6 6z", "chevron-left", false);
    if (isPhone()) {
      btn.innerHTML =
        '<span class="material-symbols-outlined" aria-hidden="true">chevron_left</span>';
    }
    btn.addEventListener("click", closeCard);
    return btn;
  }

  /** Header Back: same step as the phone's Back button (history decides, then backToList runs). */
  function closeCard() {
    if (window.SFNav) window.SFNav.item.close();
    else backToList();
  }

  function emptyDetail() {
    setCardOpen(false);
    detailEl.classList.remove("weigh-detail--posted");
    detailEl.innerHTML = isPhone()
      ? `<div class="weigh-empty m-empty"><svg class="m-ico m-ico--40" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-scan"></use></svg><p>Scan a tag, or search by part, machine, or tag code.</p></div>`
      : `<p class="weigh-empty">Scan a tag, or search by part, machine, or tag code.</p>`;
  }

  function fact(label, value) {
    return `<div class="weigh-fact"><span>${esc(label)}</span><strong>${esc(value == null || value === "" ? "—" : fmt(value))}</strong></div>`;
  }

  function trailHtml(trail) {
    if (!trail) return "";
    const events = Array.isArray(trail.events) ? trail.events : [];
    const stages = Array.isArray(trail.stages) ? trail.stages : [];
    const hasEvents = events.length > 0;
    const hasStages = stages.length > 0;
    let body = "";
    if (!hasEvents && !hasStages) {
      body = `<p class="weigh-trail-empty">No outward or stock movement yet.</p>`;
    } else {
      if (hasEvents) {
        body += `<ul class="weigh-trail-list">`;
        for (const ev of events) {
          if (ev.kind !== "outward_dc") continue;
          const report = esc(ev.reportNo || "");
          const href = esc(ev.path || "");
          const title = href
            ? `<a class="weigh-trail-dc" href="${href}">${report || "DC"}</a>`
            : `<span class="weigh-trail-dc">${report || "DC"}</span>`;
          const meta = [
            ev.date,
            ev.supplierName,
            ev.process,
            ev.qty != null ? `${fmt(ev.qty)} nos` : "",
            ev.kgQty != null && Number(ev.kgQty) > 0 ? `${fmt(ev.kgQty)} kg` : "",
          ]
            .filter(Boolean)
            .map((x) => esc(x))
            .join(" · ");
          let receipts = "";
          const recv = Array.isArray(ev.receipts) ? ev.receipts : [];
          if (recv.length) {
            receipts = `<ul class="weigh-trail-receipts">${recv
              .map((r) => {
                const bits = [
                  r.date,
                  r.qty != null ? `${fmt(r.qty)} nos` : "",
                ]
                  .filter(Boolean)
                  .map((x) => esc(x))
                  .join(" · ");
                const viewPath = r.returnPath || (r.qdId ? `/return/${r.qdId}` : "");
                const printPath = r.printPath || (viewPath ? `${viewPath}/print` : "");
                if (!viewPath) {
                  return `<li><span class="weigh-trail-receipt-label">Received</span> ${bits}</li>`;
                }
                const sf = window.SFUI;
                const qrAct = sf
                  ? sf.qrButton({
                      title: `QA QR ${r.qdId}`,
                      sub: bits,
                      img: `/api/inward/return/${encodeURIComponent(r.qdId)}/qr.png`,
                      code: String(r.qdId),
                      printHref: `${printPath}?print=1`,
                      trackHref: viewPath,
                      pageHref: viewPath,
                    })
                  : `<a class="in-line-qr__btn" href="${esc(viewPath)}" title="View">View</a>`;
                return `<li class="weigh-trail-receipt-qr">
                  <a class="weigh-trail-receipt-main" href="${esc(viewPath)}"><span class="weigh-trail-receipt-label">QR ${esc(r.qdId)}</span> ${bits}</a>
                  <span class="weigh-trail-receipt-acts">${qrAct}</span>
                </li>`;
              })
              .join("")}</ul>`;
          }
          body += `<li class="weigh-trail-item">
            <div class="weigh-trail-item-head">
              <span class="material-symbols-outlined" aria-hidden="true">local_shipping</span>
              ${title}
            </div>
            ${meta ? `<p class="weigh-trail-meta">${meta}</p>` : ""}
            ${receipts}
          </li>`;
        }
        body += `</ul>`;
      }
      if (hasStages) {
        body += `<div class="weigh-trail-stock">
          <p class="weigh-trail-stock-label">On hand by stage</p>
          <div class="weigh-trail-stages">${stages
            .map(
              (s) =>
                `<span class="weigh-trail-stage"><span>${esc(s.name || `Stage ${s.id}`)}</span><strong>${esc(fmt(s.availableQty))}</strong></span>`
            )
            .join("")}</div>
        </div>`;
      }
    }
    return `<section class="weigh-section weigh-section--trail" aria-label="Lot trail">
      <h3 class="weigh-trail-title">
        <span class="material-symbols-outlined" aria-hidden="true">timeline</span>
        <span>Lot trail</span>
      </h3>
      ${body}
    </section>`;
  }

  function postedRecordHtml(card, reasons) {
    const sf = window.SFUI;
    const perms = window.SF_PERMS || {};
    const { partNo, partName } = partFields(card);
    const otOn = isOtCard(card);
    const otBit = otOn
      ? [formatOtClock(card.otFrom), formatOtClock(card.otTo)].filter(Boolean).join("–") || "yes"
      : "No";
    const category = card.category || (Number(card.ecsId) === 6 ? "NPD" : "Regular");
    const dateShift = [formatProdDate(card.productionDate), shiftLabel(card.shiftCode)].filter(Boolean).join(" · ");
    const lotNo = String(card.lotNo || "").trim();
    const viewHref = card.qrToken ? tagUrl(card) : "";
    const trackHref = lotNo && perms.track ? `/lot/${encodeURIComponent(lotNo)}` : "";
    const qrBtn = card.qrToken
      ? `<button type="button" class="sf-rec__trigger" data-sf-qr aria-label="Show QR code"
          data-qr-title="${esc(partNo || "Bin tag")}"
          data-qr-sub="${esc(lotNo)}"
          data-qr-caption="${esc(partName || "")}"
          data-qr-img="${esc(`/api/dpr/bin/${encodeURIComponent(card.qrToken)}/qr.png`)}"
          data-qr-printhref="${esc(tagUrl(card))}"
          data-qr-pagehref="${esc(viewHref)}"
          ${trackHref ? `data-qr-trackhref="${esc(trackHref)}"` : ""}>
          <span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span>
        </button>`
      : "";
    const one = (n) => Number(n) === 1;
    const chip = (icon, text, cls) =>
      `<span class="sf-rec__chip${cls || ""}"><span class="material-symbols-outlined" aria-hidden="true">${icon}</span>${text}</span>`;
    const chips = [
      dateShift ? chip("schedule", esc(dateShift)) : "",
      lotNo
        ? perms.track
          ? `<a class="sf-rec__chip sf-rec__chip--accent" href="${esc(sf.paths.lot(lotNo))}"><span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span>${esc(lotNo)}</a>`
          : chip("qr_code_2", esc(lotNo), " sf-rec__chip--accent")
        : "",
      card.machineLabel ? chip("precision_manufacturing", esc(card.machineLabel)) : "",
      card.operatorLabel ? chip("person", esc(card.operatorLabel)) : "",
      chip("category", esc(`${category} · OT: ${otBit}`), " sf-rec__chip--quiet"),
    ]
      .filter(Boolean)
      .join("");
    const kpi = (icon, label, value, unit) => `<div class="sf-rec__kpi">
        <div class="sf-rec__kpi-k"><span class="material-symbols-outlined" aria-hidden="true">${icon}</span><span>${esc(label)}</span></div>
        <p class="sf-rec__kpi-v">${esc(fmt(value))}${unit ? ` <span>${esc(unit)}</span>` : ""}</p>
      </div>`;
    const reasonPills = (reasons || [])
      .filter((row) => Number(row.quantity) > 0)
      .map((row) => `<span class="sf-rec__pill">${esc(row.label || "Reason")} · ${esc(fmt(row.quantity))}</span>`)
      .join("");
    return `<div class="sf-rec">
      <section class="sf-rec__hero" aria-label="Weighing record">
        <div class="sf-rec__idrow">
          <div class="sf-rec__id">
            <span class="material-symbols-outlined" aria-hidden="true">scale</span>
            <h2>${esc(partNo)}</h2>
            <span class="sf-rec__status"><span class="material-symbols-outlined" aria-hidden="true">check_circle</span>Posted</span>
          </div>
          ${qrBtn}
        </div>
        ${partName ? `<p class="sf-rec__name">${esc(partName)}</p>` : ""}
        <div class="sf-rec__chips">${chips}</div>
      </section>
      <section class="sf-rec__kpis" aria-label="Output">
        ${kpi("inventory_2", "Weighed", card.producedQty, "nos")}
        ${kpi("scale", "Weight", card.weightKg, "kg")}
        ${kpi("inbox", "Bins", card.binsCount, one(card.binsCount) ? "bin" : "bins")}
      </section>
      <section class="sf-rec__strip" aria-label="Tool and raw material">
        <div class="sf-rec__split sf-rec__split--even">
          <div class="sf-rec__cell">
            <div class="sf-rec__kpi-k"><span class="material-symbols-outlined" aria-hidden="true">build</span><span>Tool</span></div>
            <p>${esc(card.toolNo || "—")}</p>
          </div>
          <div class="sf-rec__cell">
            <div class="sf-rec__kpi-k"><span class="material-symbols-outlined" aria-hidden="true">layers</span><span>RM batch</span></div>
            <p>${esc(card.heatNo || "—")}</p>
          </div>
        </div>
      </section>
      <section class="sf-rec__card" aria-label="Rejections and wastage">
        <div class="sf-rec__card-h">
          <h3><span class="material-symbols-outlined" aria-hidden="true">report_problem</span>Rejections &amp; wastage</h3>
          <span class="sf-rec__scrap"><span class="material-symbols-outlined" aria-hidden="true">delete_sweep</span>Scrap: ${esc(fmt(card.scrapKg))} kg</span>
        </div>
        <div class="sf-rec__pair">
          <div class="sf-rec__loss sf-rec__loss--rej"><span>SF rejection</span><strong>${esc(fmt(card.sfRejectNos))} nos · ${esc(fmt(card.sfRejectKg))} kg</strong></div>
          <div class="sf-rec__loss sf-rec__loss--waste"><span>Setup wastage</span><strong>${esc(fmt(card.wastageNos))} nos · ${esc(fmt(card.wastageKg))} kg</strong></div>
        </div>
        ${
          reasonPills
            ? `<div class="sf-rec__reasons"><span class="sf-rec__reasons-k">Reasons:</span>${reasonPills}</div>`
            : ""
        }
      </section>
    </div>`;
  }

  function postedDetail(card, reasons) {
    detailEl.innerHTML = "";
    detailEl.classList.add("weigh-detail--posted");
    setCardOpen(true);
    if (isPhone()) {
      detailEl.innerHTML = postedRecordHtml(card, reasons);
      return;
    }
    const head = document.createElement("div");
    head.className = "weigh-head";
    const main = document.createElement("div");
    main.className = "weigh-head-main";
    const top = document.createElement("div");
    top.className = "weigh-head-top";
    const back = backButton();
    const copy = document.createElement("div");
    copy.className = "weigh-head-copy";
    const otBit = isOtCard(card)
      ? [formatOtClock(card.otFrom), formatOtClock(card.otTo)].filter(Boolean).join("–") || "OT"
      : "No";
    const otChip = isOtCard(card)
      ? `<span class="weigh-meta-ot"><span class="material-symbols-outlined" aria-hidden="true">more_time</span>OT ${esc([formatOtClock(card.otFrom), formatOtClock(card.otTo)].filter(Boolean).join("–") || "yes")}</span>`
      : "";
    const { partNo, partName } = partFields(card);
    const statusChip = window.SFUI ? window.SFUI.statusChip("posted") : "";
    copy.innerHTML = `
      <span class="weigh-kicker">${statusChip}</span>
      <h2 class="weigh-head-partno">${esc(partNo)}</h2>
      ${partName ? `<p class="weigh-head-partname">${esc(partName)}</p>` : ""}
      <p class="weigh-meta">
        ${card.machineLabel ? `<span class="weigh-meta-machine"><span class="material-symbols-outlined" aria-hidden="true">precision_manufacturing</span>${esc(card.machineLabel)}</span>` : ""}
        ${card.operatorLabel ? `<span class="weigh-meta-op"><span class="material-symbols-outlined" aria-hidden="true">person</span>${esc(card.operatorLabel)}</span>` : ""}
        ${otChip}
      </p>
      ${card.lotNo ? `<p class="weigh-lot sf-mono">${esc(card.lotNo)}</p>` : ""}`;
    top.append(back, copy);
    main.append(top);
    head.appendChild(main);
    const body = document.createElement("section");
    body.className = "weigh-section weigh-section--entry";
    const entryStats = [
      ["Weighed qty (nos)", card.producedQty],
      ["Weight (kg)", card.weightKg],
      ["Bins", card.binsCount],
      ["Date · Shift", `${formatProdDate(card.productionDate) || "—"} · ${shiftLabel(card.shiftCode)}`],
      ["Category", card.category || (Number(card.ecsId) === 6 ? "NPD" : "Regular")],
      ["Overtime", otBit],
      ["Tool", card.toolNo],
      ["RM batch", card.heatNo],
      ...(card.machineQty != null ? [["Planned qty (nos)", card.machineQty]] : []),
      ["SF rejection (nos)", card.sfRejectNos],
      ["SF rejection (kg)", card.sfRejectKg],
      ["Setup wastage (nos)", card.wastageNos],
      ["Setup wastage (kg)", card.wastageKg],
      ["Scrap (kg)", card.scrapKg],
    ];
    const chips = (reasons || [])
      .filter((row) => Number(row.quantity) > 0)
      .map((row) => `<span class="weigh-chip">${esc(row.label || "Reason")} · ${esc(fmt(row.quantity))}</span>`)
      .join("");
    const sf = window.SFUI;
    const perms = window.SF_PERMS || {};
    const viewHref = card.qrToken ? tagUrl(card) : "";
    const lotNo = String(card.lotNo || "").trim();
    const binTrack = lotNo ? `/lot/${encodeURIComponent(lotNo)}` : "";
    const actBtn = (href, icon, label) =>
      `<a class="sf-btn sf-btn--ghost" data-weigh-go href="${esc(href)}"><span class="material-symbols-outlined" aria-hidden="true">${icon}</span>${esc(label)}</a>`;
    const qrHtml =
      sf && card.qrToken
        ? sf.qrButton({
            title: card.lotNo || partNo || "Bin tag",
            sub: partName || "",
            img: `/api/dpr/bin/${encodeURIComponent(card.qrToken)}/qr.png`,
            code: card.lotNo || card.qrToken,
          })
        : "";
    body.innerHTML = `
      <div class="weigh-entry">${entryStats.map(([label, value]) => fact(label, value)).join("")}</div>
      ${chips ? `<div class="weigh-chips">${chips}</div>` : ""}
      <div class="weigh-posted-acts">
        ${qrHtml}
        <button type="button" class="sf-btn sf-btn--ghost" data-weigh-print><span class="material-symbols-outlined" aria-hidden="true">print</span>Print</button>
        ${viewHref ? actBtn(viewHref, "visibility", "View") : ""}
        ${perms.track && binTrack ? actBtn(binTrack, "travel_explore", "Track") : ""}
      </div>
    `;
    body.addEventListener("click", (e) => {
      if (e.target.closest("[data-weigh-print]")) {
        e.preventDefault();
        printTag(card);
        return;
      }
      const link = e.target.closest("[data-weigh-go]");
      if (link && window.SFUI) {
        e.preventDefault();
        window.SFUI.go(link.getAttribute("href"));
      }
    });
    detailEl.appendChild(head);
    detailEl.appendChild(body);
  }

  function heatsForTool(payload, toolId) {
    const tool = (payload.tools || []).find((t) => String(t.id) === String(toolId));
    return (payload.heats || []).filter((h) => {
      if (!tool || tool.rmId == null || h.rmId == null) return true;
      return Number(tool.rmId) === Number(h.rmId);
    });
  }

  function renderForm(payload) {
    const card = payload.card;
    detailEl.innerHTML = "";
    detailEl.classList.remove("weigh-detail--posted");
    setCardOpen(true);
    const otOn = isOtCard(card);
    const otChip = otOn
      ? `<span class="weigh-meta-ot"><span class="material-symbols-outlined" aria-hidden="true">more_time</span>OT ${esc([formatOtClock(card.otFrom), formatOtClock(card.otTo)].filter(Boolean).join("–") || "yes")}</span>`
      : "";

    const head = document.createElement("div");
    head.className = "weigh-head";
    const main = document.createElement("div");
    main.className = "weigh-head-main";
    const top = document.createElement("div");
    top.className = "weigh-head-top";
    const copy = document.createElement("div");
    copy.className = "weigh-head-copy";
    const { partNo, partName } = partFields(card);
    const statusChip = window.SFUI ? window.SFUI.statusChip("waiting") : "";
    copy.innerHTML = `
      <span class="weigh-kicker">${statusChip}</span>
      <h2 class="weigh-head-partno">${esc(partNo)}</h2>
      ${partName ? `<p class="weigh-head-partname">${esc(partName)}</p>` : ""}
      <p class="weigh-meta">
        ${card.machineLabel ? `<span class="weigh-meta-machine"><span class="material-symbols-outlined" aria-hidden="true">precision_manufacturing</span>${esc(card.machineLabel)}</span>` : ""}
        ${card.operatorLabel ? `<span class="weigh-meta-op"><span class="material-symbols-outlined" aria-hidden="true">person</span>${esc(card.operatorLabel)}</span>` : ""}
        <span class="weigh-meta-shift"><span class="material-symbols-outlined" aria-hidden="true">schedule</span>${esc(shiftLabel(card.shiftCode))}</span>
        ${otChip}
        <span class="weigh-meta-est"><span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>${esc(fmt(card.machineQty))} est nos.</span>
      </p>`;
    top.append(backButton(), copy);
    main.appendChild(top);
    head.appendChild(main);
    detailEl.appendChild(head);
    if (payload.scheduleError) {
      const err = document.createElement("p");
      err.className = "weigh-status is-error";
      err.textContent = payload.scheduleError;
      detailEl.appendChild(err);
    }

    const form = document.createElement("form");
    form.className = "weigh-form";
    form.innerHTML = `
      <div class="weigh-form-body">
        <section class="weigh-section weigh-section--output">
          <div class="weigh-section-line">
            <h3><span class="material-symbols-outlined" aria-hidden="true">hourglass_top</span>Output</h3>
            <span class="weigh-section-badge"><span class="material-symbols-outlined" aria-hidden="true">monitor_weight</span>Weighing</span>
          </div>
          <div class="weigh-grid weigh-grid-3 weigh-output-fields">
            <label class="weigh-field weigh-field--sample"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">balance</span>Weight of 100 nos (kg)</span>
              <span class="weigh-input-unit">
                <input name="sampleKg" type="number" min="0" step="0.0001" inputmode="decimal" placeholder="0.000" />
                <span class="weigh-unit">kg</span>
              </span>
            </label>
            <label class="weigh-field weigh-field--weight"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">scale</span>Weight (kg)</span>
              <span class="weigh-input-unit weigh-input-unit--accent">
                <input name="weightKg" type="number" min="0" step="0.001" required inputmode="decimal" placeholder="0.000" />
                <span class="weigh-unit">kg</span>
              </span>
            </label>
            <label class="weigh-field weigh-field--qty"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">calculate</span>Weighed qty (nos)</span>
              <span class="weigh-input-unit">
                <input name="producedQty" type="number" min="1" step="1" required inputmode="numeric" placeholder="0" />
                <span class="weigh-unit">nos</span>
              </span>
            </label>
          </div>
        </section>
        <section class="weigh-section weigh-section--material">
          <h3><span class="material-symbols-outlined" aria-hidden="true">layers</span>Material</h3>
          <div class="weigh-grid">
            <label class="weigh-field"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">category</span>Category</span>
              <select name="ecsId" required>
                <option value="8">Regular</option>
                <option value="6">NPD</option>
              </select>
            </label>
            <label class="weigh-field"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">build</span>Tool</span><select name="toolId" required></select></label>
            <label class="weigh-field"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">qr_code_2</span>RM batch</span><select name="heatNo" required></select></label>
          </div>
          <p class="weigh-avail" id="weigh-avail"></p>
        </section>
        <section class="weigh-section weigh-section--losses">
          <div class="weigh-section-line">
            <h3><span class="material-symbols-outlined" aria-hidden="true">report_problem</span>Losses</h3>
            <span class="weigh-computed">SF rejection (nos): <strong id="weigh-sf">0</strong></span>
            <button type="button" class="weigh-add-reason" id="weigh-add-reason">
              <span class="material-symbols-outlined" aria-hidden="true">add_circle</span>
              Add rejection reason
            </button>
          </div>
          <div id="weigh-reasons"></div>
          <div class="weigh-grid weigh-grid-4 weigh-grid-losses">
            <label class="weigh-field"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">warning</span>SF rejection (kg)</span><input name="sfRejectKg" type="number" min="0" step="0.001" value="0" readonly tabindex="-1" /></label>
            <label class="weigh-field"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">tune</span>Setup wastage (nos)</span><input name="wastageNos" type="number" min="0" step="1" value="0" inputmode="numeric" /></label>
            <label class="weigh-field"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">tune</span>Setup wastage (kg)</span><input name="wastageKg" type="number" min="0" step="0.001" value="0" readonly tabindex="-1" /></label>
            <label class="weigh-field"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">delete_sweep</span>Scrap (kg)</span><input name="scrapQty" type="number" min="0" step="0.001" value="0" inputmode="decimal" /></label>
          </div>
        </section>
        <section class="weigh-section weigh-section--qa">
          <div class="weigh-qa-head">
            <h3><span class="material-symbols-outlined" aria-hidden="true">fact_check</span>In-house QA</h3>
            <span class="weigh-qa-note">Optional</span>
          </div>
          <p class="weigh-qa-hint">Leave blank to post only — QA can be done later in ERP.</p>
          <div class="weigh-qa-pills" role="radiogroup" aria-label="QA status">
            <button type="button" class="weigh-qa-pill" data-qa="A" aria-pressed="false">
              <span class="material-symbols-outlined" aria-hidden="true">check_circle</span>
              <span>Accept</span>
            </button>
            <button type="button" class="weigh-qa-pill" data-qa="R" aria-pressed="false">
              <span class="material-symbols-outlined" aria-hidden="true">undo</span>
              <span>Returned</span>
            </button>
          </div>
          <div class="weigh-grid weigh-grid-qa" id="weigh-qa-fields">
            <label class="weigh-field"><span class="weigh-field-label">Received qty (nos)</span>
              <input name="qaReceivedQty" type="number" min="0" step="1" inputmode="numeric" readonly tabindex="-1" disabled />
            </label>
            <label class="weigh-field"><span class="weigh-field-label">Received qty (kg)</span>
              <input name="qaQtyKg" type="number" min="0" step="0.001" inputmode="decimal" readonly tabindex="-1" disabled />
            </label>
            <label class="weigh-field weigh-field--full" id="weigh-qa-stage-wrap" hidden>
              <span class="weigh-field-label">Next Stage</span>
              <select name="nextStage" disabled></select>
            </label>
            <label class="weigh-field weigh-field--full">
              <span class="weigh-field-label">QA remarks</span>
              <input name="qaRemarks" type="text" placeholder="Required — e.g. Visual &amp; dimension OK" disabled />
            </label>
          </div>
        </section>
      </div>
      <div class="weigh-post">
        <label class="weigh-field weigh-bins"><span class="weigh-field-label"><span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>Bins</span>
          <input name="binsCount" type="number" min="1" step="1" value="" required inputmode="numeric" placeholder="Enter bins" />
        </label>
        <button type="submit"><span class="material-symbols-outlined" aria-hidden="true">check_circle</span>Post production entry</button>
      </div>
    `;
    detailEl.appendChild(form);

    const ecsSel = form.querySelector("[name=ecsId]");
    if (ecsSel) {
      const fromCard = Number(card.ecsId);
      if (fromCard === 6 || fromCard === 8) ecsSel.value = String(fromCard);
      else {
        const part = String(card.partNo || "").trim().toUpperCase();
        ecsSel.value = part.startsWith("NPD-") ? "6" : "8";
      }
    }

    const sampleInput = form.querySelector("[name=sampleKg]");
    const weightInput = form.querySelector("[name=weightKg]");
    const qtyInput = form.querySelector("[name=producedQty]");
    let qtyTouched = false;
    let lastAuto = "";
    function syncQtyFromSample() {
      const sample = Number(sampleInput.value);
      const weight = Number(weightInput.value);
      if (!(sample > 0) || !(weight > 0)) return;
      if (qtyTouched) return;
      const next = String(Math.round((weight * 100) / sample));
      qtyInput.value = next;
      lastAuto = next;
    }
    qtyInput.addEventListener("input", () => {
      qtyTouched = qtyInput.value !== "" && qtyInput.value !== lastAuto;
      if (!qtyInput.value) qtyTouched = false;
    });
    sampleInput.addEventListener("input", syncQtyFromSample);
    weightInput.addEventListener("input", syncQtyFromSample);

    const toolSel = form.querySelector("[name=toolId]");
    const heatSel = form.querySelector("[name=heatNo]");
    const stageSel = form.querySelector("[name=nextStage]");
    const qaFields = form.querySelector("#weigh-qa-fields");
    const stageWrap = form.querySelector("#weigh-qa-stage-wrap");
    const qaRecvInput = form.querySelector("[name=qaReceivedQty]");
    const qaKgInput = form.querySelector("[name=qaQtyKg]");
    const qaRemarksInput = form.querySelector("[name=qaRemarks]");
    let activeQa = "";
    if (stageSel) {
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = "--select--";
      stageSel.appendChild(blank);
      (payload.stages || []).forEach((st) => {
        const opt = document.createElement("option");
        opt.value = String(st.id);
        opt.textContent = st.name || String(st.id);
        stageSel.appendChild(opt);
      });
    }
    function fillQaFromWeighed() {
      // Received qty is always the weighed qty — not editable.
      if (qaRecvInput) qaRecvInput.value = qtyInput.value || "";
      if (qaKgInput) qaKgInput.value = weightInput.value || "";
    }
    function syncQaUi() {
      form.querySelectorAll(".weigh-qa-pill").forEach((btn) => {
        const on = btn.getAttribute("data-qa") === activeQa;
        btn.classList.toggle("is-on", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      });
      // Received qty mirrors weighed qty (read-only). Only remarks (+ Next Stage on Accept) are editable.
      const on = activeQa === "A" || activeQa === "R";
      const accept = activeQa === "A";
      if (qaFields) qaFields.classList.toggle("is-locked", !on);
      if (qaRecvInput) qaRecvInput.disabled = !on;
      if (qaKgInput) qaKgInput.disabled = !on;
      if (qaRemarksInput) qaRemarksInput.disabled = !on;
      if (stageWrap) {
        stageWrap.hidden = !accept;
        if (stageSel) {
          stageSel.disabled = !accept;
          if (!accept) stageSel.value = "";
        }
      }
      if (on) fillQaFromWeighed();
      else {
        if (qaRecvInput) qaRecvInput.value = "";
        if (qaKgInput) qaKgInput.value = "";
        if (qaRemarksInput) qaRemarksInput.value = "";
      }
    }
    qtyInput.addEventListener("input", () => {
      if (activeQa === "A" || activeQa === "R") fillQaFromWeighed();
    });
    weightInput.addEventListener("input", () => {
      if (activeQa === "A" || activeQa === "R") fillQaFromWeighed();
    });
    form.querySelectorAll(".weigh-qa-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-qa") || "";
        activeQa = activeQa === next ? "" : next;
        syncQaUi();
      });
    });
    syncQaUi();
    (payload.tools || []).forEach((tool) => {
      const opt = document.createElement("option");
      opt.value = String(tool.id);
      opt.textContent = tool.toolNo || String(tool.id);
      toolSel.appendChild(opt);
    });
    // Prefer a tool whose RM matches the coil chosen at Add to bin.
    const chosenHeat = card.rdId
      ? (payload.heats || []).find((h) => Number(h.rdId) === Number(card.rdId))
      : (payload.heats || []).find((h) => h.heatNo === card.heatNo);
    if (chosenHeat && chosenHeat.rmId != null) {
      const match = (payload.tools || []).find(
        (t) => t.rmId != null && Number(t.rmId) === Number(chosenHeat.rmId)
      );
      if (match) toolSel.value = String(match.id);
    }

    function fillHeats() {
      const preferredRd = card.rdId != null ? String(card.rdId) : "";
      const previous = heatSel.value || "";
      heatSel.innerHTML = "";
      heatsForTool(payload, toolSel.value).forEach((heat) => {
        const opt = document.createElement("option");
        const rd = heat.rdId != null ? String(heat.rdId) : "";
        // Value is the inward line. Two coils can share a heat number.
        opt.value = rd || heat.heatNo || "";
        opt.dataset.rdId = rd;
        opt.dataset.heatNo = heat.heatNo || "";
        const nos =
          heat.pieces != null && heat.pieces !== ""
            ? String(Math.round(Number(heat.pieces)))
            : "";
        const kg = heat.kg != null && heat.kg !== "" ? String(Number(heat.kg)) : "";
        opt.textContent = [heat.heatNo, nos, kg].filter(Boolean).join("----");
        heatSel.appendChild(opt);
      });
      const options = [...heatSel.options];
      if (previous && options.some((o) => o.value === previous)) {
        heatSel.value = previous;
      } else if (preferredRd && options.some((o) => o.value === preferredRd)) {
        heatSel.value = preferredRd;
      } else if (!preferredRd && card.heatNo) {
        const byHeat = options.filter((o) => o.dataset.heatNo === card.heatNo);
        if (byHeat.length === 1) heatSel.value = byHeat[0].value;
      }
      showAvail();
    }

    function selectedAvailability() {
      const sel = heatSel.selectedOptions[0];
      const rdId = sel?.dataset?.rdId || "";
      const heatNo = sel?.dataset?.heatNo || "";
      const matches = (row) =>
        rdId
          ? row.rdId != null && String(row.rdId) === rdId
          : Boolean(heatNo) && row.heatNo === heatNo;
      const fromAvail = (payload.availability || []).find(
        (row) => String(row.toolId) === toolSel.value && matches(row)
      );
      if (fromAvail) return fromAvail;
      return (payload.heats || []).find(matches);
    }

    function showAvail() {
      const hit = selectedAvailability();
      const el = form.querySelector("#weigh-avail");
      if (!hit) {
        el.textContent = "";
        el.innerHTML = "";
        el.classList.remove("is-warn");
        return;
      }
      const kgBit =
        hit.kg != null && hit.kg !== "" ? ` · ${Number(hit.kg)} kg` : "";
      const rem = Number(hit.pieces);
      const maxQty = maxProducibleQty(rem, prodTolerancePct(payload));
      el.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">info</span><span>${esc(fmt(hit.pieces))} nos still available on this batch${esc(kgBit)}</span>`;
      const qtyNow = Number(qtyInput.value);
      el.classList.toggle("is-warn", Number.isFinite(qtyNow) && qtyNow > 0 && qtyNow - maxQty > 1e-9);
    }

    toolSel.addEventListener("change", fillHeats);
    heatSel.addEventListener("change", showAvail);
    qtyInput.addEventListener("input", showAvail);
    fillHeats();

    const reasonsEl = form.querySelector("#weigh-reasons");
    const sfEl = form.querySelector("#weigh-sf");
    function syncSf() {
      let sum = 0;
      reasonsEl.querySelectorAll("[name=reasonQty]").forEach((input) => {
        sum += Number(input.value) || 0;
      });
      sfEl.textContent = String(sum);
    }
    function addReason(prefill) {
      const row = document.createElement("div");
      row.className = "weigh-reason";
      const sel = document.createElement("select");
      sel.name = "reasonType";
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = "Rejection type";
      sel.appendChild(blank);
      (payload.rejectionTypes || []).forEach((type) => {
        const opt = document.createElement("option");
        opt.value = String(type.id);
        opt.textContent = type.label || String(type.id);
        sel.appendChild(opt);
      });
      if (prefill && prefill.rejectionTypeId != null) {
        sel.value = String(prefill.rejectionTypeId);
      }
      const qty = document.createElement("input");
      qty.name = "reasonQty";
      qty.type = "number";
      qty.min = "0";
      qty.step = "1";
      qty.value = prefill && prefill.quantity != null ? String(prefill.quantity) : "0";
      qty.setAttribute("aria-label", "Rejection quantity");
      qty.addEventListener("input", syncSf);
      const del = document.createElement("button");
      del.type = "button";
      del.textContent = "Remove";
      del.addEventListener("click", () => {
        row.remove();
        syncSf();
      });
      row.appendChild(sel);
      row.appendChild(qty);
      row.appendChild(del);
      reasonsEl.appendChild(row);
      syncSf();
    }
    form.querySelector("#weigh-add-reason").addEventListener("click", () => addReason());

    const sfKg = form.querySelector("[name=sfRejectKg]");
    const wasteNos = form.querySelector("[name=wastageNos]");
    const wasteKg = form.querySelector("[name=wastageKg]");
    const scrapQty = form.querySelector("[name=scrapQty]");
    // ERP production entry locks SF/wastage kg at 0.
    if (sfKg) sfKg.value = "0";
    if (wasteNos && card.wastageNos != null) wasteNos.value = String(card.wastageNos);
    if (wasteKg) wasteKg.value = "0";
    if (scrapQty && card.scrapKg != null) scrapQty.value = String(card.scrapKg);
    const draftReasons = payload.reasons || card.reasons || [];
    draftReasons
      .filter((r) => Number(r.quantity) > 0 && (r.rejectionTypeId || r.rejection_type_id))
      .forEach((r) =>
        addReason({
          rejectionTypeId: r.rejectionTypeId || r.rejection_type_id,
          quantity: r.quantity,
        })
      );

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (form.dataset.posting === "1") return;
      const data = new FormData(form);
      const weightVal = Number(data.get("weightKg"));
      const qtyVal = Number(data.get("producedQty"));
      if (!(weightVal > 0)) {
        phoneShake(weightInput);
        setStatus("Weight is required", true);
        return;
      }
      if (!(qtyVal > 0)) {
        phoneShake(qtyInput);
        setStatus("Quantity is required", true);
        return;
      }
      if (!toolSel.value) {
        phoneShake(toolSel);
        setStatus("Tool is required", true);
        return;
      }
      if (!heatSel.value) {
        phoneShake(heatSel);
        setStatus("RM batch is required", true);
        return;
      }
      const avail = selectedAvailability();
      if (avail && avail.pieces != null && avail.pieces !== "") {
        const rem = Number(avail.pieces);
        const limit = maxProducibleQty(rem, prodTolerancePct(payload));
        if (qtyVal - limit > 1e-9) {
          phoneShake(qtyInput);
          setStatus("Qty exceeds RM available for this batch", true);
          showAvail();
          return;
        }
      }
      const reasons = [];
      reasonsEl.querySelectorAll(".weigh-reason").forEach((row) => {
        const rejectionTypeId = Number(row.querySelector("[name=reasonType]").value);
        const quantity = Number(row.querySelector("[name=reasonQty]").value);
        if (rejectionTypeId > 0 && quantity > 0) reasons.push({ rejectionTypeId, quantity });
      });
      if (activeQa === "A" && !Number(data.get("nextStage"))) {
        phoneShake(stageSel);
        setStatus("Pick Next Stage when QA is Accept", true);
        return;
      }
      if ((activeQa === "A" || activeQa === "R") && !String(data.get("qaRemarks") || "").trim()) {
        phoneShake(form.querySelector("[name=qaRemarks]"));
        setStatus("QA remarks are required", true);
        return;
      }
      if (activeQa === "A" || activeQa === "R") {
        const offered = Number(data.get("producedQty")) || 0;
        const recvQa = Number(data.get("qaReceivedQty"));
        if (!(recvQa >= 0) || recvQa > offered) {
          phoneShake(qaRecvInput);
          setStatus("QA received qty must be between 0 and offered qty", true);
          return;
        }
      }
      const submitBtn = form.querySelector('button[type="submit"]');
      form.dataset.posting = "1";
      if (submitBtn) submitBtn.disabled = true;
      setStatus("Posting production entry…");
      try {
        const heatOpt = heatSel.selectedOptions[0];
        const rdId = Number(heatOpt?.dataset?.rdId || heatOpt?.value || card.rdId || 0) || undefined;
        const heatNo = String(heatOpt?.dataset?.heatNo || "").trim();
        const saved = await ApiClient.postBinCard(card.id, {
          binsCount: Number(data.get("binsCount")),
          producedQty: Number(data.get("producedQty")),
          weightKg: Number(data.get("weightKg")),
          sfRejectKg: 0,
          wastageNos: Number(data.get("wastageNos")),
          wastageKg: 0,
          scrapQty: Number(data.get("scrapQty")),
          toolId: Number(data.get("toolId")),
          heatNo,
          rdId,
          ecsId: Number(data.get("ecsId")) || undefined,
          shiftCode: card.shiftCode,
          otFlag: isOtCard(card) ? "Y" : "N",
          otFrom: isOtCard(card) ? card.otFrom || undefined : undefined,
          otTo: isOtCard(card) ? card.otTo || undefined : undefined,
          reasons,
          qaStatus: activeQa || "P",
          qaReceivedQty:
            activeQa === "A" || activeQa === "R"
              ? Number(data.get("qaReceivedQty"))
              : undefined,
          qaQtyKg:
            activeQa === "A" || activeQa === "R"
              ? Number(data.get("qaQtyKg"))
              : undefined,
          nextStage: activeQa === "A" ? Number(data.get("nextStage")) : 0,
          qaRemarks:
            activeQa === "A" || activeQa === "R"
              ? String(data.get("qaRemarks") || "").trim()
              : "",
        });
        const lot = saved.lotNumber || "";
        await openCard((saved.card && saved.card.qrToken) || card.qrToken);
        setStatus(`Posted. Lot ${lot}. Print card when you want the tags.`);
        phoneToast(`Posted ${Number(data.get("producedQty") || 0).toLocaleString("en-IN")} nos`, true);
      } catch (e) {
        form.dataset.posting = "0";
        if (submitBtn) submitBtn.disabled = false;
        setStatus(e.message || "Could not post the production entry", true);
        phoneToast(e.message || "Could not post the production entry", false);
      }
    });
  }

  async function openCard(token) {
    const tok = tokenFrom(token);
    if (!tok) return;
    keepListScroll();
    openToken = tok;
    window.SFNav?.item.set({ card: tok });
    setStatus("Opening tag…");
    try {
      const payload = await ApiClient.getBinByToken(tok);
      setStatus("");
      if (payload.posted) {
        setListTab("posted");
        postedDetail(payload.card, payload.reasons || []);
      } else {
        setListTab("waiting");
        renderForm(payload);
      }
      refreshLists().catch((e) => setStatus(e.message || "Could not load bins", true));
    } catch (e) {
      setStatus(e.message || "Tag not found", true);
      openToken = "";
      window.SFNav?.item.clear();
      emptyDetail();
    }
  }

  /** Camera button: the shared app-scanner → live camera → photo flow. */
  async function startScan() {
    try {
      const text = await window.ShopFloorScan.capture({ hint: "Hold a bin tag inside the frame" });
      if (text) openScannedQr(text);
    } catch (err) {
      setStatus(err.message || "Could not scan.", true);
    }
  }

  document.getElementById("weigh-cam").addEventListener("click", startScan);

  // Typing filters the list; Enter opens a code (here or on its tracking page) or the single match.
  document.getElementById("weigh-scan").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const raw = queryEl.value.trim();
    if (!raw) {
      phoneShake(queryEl);
      return;
    }
    if (looksLikeTag(raw)) {
      queryEl.value = "";
      renderLists(lastPending, lastPosted);
      openScannedQr(raw);
      return;
    }
    const query = raw.toLowerCase();
    const matches = lastPending.concat(lastPosted).filter((card) => cardMatches(card, query));
    if (matches.length === 1) openCard(matches[0].qrToken);
    else if (matches.length > 1) {
      phoneShake(queryEl);
      setStatus("Pick the bin from the list.");
    } else {
      queryEl.value = "";
      renderLists(lastPending, lastPosted);
      saveWeighFilters();
      window.ShopFloorScan.globalSearch(raw);
    }
  });
  queryEl.addEventListener("input", () => {
    setStatus("");
    renderLists(lastPending, lastPosted);
  });
  dateEl.value = todayIso();
  dateFilter = todayIso();
  setPendingRange("month");
  restoreWeighFilters(true);
  dateFilter = dateEl.value || todayIso();
  window.addEventListener("pagehide", saveWeighFilters);
  dateEl.addEventListener("click", () => {
    if (typeof dateEl.showPicker !== "function") return;
    try {
      dateEl.showPicker();
    } catch (_) {
      /* non-gesture or unsupported */
    }
  });
  dateEl.addEventListener("change", async () => {
    dateFilter = dateEl.value;
    saveWeighFilters();
    try {
      await refreshLists();
    } catch (e) {
      setStatus(e.message || "Could not load bins", true);
    }
  });
  [rangeDayBtn, rangeMonthBtn].forEach((btn) => {
    if (!btn) return;
    btn.addEventListener("click", async () => {
      const next = btn.getAttribute("data-range") || "month";
      if (next === pendingRange) return;
      setPendingRange(next);
      saveWeighFilters();
      try {
        await refreshLists();
      } catch (e) {
        setStatus(e.message || "Could not load bins", true);
      }
    });
  });
  document.getElementById("weigh-back-header")?.addEventListener("click", closeCard);

  [listTabWaiting, listTabPosted].forEach((btn) => {
    if (!btn) return;
    btn.addEventListener("click", () => {
      const next = btn.getAttribute("data-list") || "waiting";
      if (next === listTab) return;
      setListTab(next);
      saveWeighFilters();
    });
  });

  async function boot() {
    if (window.ShopFloorScan && typeof window.ShopFloorScan.wireMachineDprTab === "function") {
      void window.ShopFloorScan.wireMachineDprTab();
    }
    restoreWeighFilters();
    dateFilter = dateEl?.value || dateFilter || todayIso();
    if (!listTab) setListTab("waiting");
    emptyDetail();
    // No autofocus on a phone: it opens the keyboard over the list.
    if (!isPhone()) queryEl.focus();
    const wantScan = new URLSearchParams(location.search).get("scan") === "1";
    // Back and Forward walk between the list and the open bin; a deep link gets the list underneath.
    const start = window.SFNav
      ? window.SFNav.item.init({
          keys: ["card"],
          open: (p) => void openCard(p.card),
          close: backToList,
        })
      : { card: new URLSearchParams(location.search).get("card") };
    const initial = start && start.card;
    if (initial) void openCard(initial);
    try {
      dateFilter = dateEl?.value || dateFilter;
      await refreshLists();
    } catch (e) {
      setStatus(e.message || "Could not load bins", true);
    }
    if (!openToken) restoreListScroll();
    if (wantScan && !initial) {
      if (window.SFNav) window.SFNav.replaceUrl("/weighing");
      startScan();
    }
  }

  window.addEventListener("pageshow", (ev) => {
    restoreWeighFilters();
    dateFilter = dateEl?.value || dateFilter || todayIso();
    if (ev.persisted) {
      void refreshLists().catch((e) => setStatus(e.message || "Could not load bins", true));
    }
  });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  return { openCard };
})();
