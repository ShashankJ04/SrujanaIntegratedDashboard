window.WeighingPage = (() => {
  function todayIso() {
    const t = new Date();
    const y = t.getFullYear();
    const m = String(t.getMonth() + 1).padStart(2, "0");
    const day = String(t.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function setStatus(msg, isError) {
    const el = document.getElementById("weigh-status");
    if (!el) return;
    el.textContent = msg || "";
    el.style.color = isError ? "#b91c1c" : "";
  }

  function escapeHtml(s) {
    const d = document.createElement("div");
    d.textContent = s == null ? "" : String(s);
    return d.innerHTML;
  }

  function field(label, name, attrs) {
    const wrap = document.createElement("label");
    wrap.className = "mdpr-field";
    const span = document.createElement("span");
    span.textContent = label;
    const input = document.createElement("input");
    input.name = name;
    input.type = "number";
    input.inputMode = "decimal";
    input.step = "any";
    input.min = "0";
    input.required = true;
    input.value = "0";
    if (attrs) Object.assign(input, attrs);
    wrap.appendChild(span);
    wrap.appendChild(input);
    return wrap;
  }

  function renderList(cards) {
    const list = document.getElementById("weigh-list");
    list.innerHTML = "";
    if (!cards.length) {
      const empty = document.createElement("p");
      empty.className = "mdpr-empty";
      empty.textContent = "No bins are waiting. Start a card from the machine QR.";
      list.appendChild(empty);
      return;
    }
    cards.forEach((card) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mdpr-bin-open";
      btn.innerHTML = `<strong class="mdpr-card-number">${escapeHtml(card.id)}</strong><span class="mdpr-bin-meta">${escapeHtml(card.productionDate)} · ${escapeHtml(card.machineLabel || card.machineId)} · ${escapeHtml(card.operatorLabel || "")} · ${escapeHtml(card.partNo)}</span>`;
      btn.addEventListener("click", () => openCard(card.id));
      list.appendChild(btn);
    });
  }

  let filterByDate = true;

  async function loadList() {
    const dateInp = document.getElementById("weigh-date");
    const dateVal = filterByDate && dateInp && dateInp.value ? dateInp.value : "";
    setStatus("Loading…");
    try {
      const res = await ApiClient.getPendingBinCards(dateVal);
      renderList((res && res.cards) || []);
      setStatus(filterByDate ? "" : "Showing every pending card.");
    } catch (e) {
      setStatus(e.message || "Could not load bin cards", true);
    }
  }

  function addReasonRow(host, types) {
    const row = document.createElement("div");
    row.className = "mdpr-reason-row";
    const sel = document.createElement("select");
    sel.name = "rejectionTypeId";
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "Reason";
    sel.appendChild(blank);
    types.forEach((t) => {
      const opt = document.createElement("option");
      opt.value = String(t.id);
      opt.textContent = t.label || String(t.id);
      sel.appendChild(opt);
    });
    const qty = document.createElement("input");
    qty.type = "number";
    qty.min = "0";
    qty.step = "any";
    qty.inputMode = "decimal";
    qty.name = "reasonQty";
    qty.placeholder = "Nos";
    qty.setAttribute("aria-label", "Rejection reason qty");
    row.appendChild(sel);
    row.appendChild(qty);
    host.appendChild(row);
  }

  async function openCard(cardId) {
    setStatus("Opening card…");
    const host = document.getElementById("weigh-form");
    host.innerHTML = "";
    let data;
    try {
      data = await ApiClient.getBinCardForm(cardId);
    } catch (e) {
      setStatus(e.message || "Could not open this card", true);
      return;
    }
    setStatus("");
    const card = data.card || {};
    const tools = data.tools || [];
    const heats = data.heats || [];
    const panel = document.createElement("section");
    panel.className = "mdpr-card";
    const number = document.createElement("p");
    number.className = "mdpr-card-number";
    number.textContent = String(card.id);
    const meta = document.createElement("p");
    meta.className = "mdpr-bin-meta";
    meta.textContent = `${card.machineLabel || ""} · ${card.operatorLabel || ""} · ${card.partNo} ${card.partName || ""}`.trim();
    panel.appendChild(number);
    panel.appendChild(meta);
    if (data.scheduleError) {
      const err = document.createElement("p");
      err.className = "mdpr-bin-note";
      err.style.color = "#b91c1c";
      err.textContent = data.scheduleError;
      panel.appendChild(err);
    }

    const form = document.createElement("form");
    form.className = "mdpr-weigh-form";
    form.appendChild(field("Bins", "binsCount", { min: "1", step: "1", value: "1", inputMode: "numeric" }));
    form.appendChild(field("Qty (nos)", "producedQty", { value: "", min: "0" }));
    form.appendChild(field("Weight (kg)", "weightKg", { value: "" }));
    form.appendChild(field("Shopfloor rejection (nos)", "sfRejectNos", { value: "0" }));
    form.appendChild(field("Shopfloor rejection (kg)", "sfRejectKg", { value: "0" }));
    form.appendChild(field("Setup wastage (nos)", "wastageNos", { value: "0" }));
    form.appendChild(field("Setup wastage (kg)", "wastageKg", { value: "0" }));
    form.appendChild(field("Scrap qty", "scrapQty", { value: "0" }));

    const toolField = document.createElement("label");
    toolField.className = "mdpr-field";
    toolField.innerHTML = "<span>Tool</span>";
    const toolSel = document.createElement("select");
    toolSel.name = "toolId";
    toolSel.required = true;
    tools.forEach((t) => {
      const opt = document.createElement("option");
      opt.value = String(t.id);
      opt.textContent = t.toolNo || String(t.id);
      opt.dataset.rmId = t.rmId == null ? "" : String(t.rmId);
      toolSel.appendChild(opt);
    });
    if (!tools.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No PPC tool for this part";
      toolSel.appendChild(opt);
    }
    toolField.appendChild(toolSel);
    form.appendChild(toolField);

    const heatField = document.createElement("label");
    heatField.className = "mdpr-field";
    heatField.innerHTML = "<span>RM batch</span>";
    const heatSel = document.createElement("select");
    heatSel.name = "heatNo";
    heatSel.required = true;
    heatField.appendChild(heatSel);
    form.appendChild(heatField);

    function fillHeats() {
      const rmId = toolSel.selectedOptions[0] ? toolSel.selectedOptions[0].dataset.rmId : "";
      const usable = heats.filter((h) => !rmId || String(h.rmId) === rmId);
      heatSel.innerHTML = "";
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = usable.length ? "Select RM batch" : "No RM batch issued";
      heatSel.appendChild(blank);
      usable.forEach((h) => {
        const opt = document.createElement("option");
        opt.value = h.heatNo;
        opt.textContent = h.rmCode ? `${h.heatNo} · ${h.rmCode}` : h.heatNo;
        heatSel.appendChild(opt);
      });
    }
    toolSel.addEventListener("change", fillHeats);
    fillHeats();

    const reasonsHost = document.createElement("div");
    const addReason = document.createElement("button");
    addReason.type = "button";
    addReason.className = "mdpr-linkish";
    addReason.textContent = "Add rejection reason";
    addReason.addEventListener("click", () => addReasonRow(reasonsHost, data.rejectionTypes || []));
    form.appendChild(addReason);
    form.appendChild(reasonsHost);

    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "mdpr-save";
    submit.textContent = "Post production entry";
    form.appendChild(submit);

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const body = Object.fromEntries(new FormData(form).entries());
      const reasons = [];
      reasonsHost.querySelectorAll(".mdpr-reason-row").forEach((row) => {
        const rejectionTypeId = row.querySelector("[name=rejectionTypeId]").value;
        const quantity = row.querySelector("[name=reasonQty]").value;
        if (rejectionTypeId && quantity) reasons.push({ rejectionTypeId: Number(rejectionTypeId), quantity: Number(quantity) });
      });
      submit.disabled = true;
      setStatus("Posting…");
      try {
        const saved = await ApiClient.postBinCard(card.id, {
          binsCount: Number(body.binsCount),
          producedQty: Number(body.producedQty),
          weightKg: Number(body.weightKg),
          sfRejectNos: Number(body.sfRejectNos),
          sfRejectKg: Number(body.sfRejectKg),
          wastageNos: Number(body.wastageNos),
          wastageKg: Number(body.wastageKg),
          scrapQty: Number(body.scrapQty),
          heatNo: body.heatNo,
          toolId: Number(body.toolId),
          reasons,
        });
        form.remove();
        const lot = document.createElement("p");
        lot.className = "mdpr-lot";
        lot.textContent = saved.lotNumber || "Posted";
        const hint = document.createElement("p");
        hint.className = "mdpr-bin-note";
        hint.textContent = "Write this lot number on the tag.";
        panel.appendChild(lot);
        panel.appendChild(hint);
        await loadList();
        setStatus(`Production entry posted. Lot ${saved.lotNumber || ""}.`);
      } catch (e) {
        submit.disabled = false;
        setStatus(e.message || "Could not post the production entry", true);
      }
    });

    panel.appendChild(form);
    host.appendChild(panel);
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    panel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }

  document.addEventListener("DOMContentLoaded", () => {
    const dateInp = document.getElementById("weigh-date");
    if (dateInp) {
      dateInp.value = todayIso();
      dateInp.addEventListener("change", () => {
        filterByDate = true;
        loadList();
      });
    }
    const allBtn = document.getElementById("weigh-all");
    if (allBtn) {
      allBtn.addEventListener("click", () => {
        filterByDate = false;
        loadList();
      });
    }
    loadList();
  });

  return { loadList };
})();
