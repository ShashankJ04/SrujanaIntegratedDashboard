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

  function openScannedQr(raw) {
    const parsed = window.ShopFloorScan?.parse(raw);
    if (!parsed) {
      setStatus("That QR is not a bin card. Try again.", true);
      return;
    }
    if (parsed.kind === "lot") {
      const hit = lastPosted.find((c) => String(c.lotNo || "").trim() === parsed.lotNo);
      if (hit) {
        window.SFUI?.hideHandoff();
        setListTab("posted");
        void openCard(hit.qrToken);
        return;
      }
    }
    if (parsed.kind !== "bin") {
      setStatus("");
      if (window.SFUI) window.SFUI.handoff(parsed, { where: "Weighing" });
      return;
    }
    window.SFUI?.hideHandoff();
    void openCard(parsed.token);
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
    btn.innerHTML = `
      <span class="weigh-pick-body">
        <span class="weigh-pick-top">
          <strong class="weigh-pick-title">
            <span class="material-symbols-outlined weigh-pick-part-ico" aria-hidden="true">deployed_code</span>
            <span class="weigh-pick-partno">${esc(partNo)}</span>
          </strong>
          ${
            prodDate
              ? `<span class="weigh-pick-date" title="Production date">${esc(prodDate)}</span>`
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
            posted
              ? `<span class="weigh-pick-qty"><span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>${esc(fmt(qty))} nos</span>`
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

  function saveWeighFilters() {
    try {
      sessionStorage.setItem(
        WEIGH_FILTER_KEY,
        JSON.stringify({
          dateFilter: dateEl?.value || dateFilter || todayIso(),
          pendingRange,
          listTab,
        })
      );
    } catch (_) {
      /* private mode */
    }
  }

  function restoreWeighFilters() {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(WEIGH_FILTER_KEY) || "null");
    } catch (_) {
      saved = null;
    }
    if (!saved || typeof saved !== "object") return false;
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
    if (window.OpsHubAndroid && typeof window.OpsHubAndroid.printUrl === "function") {
      window.OpsHubAndroid.printUrl(new URL(tagUrl(card), window.location.href).href);
      return;
    }
    let frame = document.getElementById("weigh-print-frame");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "weigh-print-frame";
      frame.setAttribute("aria-hidden", "true");
      frame.style.cssText = "position:fixed;left:-10000px;top:0;width:480px;height:1200px;border:0;";
      document.body.appendChild(frame);
    }
    frame.onload = () => {
      const win = frame.contentWindow;
      const doc = frame.contentDocument;
      if (!win || !doc) return;
      const pending = [...doc.images].filter((img) => !img.complete);
      const go = () => {
        win.focus();
        win.print();
      };
      if (!pending.length) {
        go();
        return;
      }
      let left = pending.length;
      pending.forEach((img) => {
        const done = () => {
          left -= 1;
          if (left === 0) go();
        };
        img.addEventListener("load", done, { once: true });
        img.addEventListener("error", done, { once: true });
      });
    };
    const url = tagUrl(card);
    frame.src = `${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`;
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

  function setCardOpen(open) {
    detailEl.classList.toggle("is-open", !!open);
    const layout = document.querySelector(".weigh-layout");
    if (layout) layout.classList.toggle("is-card", !!open);
  }

  function backToList() {
    openToken = "";
    emptyDetail();
    renderLists(lastPending, lastPosted);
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
    btn.addEventListener("click", backToList);
    return btn;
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
                return `<li class="weigh-trail-receipt-qr">
                  <span><span class="weigh-trail-receipt-label">QR ${esc(r.qdId)}</span> ${bits}</span>
                  <span class="weigh-trail-receipt-acts">
                    <a class="in-line-qr__btn" href="${esc(viewPath)}" title="View" aria-label="View">
                      <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
                    </a>
                    <a class="in-line-qr__btn" href="${esc(printPath)}?print=1" title="Print" aria-label="Print">
                      <span class="material-symbols-outlined" aria-hidden="true">print</span>
                    </a>
                  </span>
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

  function postedDetail(card, reasons, trail) {
    detailEl.innerHTML = "";
    detailEl.classList.add("weigh-detail--posted");
    setCardOpen(true);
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
    const actions = document.createElement("div");
    actions.className = "weigh-icon-row";
    const viewTag = iconButton(
      "weigh-icon weigh-icon-print",
      "View tag",
      "M12 5C7 5 2.7 8.1 1 12c1.7 3.9 6 7 11 7s9.3-3.1 11-7c-1.7-3.9-6-7-11-7zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8z",
      "eye"
    );
    viewTag.addEventListener("click", () => {
      saveWeighFilters();
      window.location.assign(tagUrl(card));
    });
    const print = iconButton(
      "weigh-icon weigh-icon-print",
      "Print card",
      "M7 3h10v4h2a2 2 0 0 1 2 2v6h-4v6H7v-6H3V9a2 2 0 0 1 2-2h2V3zm2 2v2h6V5H9zm6 14v-4H9v4h6zM5 11v2h2v-2H5z",
      "printer"
    );
    print.addEventListener("click", () => printTag(card));
    actions.append(viewTag, print);
    main.append(top, actions);
    head.appendChild(main);
    const body = document.createElement("section");
    body.className = "weigh-section";
    const keyStats = [
      ["Weighed qty (nos)", card.producedQty],
      ["Weight (kg)", card.weightKg],
      ["Bins", card.binsCount],
      ["Date · Shift", `${formatProdDate(card.productionDate) || "—"} · ${shiftLabel(card.shiftCode)}`],
    ];
    const moreStats = [
      ["Category", card.category || (Number(card.ecsId) === 6 ? "NPD" : "Regular")],
      ["Overtime", otBit],
      ["Tool", card.toolNo],
      ["RM batch", card.heatNo],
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
    const moreBody = `<div class="weigh-stats">${moreStats.map(([label, value]) => fact(label, value)).join("")}</div>
      ${chips ? `<div class="weigh-chips">${chips}</div>` : ""}`;
    const sf = window.SFUI;
    const perms = window.SF_PERMS || {};
    const links = sf && card.lotNo
      ? sf.crossLinks(
          [
            perms.track ? { href: sf.paths.lot(card.lotNo), label: "View lot", icon: "account_tree", primary: true } : null,
            window.SF_MACHINE_DPR_PATH ? { href: window.SF_MACHINE_DPR_PATH, label: "Machine DPR", icon: "precision_manufacturing", up: true } : null,
          ],
          "Lot tracking",
        )
      : "";
    body.innerHTML = `
      <div class="weigh-stats">${keyStats.map(([label, value]) => fact(label, value)).join("")}</div>
      ${links}
      ${sf ? sf.more("More details", moreBody, { icon: "info" }) : moreBody}
    `;
    detailEl.appendChild(head);
    detailEl.appendChild(body);
    if (card.lotNo) {
      const t = trail || { events: [], stages: [] };
      const dcCount = (Array.isArray(t.events) ? t.events : []).filter((ev) => ev.kind === "outward_dc").length;
      const trailWrap = document.createElement("div");
      trailWrap.innerHTML = sf
        ? sf.more("Lot trail · DCs & returns", trailHtml(t), { icon: "timeline", count: dcCount, cls: "weigh-trail-more" })
        : trailHtml(t);
      const trailSection = trailWrap.firstElementChild;
      if (trailSection) detailEl.appendChild(trailSection);
    }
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
        <span class="weigh-meta-est"><span class="material-symbols-outlined" aria-hidden="true">inventory_2</span>estimate ${esc(fmt(card.machineQty))} nos</span>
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
    (payload.tools || []).forEach((tool) => {
      const opt = document.createElement("option");
      opt.value = String(tool.id);
      opt.textContent = tool.toolNo || String(tool.id);
      toolSel.appendChild(opt);
    });
    // Prefer a tool whose RM matches the batch chosen at Add to bin.
    if (card.heatNo || card.rdId) {
      const heat = (payload.heats || []).find(
        (h) =>
          (card.rdId && Number(h.rdId) === Number(card.rdId)) ||
          h.heatNo === card.heatNo
      );
      if (heat && heat.rmId != null) {
        const match = (payload.tools || []).find(
          (t) => t.rmId != null && Number(t.rmId) === Number(heat.rmId)
        );
        if (match) toolSel.value = String(match.id);
      }
    }

    function fillHeats() {
      const preferredRd = card.rdId != null ? String(card.rdId) : "";
      const current = heatSel.value || preferredRd || "";
      heatSel.innerHTML = "";
      heatsForTool(payload, toolSel.value).forEach((heat) => {
        const opt = document.createElement("option");
        opt.value = heat.heatNo;
        opt.dataset.rdId = heat.rdId != null ? String(heat.rdId) : "";
        const nos =
          heat.pieces != null && heat.pieces !== ""
            ? String(Math.round(Number(heat.pieces)))
            : "";
        const kg = heat.kg != null && heat.kg !== "" ? String(Number(heat.kg)) : "";
        opt.textContent = [heat.heatNo, nos, kg].filter(Boolean).join("----");
        heatSel.appendChild(opt);
      });
      if (preferredRd) {
        const byRd = [...heatSel.options].find((o) => o.dataset.rdId === preferredRd);
        if (byRd) heatSel.value = byRd.value;
        else if (card.heatNo) heatSel.value = card.heatNo;
      } else if (current) {
        heatSel.value = current;
      }
      showAvail();
    }

    function selectedAvailability() {
      const sel = heatSel.selectedOptions[0];
      const rdId = sel?.dataset?.rdId || "";
      const fromAvail = (payload.availability || []).find(
        (row) =>
          String(row.toolId) === toolSel.value &&
          ((rdId && String(row.rdId) === rdId) || row.heatNo === heatSel.value)
      );
      if (fromAvail) return fromAvail;
      return (payload.heats || []).find(
        (row) =>
          (rdId && String(row.rdId) === rdId) || row.heatNo === heatSel.value
      );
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
      const submitBtn = form.querySelector('button[type="submit"]');
      form.dataset.posting = "1";
      if (submitBtn) submitBtn.disabled = true;
      setStatus("Posting production entry…");
      try {
        const heatOpt = heatSel.selectedOptions[0];
        const rdId = Number(heatOpt?.dataset?.rdId || card.rdId || 0) || undefined;
        const saved = await ApiClient.postBinCard(card.id, {
          binsCount: Number(data.get("binsCount")),
          producedQty: Number(data.get("producedQty")),
          weightKg: Number(data.get("weightKg")),
          sfRejectKg: 0,
          wastageNos: Number(data.get("wastageNos")),
          wastageKg: 0,
          scrapQty: Number(data.get("scrapQty")),
          toolId: Number(data.get("toolId")),
          heatNo: data.get("heatNo"),
          rdId,
          ecsId: Number(data.get("ecsId")) || undefined,
          shiftCode: card.shiftCode,
          otFlag: isOtCard(card) ? "Y" : "N",
          otFrom: isOtCard(card) ? card.otFrom || undefined : undefined,
          otTo: isOtCard(card) ? card.otTo || undefined : undefined,
          reasons,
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
    openToken = tok;
    setStatus("Opening tag…");
    try {
      const payload = await ApiClient.getBinByToken(tok);
      setStatus("");
      if (payload.posted) {
        setListTab("posted");
        postedDetail(payload.card, payload.reasons || [], payload.trail || null);
      } else {
        setListTab("waiting");
        renderForm(payload);
      }
      refreshLists().catch((e) => setStatus(e.message || "Could not load bins", true));
    } catch (e) {
      setStatus(e.message || "Tag not found", true);
      emptyDetail();
    }
  }

  const camPanel = document.getElementById("weigh-cam-panel");
  const readerEl = document.getElementById("weigh-reader");
  let scanner = null;
  let scanSession = 0;
  let liveStream = null;

  function qrScanner() {
    if (!scanner) {
      scanner = new window.Html5Qrcode("weigh-reader", {
        formatsToSupport: [window.Html5QrcodeSupportedFormats.QR_CODE],
        useBarCodeDetectorIfSupported: true,
        verbose: false,
      });
    }
    return scanner;
  }

  function stopLiveStream() {
    if (!liveStream) return;
    liveStream.getTracks().forEach((track) => track.stop());
    liveStream = null;
    const video = readerEl.querySelector("video");
    if (video) {
      video.srcObject = null;
      video.remove();
    }
  }

  async function stopScan() {
    scanSession += 1;
    camPanel.hidden = true;
    stopLiveStream();
    if (!scanner) return;
    try {
      if (scanner.isScanning) await scanner.stop();
    } catch (err) {
      console.warn(err);
    }
    try {
      scanner.clear();
    } catch (err) {
      console.warn(err);
    }
  }

  function cameraDenied(err) {
    const text = String((err && (err.name || err.message)) || err || "");
    return /NotAllowed|Permission/i.test(text);
  }

  function liveCameraAllowed() {
    return !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  async function openCamera(attempts) {
    let lastError = null;
    for (const video of attempts) {
      try {
        return await navigator.mediaDevices.getUserMedia({ video, audio: false });
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("No camera");
  }

  async function startNativeScan(session) {
    const reader = nativeReader();
    if (!reader) return false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    readerEl.replaceChildren(video);
    const stream = await openCamera([
      { facingMode: { ideal: "environment" }, width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 } },
      { facingMode: "environment" },
      { facingMode: "user" },
    ]);
    if (session !== scanSession) {
      stream.getTracks().forEach((track) => track.stop());
      return true;
    }
    liveStream = stream;
    video.srcObject = stream;
    await video.play();
    setStatus("");
    const loop = async () => {
      if (session !== scanSession) return;
      try {
        if (video.readyState >= 2 && video.videoWidth) {
          const codes = await reader.detect(video);
          const raw = codes[0] && codes[0].rawValue;
          if (raw && session === scanSession) {
            openScannedQr(raw);
            void stopScan();
            return;
          }
        }
      } catch (err) {
        if (session !== scanSession) return;
        console.warn(err);
        stopLiveStream();
        startLibraryScan(session);
        return;
      }
      if (session === scanSession) setTimeout(loop, 100);
    };
    loop();
    return true;
  }

  async function startScan() {
    if (window.ShopFloorScan?.hasNativeScanner?.()) {
      try {
        const text = await window.ShopFloorScan.scanNative();
        if (text) openScannedQr(text);
      } catch (err) {
        setStatus(err.message || "Could not scan.", true);
      }
      return;
    }
    if (!liveCameraAllowed()) {
      document.getElementById("weigh-photo").click();
      return;
    }
    await stopScan();
    const session = scanSession;
    setStatus("Allow camera access to scan the tag.");
    camPanel.hidden = false;
    if (nativeReader()) {
      try {
        if (await startNativeScan(session)) return;
      } catch (err) {
        if (session !== scanSession) return;
        stopLiveStream();
        if (cameraDenied(err)) {
          camPanel.hidden = true;
          setStatus("Camera access was blocked. Allow it in the browser prompt, or paste the tag code.", true);
          return;
        }
      }
    }
    await startLibraryScan(session);
  }

  async function startLibraryScan(session) {
    if (session !== scanSession) return;
    if (!window.Html5Qrcode) {
      camPanel.hidden = true;
      setStatus("The QR reader did not load. Refresh the page and try Scan again.", true);
      return;
    }
    // disableFlip skips the mirrored second pass. A capped stream keeps
    // each frame small; an uncapped phone camera is often 1080p or 4K.
    const scanConfig = (facingMode, capSize) => ({
      fps: 12,
      disableFlip: true,
      qrbox: (width, height) => {
        const edge = Math.max(160, Math.floor(Math.min(width, height) * 0.7));
        return { width: edge, height: edge };
      },
      videoConstraints: capSize
        ? { facingMode, width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 } }
        : { facingMode },
    });
    const onHit = (text) => {
      if (!text || session !== scanSession) return;
      openScannedQr(text);
      void stopScan();
    };
    const cameras = [scanConfig("environment", true), scanConfig("environment", false), scanConfig("user", false)];
    let lastError = null;
    for (const config of cameras) {
      if (session !== scanSession) return;
      try {
        await qrScanner().start(config.videoConstraints, config, onHit, () => {});
        if (session !== scanSession) {
          await stopScan();
          return;
        }
        setStatus("");
        return;
      } catch (err) {
        lastError = err;
        try {
          if (scanner && scanner.isScanning) await scanner.stop();
        } catch (stopErr) {
          console.warn(stopErr);
        }
      }
    }
    if (session !== scanSession) return;
    camPanel.hidden = true;
    setStatus(
      cameraDenied(lastError)
        ? "Camera access was blocked. Allow it in the browser prompt, or paste the tag code."
        : "No camera was found. Paste the tag code and tap Open.",
      true
    );
  }

  let barcodeReader = null;

  function nativeReader() {
    if (!("BarcodeDetector" in window)) return null;
    if (barcodeReader) return barcodeReader;
    try {
      barcodeReader = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch (err) {
      return null;
    }
    return barcodeReader;
  }

  async function scanPhoto(file) {
    if (!file) return;
    setStatus("Reading the photo…");
    await stopScan();
    try {
      const text = await ApiClient.readBinQr(file);
      if (!text) {
        setStatus("No QR in that photo. Move closer so the code is in the picture, then try again.", true);
        return;
      }
      setStatus("");
      openScannedQr(text);
    } catch (err) {
      setStatus(err.message || "Could not read that photo.", true);
    }
  }

  document.getElementById("weigh-photo").addEventListener("change", async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    try {
      await scanPhoto(file);
    } finally {
      ev.target.value = "";
    }
  });
  document.getElementById("weigh-cam").addEventListener("click", startScan);
  document.getElementById("weigh-cam-close").addEventListener("click", stopScan);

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
    else {
      phoneShake(queryEl);
      setStatus(matches.length ? "Pick the bin from the list." : "Nothing matches that search.", !matches.length);
    }
  });
  queryEl.addEventListener("input", () => {
    setStatus("");
    renderLists(lastPending, lastPosted);
  });
  dateEl.value = todayIso();
  dateFilter = todayIso();
  setPendingRange("month");
  restoreWeighFilters();
  dateFilter = dateEl.value || todayIso();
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
    queryEl.focus();
    const params = new URLSearchParams(location.search);
    const initial = params.get("card");
    const wantScan = params.get("scan") === "1";
    if (initial) void openCard(initial);
    try {
      dateFilter = dateEl?.value || dateFilter;
      await refreshLists();
    } catch (e) {
      setStatus(e.message || "Could not load bins", true);
    }
    if (wantScan && !initial) {
      try {
        history.replaceState({}, "", "/weighing");
      } catch (_) {
        /* ignore */
      }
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
