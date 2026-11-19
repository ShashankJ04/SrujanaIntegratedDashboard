/**
 * Shared overtime time picker (wheel popover) for DPR hub + Machine DPR.
 */
window.DprOtTime = (() => {
  let beforeOpen = null;

  function setBeforeOpen(fn) {
    beforeOpen = typeof fn === "function" ? fn : null;
  }

  function normalizeOtTimeInput(raw) {
    const s = String(raw || "").trim();
    if (!s) return null;
    const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }

  function formatOtTime12(raw24) {
    const t = normalizeOtTimeInput(raw24);
    if (!t) return "";
    let h = Number(t.slice(0, 2));
    const minute = t.slice(3, 5);
    const meridiem = h >= 12 ? "PM" : "AM";
    h = h % 12;
    if (h === 0) h = 12;
    return `${h}:${minute} ${meridiem}`;
  }

  function parseOtTimeParts(raw24) {
    const t = normalizeOtTimeInput(raw24);
    if (!t) return { hour12: 12, minute: 0, meridiem: "AM", empty: true };
    let h = Number(t.slice(0, 2));
    const minute = Number(t.slice(3, 5));
    const meridiem = h >= 12 ? "PM" : "AM";
    let hour12 = h % 12;
    if (hour12 === 0) hour12 = 12;
    return { hour12, minute, meridiem, empty: false };
  }

  function otPartsTo24(hour12, minute, meridiem) {
    let h = Number(hour12);
    const m = Number(minute);
    if (!Number.isFinite(h) || !Number.isFinite(m) || m < 0 || m > 59) return null;
    if (meridiem === "AM") {
      if (h === 12) h = 0;
    } else if (meridiem === "PM") {
      if (h !== 12) h += 12;
    } else {
      return null;
    }
    if (h < 0 || h > 23) return null;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  const OT_TIME_WHEEL_ITEM = 32;
  const OT_TIME_WHEEL_VISIBLE = 5;
  let otTimePop = null;
  let otTimePopAnchor = null;
  let otTimePopCommit = null;
  let otTimePopDocBound = false;

  function closeOtTimePopover(opts) {
    const commit = otTimePopCommit;
    otTimePopCommit = null;
    if (otTimePop) {
      otTimePop.remove();
      otTimePop = null;
    }
    if (otTimePopAnchor) {
      otTimePopAnchor.classList.remove("is-open");
      otTimePopAnchor.setAttribute("aria-expanded", "false");
      otTimePopAnchor = null;
    }
    if (!opts?.skipCommit && typeof commit === "function") commit();
  }

  function paintOtTimeTrigger(btn, value24) {
    if (!btn) return;
    const cur = normalizeOtTimeInput(value24) || "";
    btn.dataset.otValue = cur;
    const valEl = btn.querySelector(".ti-dpr-ot-time-trigger__val");
    if (valEl) valEl.textContent = cur ? formatOtTime12(cur) : "Set time";
  }

  const OT_CLOCK_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';

  function openOtTimePopover(anchor, value24, onPick) {
    closeOtTimePopover();
    if (beforeOpen) beforeOpen();
    const parts = parseOtTimeParts(value24);
    const state = {
      hour12: parts.hour12,
      minute: parts.minute,
      meridiem: parts.meridiem,
    };

    const pop = document.createElement("div");
    pop.className = "ti-dpr-ot-time-pop";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Select time");

    const wheels = document.createElement("div");
    wheels.className = "ti-dpr-ot-time-pop__wheels";

    const band = document.createElement("div");
    band.className = "ti-dpr-ot-time-pop__band";
    band.setAttribute("aria-hidden", "true");

    const paintLive = () => {
      const next = otPartsTo24(state.hour12, state.minute, state.meridiem);
      if (next) paintOtTimeTrigger(anchor, next);
    };

    const applyWheelValue = (col, kind, values, v, { scroll } = {}) => {
      state[kind] = kind === "minute" || kind === "hour12" ? Number(v) : v;
      col.querySelectorAll(".ti-dpr-ot-time-wheel__item").forEach((el) => {
        el.classList.toggle("is-selected", el.dataset.value === String(v));
      });
      if (scroll) {
        const idx = Math.max(0, values.findIndex((x) => String(x) === String(v)));
        const top = idx * OT_TIME_WHEEL_ITEM;
        if (Math.abs(col.scrollTop - top) > 1) col.scrollTop = top;
      }
      paintLive();
    };

    const makeWheel = (kind, values, selected, formatLabel) => {
      const col = document.createElement("div");
      col.className = "ti-dpr-ot-time-wheel";
      col.dataset.kind = kind;
      const padH = OT_TIME_WHEEL_ITEM * Math.floor(OT_TIME_WHEEL_VISIBLE / 2);
      const padTop = document.createElement("div");
      padTop.className = "ti-dpr-ot-time-wheel__pad";
      padTop.style.height = `${padH}px`;
      const padBot = document.createElement("div");
      padBot.className = "ti-dpr-ot-time-wheel__pad";
      padBot.style.height = `${padH}px`;
      col.appendChild(padTop);
      values.forEach((v) => {
        const item = document.createElement("div");
        item.className = "ti-dpr-ot-time-wheel__item";
        item.dataset.value = String(v);
        item.setAttribute("role", "option");
        item.textContent = formatLabel(v);
        if (String(v) === String(selected)) item.classList.add("is-selected");
        item.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
        });
        item.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          applyWheelValue(col, kind, values, v, { scroll: true });
        });
        col.appendChild(item);
      });
      col.appendChild(padBot);

      let scrollTimer = null;
      let snapping = false;
      col.addEventListener(
        "wheel",
        (ev) => {
          ev.stopPropagation();
        },
        { passive: true }
      );
      col.addEventListener("scroll", () => {
        if (snapping) return;
        if (scrollTimer) clearTimeout(scrollTimer);
        const idx = Math.round(col.scrollTop / OT_TIME_WHEEL_ITEM);
        const clamped = Math.max(0, Math.min(values.length - 1, idx));
        const v = values[clamped];
        state[kind] = kind === "minute" || kind === "hour12" ? Number(v) : v;
        col.querySelectorAll(".ti-dpr-ot-time-wheel__item").forEach((el) => {
          el.classList.toggle("is-selected", el.dataset.value === String(v));
        });
        paintLive();
        scrollTimer = setTimeout(() => {
          const top = clamped * OT_TIME_WHEEL_ITEM;
          if (Math.abs(col.scrollTop - top) <= 1) return;
          snapping = true;
          col.scrollTop = top;
          requestAnimationFrame(() => {
            snapping = false;
          });
        }, 120);
      });
      requestAnimationFrame(() => {
        const idx = Math.max(0, values.findIndex((x) => String(x) === String(selected)));
        col.scrollTop = idx * OT_TIME_WHEEL_ITEM;
      });
      return col;
    };

    const hours = Array.from({ length: 12 }, (_, i) => i + 1);
    const minutes = Array.from({ length: 60 }, (_, i) => i);
    wheels.appendChild(makeWheel("hour12", hours, state.hour12, (v) => String(v)));
    wheels.appendChild(
      makeWheel("minute", minutes, state.minute, (v) => String(v).padStart(2, "0"))
    );
    wheels.appendChild(makeWheel("meridiem", ["AM", "PM"], state.meridiem, (v) => v));
    wheels.appendChild(band);
    pop.appendChild(wheels);

    pop.addEventListener(
      "wheel",
      (ev) => {
        ev.stopPropagation();
      },
      { passive: true }
    );
    pop.addEventListener(
      "touchmove",
      (ev) => {
        ev.stopPropagation();
      },
      { passive: true }
    );

    document.body.appendChild(pop);
    otTimePop = pop;
    otTimePopAnchor = anchor;
    otTimePopCommit = () => {
      const next = otPartsTo24(state.hour12, state.minute, state.meridiem);
      if (!next) return;
      paintOtTimeTrigger(anchor, next);
      if (typeof onPick === "function") onPick(next);
    };
    anchor.classList.add("is-open");
    anchor.setAttribute("aria-expanded", "true");

    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const pad = 8;
      const width = Math.max(200, pop.offsetWidth || 200);
      let left = rect.left;
      let top = rect.bottom + 6;
      if (left + width > window.innerWidth - pad) left = window.innerWidth - width - pad;
      if (left < pad) left = pad;
      if (top + pop.offsetHeight > window.innerHeight - pad) {
        top = Math.max(pad, rect.top - pop.offsetHeight - 6);
      }
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    };
    place();
    requestAnimationFrame(place);

    if (!otTimePopDocBound) {
      otTimePopDocBound = true;
      const outsideOtPop = (ev) => {
        if (!otTimePop) return;
        if (otTimePop.contains(ev.target)) return;
        if (ev.target.closest?.(".ti-dpr-ot-time-trigger")) return;
        closeOtTimePopover();
      };
      document.addEventListener("pointerdown", outsideOtPop, true);
      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") closeOtTimePopover();
      });
      window.addEventListener(
        "scroll",
        (ev) => {
          if (!otTimePop) return;
          const t = ev.target;
          if (t && t.nodeType === 1 && otTimePop.contains(t)) return;
          closeOtTimePopover();
        },
        true
      );
      window.addEventListener("resize", () => closeOtTimePopover());
    }
  }

  function buildOtTimeTrigger(value24, ariaLabel, onPick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ti-dpr-ot-time-trigger";
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", ariaLabel || "Pick time");
    btn.innerHTML = OT_CLOCK_SVG + '<span class="ti-dpr-ot-time-trigger__val"></span>';
    paintOtTimeTrigger(btn, value24);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (btn.classList.contains("is-open")) {
        closeOtTimePopover();
        return;
      }
      openOtTimePopover(btn, btn.dataset.otValue || "", (next) => {
        paintOtTimeTrigger(btn, next);
        if (typeof onPick === "function") onPick(next);
      });
    });
    return btn;
  }

  function mountOtTimeHost(host, value24, ariaLabel, onPick) {
    if (!host) return;
    host.innerHTML = "";
    host.dataset.otValue = normalizeOtTimeInput(value24) || "";
    const btn = buildOtTimeTrigger(value24, ariaLabel, (v) => {
      const next = normalizeOtTimeInput(v) || "";
      host.dataset.otValue = next;
      if (typeof onPick === "function") onPick(next || null, btn);
    });
    host.appendChild(btn);
  }

  function readOtTimeHost(host) {
    if (!host) return null;
    const fromBtn = host.querySelector?.(".ti-dpr-ot-time-trigger");
    return normalizeOtTimeInput(fromBtn?.dataset?.otValue || host.dataset.otValue);
  }

  return {
    setBeforeOpen,
    normalizeOtTimeInput,
    formatOtTime12,
    mountOtTimeHost,
    readOtTimeHost,
    paintOtTimeTrigger,
    closeOtTimePopover,
    buildOtTimeTrigger,
    openOtTimePopover,
  };
})();