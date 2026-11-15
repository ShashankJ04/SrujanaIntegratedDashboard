window.WeighingPage = (() => {
  const statusEl = document.getElementById("weigh-status");
  const pendingEl = document.getElementById("weigh-pending");
  const postedEl = document.getElementById("weigh-posted");
  const detailEl = document.getElementById("weigh-detail");
  const dateEl = document.getElementById("weigh-date");
  const queryEl = document.getElementById("weigh-query");
  let openToken = "";
  let dateFilter = "";
  let lastPending = [];
  let lastPosted = [];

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
    const s = String(raw || "").trim();
    const match = s.match(/\/bin\/([^/?#]+)/);
    if (match) return decodeURIComponent(match[1]);
    return s;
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
    const text = String(raw || "").trim();
    if (!text) return false;
    if (/\/bin\//i.test(text)) return true;
    return !/\s/.test(text) && text.length >= 16;
  }

  function cardButton(card, posted) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "weigh-pick" + (card.qrToken === openToken ? " is-on" : "");
    const qty = posted ? card.producedQty : card.machineQty;
    const title = card.partName || card.partNo || "Part";
    const meta = [card.partNo, card.operatorLabel, `${fmt(qty)} nos`]
      .filter((part) => part)
      .join(" · ");
    btn.innerHTML = `<strong>${esc(title)}</strong><small>${esc(meta)}</small>`;
    btn.addEventListener("click", () => openCard(card.qrToken));
    return btn;
  }

  function tagUrl(card, print) {
    const params = new URLSearchParams();
    if (card.binsCount) params.set("bins", String(card.binsCount));
    if (print) params.set("print", "1");
    const qs = params.toString();
    return `/bin/${encodeURIComponent(card.qrToken)}/tag${qs ? `?${qs}` : ""}`;
  }

  function printTag(card) {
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
      group.className = "weigh-group";
      const h = document.createElement("h3");
      h.textContent = machine;
      group.appendChild(h);
      groupCards.forEach((card) => group.appendChild(cardButton(card, posted)));
      parent.appendChild(group);
    });
  }

  function renderLists(pending, posted) {
    const query = findQuery();
    const waiting = pending.filter((card) => cardMatches(card, query));
    const done = posted.filter((card) => cardMatches(card, query));
    pendingEl.innerHTML = "";
    postedEl.innerHTML = "";
    if (!waiting.length) {
      pendingEl.innerHTML = isPhone()
        ? `<div class="weigh-empty m-empty"><svg class="m-ico m-ico--40" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-inbox"></use></svg><p>${query ? "No waiting bins match that search." : `Nothing waiting${dateFilter ? " on this date" : ""}.`}</p></div>`
        : `<p class="weigh-empty">${query ? "No waiting bins match that search." : `Nothing waiting${dateFilter ? " on this date" : ""}.`}</p>`;
    } else {
      renderGroup(pendingEl, waiting, false);
      if (window.PhoneUI) PhoneUI.stagger(pendingEl, ".weigh-pick");
    }
    if (!done.length) {
      postedEl.innerHTML = isPhone()
        ? `<div class="weigh-empty m-empty"><svg class="m-ico m-ico--40" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-check-circle"></use></svg><p>${query ? "No posted bins match that search." : `Nothing posted${dateFilter ? " on this date" : ""}.`}</p></div>`
        : `<p class="weigh-empty">${query ? "No posted bins match that search." : `Nothing posted${dateFilter ? " on this date" : ""}.`}</p>`;
    } else {
      renderGroup(postedEl, done, true);
      if (window.PhoneUI) PhoneUI.stagger(postedEl, ".weigh-pick");
    }
  }

  async function refreshLists() {
    const [pendingRes, postedRes] = await Promise.all([
      ApiClient.getPendingBinCards(dateFilter || undefined),
      ApiClient.getPostedBinCards(dateFilter || undefined),
    ]);
    lastPending = (pendingRes && pendingRes.cards) || [];
    lastPosted = (postedRes && postedRes.cards) || [];
    renderLists(lastPending, lastPosted);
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

  function postedDetail(card, reasons) {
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
    copy.innerHTML = `<h2>${esc(card.partName || card.partNo || "")}</h2><p class="weigh-meta"><span>${esc(card.partNo || "")}</span><span>${esc(card.machineLabel || "")}</span><span>${esc(card.operatorLabel || "")}</span></p><p class="weigh-lot">${esc(card.lotNo || "Posted")}</p>`;
    top.append(back, copy);
    const actions = document.createElement("div");
    actions.className = "weigh-icon-row";
    const viewTag = iconButton(
      "weigh-icon weigh-icon-print",
      "View tag",
      "M12 5C7 5 2.7 8.1 1 12c1.7 3.9 6 7 11 7s9.3-3.1 11-7c-1.7-3.9-6-7-11-7zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8z",
      "eye"
    );
    viewTag.addEventListener("click", () => window.open(tagUrl(card), "_blank", "noopener"));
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
    const stats = [
      ["Date", card.productionDate],
      ["Qty (nos)", card.producedQty],
      ["Weight (kg)", card.weightKg],
      ["Bins", card.binsCount],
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
    body.innerHTML = `
      <div class="weigh-stats">${stats.map(([label, value]) => fact(label, value)).join("")}</div>
      ${chips ? `<div class="weigh-chips">${chips}</div>` : ""}
    `;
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
    const head = document.createElement("div");
    head.className = "weigh-head";
    head.appendChild(backButton());
    head.insertAdjacentHTML(
      "beforeend",
      `<h2>${esc(card.partName || card.partNo)}</h2><p>${esc(card.partNo)} · ${esc(card.machineLabel || "")} · ${esc(card.operatorLabel || "")} · estimate ${esc(fmt(card.machineQty))} nos</p>`
    );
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
        <section class="weigh-section">
          <h3>Output</h3>
          <div class="weigh-grid weigh-grid-3">
            <label class="weigh-field">Weight of 100 nos (kg)<input name="sampleKg" type="number" min="0" step="0.0001" inputmode="decimal" /></label>
            <label class="weigh-field">Weight (kg)<input name="weightKg" type="number" min="0" step="0.001" required inputmode="decimal" /></label>
            <label class="weigh-field">Qty (nos)<input name="producedQty" type="number" min="1" step="1" required inputmode="numeric" /></label>
          </div>
        </section>
        <section class="weigh-section">
          <h3>Material</h3>
          <div class="weigh-grid">
            <label class="weigh-field">Tool<select name="toolId" required></select></label>
            <label class="weigh-field">RM batch<select name="heatNo" required></select></label>
          </div>
          <p class="weigh-avail" id="weigh-avail"></p>
        </section>
        <section class="weigh-section">
          <div class="weigh-section-line">
            <h3>Losses</h3>
            <span class="weigh-computed">SF rejection (nos): <strong id="weigh-sf">0</strong></span>
            <button type="button" class="weigh-add-reason" id="weigh-add-reason">Add rejection reason</button>
          </div>
          <div id="weigh-reasons"></div>
          <div class="weigh-grid weigh-grid-4">
            <label class="weigh-field">SF rejection (kg)<input name="sfRejectKg" type="number" min="0" step="0.001" value="0" inputmode="decimal" /></label>
            <label class="weigh-field">Setup wastage (nos)<input name="wastageNos" type="number" min="0" step="1" value="0" inputmode="numeric" /></label>
            <label class="weigh-field">Setup wastage (kg)<input name="wastageKg" type="number" min="0" step="0.001" value="0" inputmode="decimal" /></label>
            <label class="weigh-field">Scrap (kg)<input name="scrapQty" type="number" min="0" step="0.001" value="0" inputmode="decimal" /></label>
          </div>
        </section>
      </div>
      <div class="weigh-post">
        <label class="weigh-field weigh-bins">Bins<input name="binsCount" type="number" min="1" step="1" value="1" required inputmode="numeric" /></label>
        <button type="submit"><svg class="m-ico" aria-hidden="true"><use href="#i-check"></use></svg>Post production entry</button>
      </div>
    `;
    detailEl.appendChild(form);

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

    function fillHeats() {
      const current = heatSel.value;
      heatSel.innerHTML = "";
      heatsForTool(payload, toolSel.value).forEach((heat) => {
        const opt = document.createElement("option");
        opt.value = heat.heatNo;
        opt.textContent = `${heat.heatNo} · ${heat.rmCode || ""}`.trim();
        heatSel.appendChild(opt);
      });
      if (current) heatSel.value = current;
      showAvail();
    }

    function showAvail() {
      const hit = (payload.availability || []).find(
        (row) => String(row.toolId) === toolSel.value && row.heatNo === heatSel.value
      );
      const el = form.querySelector("#weigh-avail");
      el.textContent = hit ? `${fmt(hit.pieces)} nos still available on this batch` : "";
    }

    toolSel.addEventListener("change", fillHeats);
    heatSel.addEventListener("change", showAvail);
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
    if (sfKg && card.sfRejectKg != null) sfKg.value = String(card.sfRejectKg);
    if (wasteNos && card.wastageNos != null) wasteNos.value = String(card.wastageNos);
    if (wasteKg && card.wastageKg != null) wasteKg.value = String(card.wastageKg);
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
      const reasons = [];
      reasonsEl.querySelectorAll(".weigh-reason").forEach((row) => {
        const rejectionTypeId = Number(row.querySelector("[name=reasonType]").value);
        const quantity = Number(row.querySelector("[name=reasonQty]").value);
        if (rejectionTypeId > 0 && quantity > 0) reasons.push({ rejectionTypeId, quantity });
      });
      setStatus("Posting production entry…");
      try {
        const saved = await ApiClient.postBinCard(card.id, {
          binsCount: Number(data.get("binsCount")),
          producedQty: Number(data.get("producedQty")),
          weightKg: Number(data.get("weightKg")),
          sfRejectKg: Number(data.get("sfRejectKg")),
          wastageNos: Number(data.get("wastageNos")),
          wastageKg: Number(data.get("wastageKg")),
          scrapQty: Number(data.get("scrapQty")),
          toolId: Number(data.get("toolId")),
          heatNo: data.get("heatNo"),
          reasons,
        });
        const lot = saved.lotNumber || "";
        await openCard((saved.card && saved.card.qrToken) || card.qrToken);
        setStatus(`Posted. Lot ${lot}. Print card when you want the tags.`);
        phoneToast(`Posted ${Number(data.get("producedQty") || 0).toLocaleString("en-IN")} nos`, true);
      } catch (e) {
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
      if (payload.posted) postedDetail(payload.card, payload.reasons || []);
      else renderForm(payload);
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
            void openCard(raw);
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
      void openCard(text);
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
      openCard(text);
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
      openCard(raw);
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
  dateEl.addEventListener("change", async () => {
    dateFilter = dateEl.value;
    try {
      await refreshLists();
    } catch (e) {
      setStatus(e.message || "Could not load bins", true);
    }
  });

  async function boot() {
    emptyDetail();
    queryEl.focus();
    const initial = new URLSearchParams(location.search).get("card");
    if (initial) void openCard(initial);
    try {
      await refreshLists();
    } catch (e) {
      setStatus(e.message || "Could not load bins", true);
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  return { openCard };
})();
