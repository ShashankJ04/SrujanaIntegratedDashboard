window.MachineDprPage = (() => {
  const token = window.MACHINE_QR_TOKEN || "";

  function todayIso() {
    const t = new Date();
    const y = t.getFullYear();
    const m = String(t.getMonth() + 1).padStart(2, "0");
    const day = String(t.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function isToday(dateStr) {
    const d = String(dateStr || "").trim();
    return d === todayIso();
  }

  function setStatus(msg, isError) {
    const el = document.getElementById("machine-dpr-status");
    if (!el) return;
    el.textContent = msg || "";
    el.style.color = isError ? "#b91c1c" : "";
  }

  function getSelectedDate() {
    const inp = document.getElementById("mdpr-date");
    const v = inp && inp.value ? String(inp.value).trim() : "";
    return v || todayIso();
  }

  function formatNum(v) {
    if (v === null || v === undefined) return "—";
    const n = Number(v);
    if (Number.isNaN(n)) return "—";
    return n.toLocaleString("en-IN", { maximumFractionDigits: 4, minimumFractionDigits: 0 });
  }

  function formatAny(v) {
    if (v === null || v === undefined) return "—";
    const s = String(v).trim();
    return s === "" ? "—" : s;
  }

  function formatPct(planned, produced) {
    const p = Number(planned);
    if (!Number.isFinite(p) || p <= 0) return { text: "—", low: false, achieved: false };
    if (produced === null || produced === undefined || produced === "")
      return { text: "—", low: false, achieved: false };
    const q = Number(produced);
    if (!Number.isFinite(q)) return { text: "—", low: false, achieved: false };
    const pct = (100 * q) / p;
    const text = `${pct.toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 0 })}%`;
    const low = pct < 70;
    return { text, low, achieved: !low };
  }

  function renderShiftCard(res) {
    const el = document.createElement("article");
    el.className = "mdpr-card mdpr-card--shift";
    el.innerHTML = `
      <div class="mdpr-card-tag">Machine details</div>
      <div class="mdpr-shift-row">
        <div class="mdpr-shift-ico" aria-hidden="true">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M12 2L4 6v6c0 5 3.5 9.5 8 11 4.5-1.5 8-6 8-11V6l-8-4z" stroke="#2563eb" stroke-width="1.6" fill="#eff6ff"/>
            <circle cx="12" cy="10" r="2.5" fill="#2563eb"/>
          </svg>
        </div>
        <div class="mdpr-shift-text">
          <p class="mdpr-machine-name">Machine: <strong>${escapeHtml(res.machineLabel || res.machineId || "—")}</strong></p>
          <p class="mdpr-operator-name">Operator: <strong>${escapeHtml(res.operatorLabel || "—")}</strong></p>
        </div>
      </div>
    `;
    return el;
  }

  function escapeHtml(s) {
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }

  let binCards = [];
  let highlightedCardId = null;

  function renderBinSection(parent, res) {
    const canStart = !!window.DPR_EDIT_ALLOWED && isToday(res.date);
    const section = document.createElement("section");
    section.className = "mdpr-card mdpr-bin-section";

    const tag = document.createElement("div");
    tag.className = "mdpr-card-tag";
    tag.textContent = "Bin cards";
    section.appendChild(tag);

    if (canStart) {
      const start = document.createElement("button");
      start.type = "button";
      start.className = "mdpr-save";
      start.textContent = "New bin card";
      start.addEventListener("click", () => openBinForm(section, res.date));
      section.appendChild(start);
    } else if (!window.DPR_EDIT_ALLOWED) {
      const note = document.createElement("p");
      note.className = "mdpr-bin-note";
      note.textContent = "Log in to start a bin card. Produced qty is posted from the weighing station.";
      section.appendChild(note);
    }

    const pending = binCards.filter((c) => c.status === "pending");
    const posted = binCards.filter((c) => c.status === "posted");
    if (!binCards.length) {
      const empty = document.createElement("p");
      empty.className = "mdpr-bin-note";
      empty.textContent = canStart
        ? "No bin cards for this date yet."
        : "No bin cards for this date.";
      section.appendChild(empty);
    }
    pending.forEach((card) => section.appendChild(binCardArticle(card, true)));
    posted.forEach((card) => section.appendChild(binCardArticle(card, false)));
    parent.appendChild(section);
  }

  function binCardArticle(card, pending) {
    const el = document.createElement("article");
    el.className = "mdpr-bin-card" + (card.id === highlightedCardId ? " mdpr-bin-card--new" : "");
    const num = document.createElement("p");
    num.className = "mdpr-card-number";
    num.textContent = String(card.id);
    const meta = document.createElement("p");
    meta.className = "mdpr-bin-meta";
    const who = card.operatorLabel || "Operator";
    const part = card.partNo || "Part";
    meta.textContent = pending
      ? `${who} · ${part} · waiting at the scale`
      : `${who} · ${part} · ${card.lotNo || "posted"}`;
    el.appendChild(num);
    el.appendChild(meta);
    if (card.id === highlightedCardId) {
      const hint = document.createElement("p");
      hint.className = "mdpr-bin-note";
      hint.textContent = "Write this number on the bin.";
      el.appendChild(hint);
    }
    return el;
  }

  async function openBinForm(section, productionDate) {
    const existing = section.querySelector(".mdpr-bin-form");
    if (existing) {
      existing.remove();
      return;
    }
    setStatus("Loading operators and parts…");
    let options;
    try {
      options = await ApiClient.getDprOptions();
    } catch (e) {
      setStatus(e.message || "Could not load operators and parts", true);
      return;
    }
    setStatus("");
    const form = document.createElement("form");
    form.className = "mdpr-bin-form";
    form.innerHTML = `
      <label class="mdpr-field">
        <span>Operator</span>
        <select name="operatorId" required></select>
      </label>
      <label class="mdpr-field">
        <span>Part</span>
        <input name="partQuery" type="search" placeholder="Type part no or name" autocomplete="off" />
      </label>
      <div class="mdpr-part-picks" hidden></div>
      <input type="hidden" name="partNo" />
      <p class="mdpr-part-chosen" hidden></p>
      <button type="submit" class="mdpr-save">Start card</button>
    `;
    const opSel = form.querySelector("select[name=operatorId]");
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "Select operator";
    opSel.appendChild(blank);
    (options.operators || []).forEach((op) => {
      const opt = document.createElement("option");
      opt.value = String(op.id);
      opt.textContent = op.label || String(op.id);
      opSel.appendChild(opt);
    });
    const parts = options.parts || [];
    const query = form.querySelector("input[name=partQuery]");
    const picks = form.querySelector(".mdpr-part-picks");
    const partNo = form.querySelector("input[name=partNo]");
    const chosen = form.querySelector(".mdpr-part-chosen");
    query.addEventListener("input", () => {
      partNo.value = "";
      chosen.hidden = true;
      const q = query.value.trim().toLowerCase();
      picks.innerHTML = "";
      if (q.length < 1) {
        picks.hidden = true;
        return;
      }
      const matches = parts
        .filter((p) => {
          const no = String(p.part_no || "").toLowerCase();
          const name = String(p.part_name || "").toLowerCase();
          return no.includes(q) || name.includes(q);
        })
        .slice(0, 12);
      picks.hidden = matches.length === 0;
      matches.forEach((p) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "mdpr-part-pick";
        btn.textContent = `${p.part_no} · ${p.part_name || ""}`.trim();
        btn.addEventListener("click", () => {
          partNo.value = p.part_no;
          query.value = p.part_no;
          chosen.hidden = false;
          chosen.textContent = p.part_name || p.part_no;
          picks.hidden = true;
        });
        picks.appendChild(btn);
      });
    });
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!partNo.value) {
        setStatus("Select a part from the list", true);
        return;
      }
      setStatus("Saving bin card…");
      try {
        const saved = await ApiClient.postMachineBinCard(token, {
          productionDate,
          operatorId: Number(opSel.value),
          partNo: partNo.value,
        });
        highlightedCardId = saved.card && saved.card.id;
        await load();
        setStatus(`Card ${highlightedCardId} started. Write it on the bin.`);
      } catch (e) {
        setStatus(e.message || "Could not start the bin card", true);
      }
    });
    const startBtn = section.querySelector(".mdpr-save");
    if (startBtn && startBtn.nextSibling) section.insertBefore(form, startBtn.nextSibling);
    else section.appendChild(form);
  }

  function render(res) {
    const cards = document.getElementById("machine-dpr-cards");
    if (!cards) return;

    cards.innerHTML = "";
    cards.appendChild(renderShiftCard(res));
    renderBinSection(cards, res);

    const rows = res.rows || [];
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "mdpr-empty";
      empty.textContent =
        "No production scheduled for this machine on the selected date.";
      cards.appendChild(empty);
      return;
    }

    rows.forEach((row) => {
      const card = document.createElement("article");
      card.className = "mdpr-card mdpr-card--line";

      const titleText = row.partName || "Part";
      const partNoText = row.partNo || "—";

      const top = document.createElement("div");
      top.className = "mdpr-line-top";
      const titleBlock = document.createElement("div");
      titleBlock.className = "mdpr-line-title-wrap";
      const overline = document.createElement("div");
      overline.className = "mdpr-line-overline";
      overline.textContent = "Component";
      const h = document.createElement("h2");
      h.className = "mdpr-line-title";
      h.textContent = titleText;
      const sub = document.createElement("div");
      sub.className = "mdpr-line-subrow";
      const partChip = document.createElement("span");
      partChip.className = "mdpr-line-chip";
      partChip.textContent = partNoText;
      sub.appendChild(partChip);
      titleBlock.appendChild(overline);
      titleBlock.appendChild(h);
      titleBlock.appendChild(sub);

      const badgeRow = document.createElement("div");
      badgeRow.className = "mdpr-badge-row";
      const lbl = document.createElement("span");
      lbl.className = "mdpr-badge-label";
      lbl.textContent = "Produced %";
      const badge = document.createElement("span");
      badge.className = "mdpr-pct-badge";
      badgeRow.appendChild(lbl);
      badgeRow.appendChild(badge);

      top.appendChild(titleBlock);
      top.appendChild(badgeRow);

      function syncBadge() {
        const v = row.producedQty;
        const pct = formatPct(row.plannedQty, v);
        badge.textContent =
          pct.text === "—"
            ? "—"
            : pct.low
              ? `${pct.text} Below target`
              : `${pct.text} Achieved`;
        badge.className =
          pct.text === "—"
            ? "mdpr-pct-badge mdpr-pct-badge--muted"
            : pct.low
              ? "mdpr-pct-badge mdpr-pct-badge--bad"
              : "mdpr-pct-badge mdpr-pct-badge--ok";
      }

      const primaryMetrics = document.createElement("div");
      primaryMetrics.className = "mdpr-primary-metrics";

      const plannedBox = document.createElement("div");
      plannedBox.className = "mdpr-stat-card mdpr-stat-card--planned";
      plannedBox.innerHTML = `
        <span class="mdpr-stat-label">Planned</span>
        <span class="mdpr-stat-value">${formatNum(row.plannedQty)}</span>
      `;

      const producedBox = document.createElement("div");
      producedBox.className = "mdpr-stat-card mdpr-stat-card--produced";
      const cap = document.createElement("span");
      cap.className = "mdpr-stat-label";
      cap.textContent = "Produced";
      producedBox.appendChild(cap);
      const num = document.createElement("span");
      num.className = "mdpr-stat-value";
      num.textContent = formatNum(row.producedQty);
      producedBox.appendChild(num);
      const note = document.createElement("span");
      note.className = "mdpr-stat-note";
      note.textContent = "From posted bin cards";
      producedBox.appendChild(note);

      primaryMetrics.appendChild(plannedBox);
      primaryMetrics.appendChild(producedBox);

      const auxMetrics = document.createElement("div");
      auxMetrics.className = "mdpr-detail-grid";
      auxMetrics.innerHTML = `
        <div class="mdpr-detail-card">
          <span class="mdpr-detail-label">RM Code</span>
          <span class="mdpr-detail-value mdpr-detail-value--text">${escapeHtml(formatAny(row.rmCode))}</span>
        </div>
        <div class="mdpr-detail-card">
          <span class="mdpr-detail-label">RM Issued</span>
          <span class="mdpr-detail-value">${escapeHtml(formatNum(row.rmIssued))}</span>
        </div>
        <div class="mdpr-detail-card">
          <span class="mdpr-detail-label">Tool No</span>
          <span class="mdpr-detail-value mdpr-detail-value--text">${escapeHtml(formatAny(row.toolNo))}</span>
        </div>
      `;

      const remWrap = document.createElement("div");
      remWrap.className = "mdpr-remarks-box";
      const remHead = document.createElement("div");
      remHead.className = "mdpr-remarks-head";
      remHead.textContent = "Remarks";
      remWrap.appendChild(remHead);
      const remField = document.createElement("div");
      remField.className = "mdpr-remarks-read";
      remField.textContent = row.remarks ? String(row.remarks) : "—";
      remWrap.appendChild(remField);

      card.appendChild(top);
      card.appendChild(primaryMetrics);
      card.appendChild(auxMetrics);
      card.appendChild(remWrap);

      syncBadge();
      cards.appendChild(card);
    });
  }

  function applyViewOnlyStatus(res) {
    if (!window.DPR_EDIT_ALLOWED) {
      setStatus("");
      return;
    }
    if (!isToday(res.date)) {
      setStatus("View only — select today’s date to start a bin card.");
    } else {
      setStatus("");
    }
  }

  async function load() {
    setStatus("Loading…");
    const dateVal = getSelectedDate();
    try {
      const res = await ApiClient.getMachineDprToday(token, dateVal);
      try {
        const bins = await ApiClient.getMachineBinCards(token, dateVal);
        binCards = (bins && bins.cards) || [];
      } catch (binErr) {
        console.error(binErr);
        binCards = [];
      }
      render(res);
      applyViewOnlyStatus(res);
    } catch (e) {
      console.error(e);
      setStatus(e.message || "Failed to load.", true);
    }
  }

  function startMachinePolling() {
    /** @see backend/config.py DPR_POLL_INTERVAL_MS_DEFAULT; machine_dpr.html sets window.DPR_POLL_INTERVAL_MS */
    const FALLBACK_MS = 500000;
    const POLL_MS = Number(
      window.DPR_POLL_INTERVAL_MS != null ? window.DPR_POLL_INTERVAL_MS : FALLBACK_MS
    );
    let pollTimer = null;
    let lastToken = null;
    const loop = async () => {
      const dateVal = getSelectedDate();
      if (!isToday(dateVal)) return;
      try {
        const ver = await ApiClient.getDprVersion(dateVal);
        const token = ver && ver.version ? String(ver.version) : "";
        if (!token) return;
        if (lastToken === null) {
          lastToken = token;
          return;
        }
        if (token !== lastToken) {
          lastToken = token;
          await load();
        }
      } catch (e) {
        console.warn("Machine DPR version poll failed:", e);
      }
    };
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = window.setInterval(loop, POLL_MS);
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (!token) return;
    const dateInp = document.getElementById("mdpr-date");
    if (dateInp) {
      dateInp.removeAttribute("max");
      dateInp.value = todayIso();
      dateInp.addEventListener("change", () => {
        load();
      });
    }
    load();
    startMachinePolling();
  });

  return { load };
})();
