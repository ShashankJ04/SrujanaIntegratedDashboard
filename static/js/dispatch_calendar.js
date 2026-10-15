/**
 * Dispatch Calendar — Monthly Order + FG/WIP coloring via SuperGrid
 * (sort, search, pin, resize, column reorder — same as other hub Excel-style grids).
 */
(function () {
  'use strict';

  const TOTAL_QTY = 'Total Scheduled Qty';
  const TOTAL_DISPATCHED_QTY = 'Total Dispatched Qty';
  const REMAINING_PRODUCTION = 'Remaining Production';
  const DISPATCHED_PCT = 'Dispatched %';
  const SG_LAYOUT_KEY = 'dispatch_calendar_v5';
  const DEFAULT_ENDPOINT = '/api/dispatch-calendar';

  let _dcSg = null;
  let _dcTipEl = null;
  let _dcTipHideTimer = null;
  let _dcDayTipEl = null;
  let _dcDayTipHideTimer = null;
  let _lastPayload = null;
  let _dcWeekFilter = 'full';
  let _calScope = 'week';
  let _dcLegendFilter = '';
  let _dcVisibleRows = [];
  let _dcLoadFn = null;
  function phoneTips() {
    return window.matchMedia('(max-width: 768px)').matches;
  }

  function attachTipClose(tip) {
    if (!phoneTips() || !tip) return;
    let btn = tip.querySelector('.m-tip-close');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'm-tip-close';
      btn.setAttribute('aria-label', 'Close details');
      btn.textContent = 'Close';
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        tip.hidden = true;
      });
    }
    tip.appendChild(btn);
  }

  function normalizePartKey(partNo) {
    return String(partNo || '')
      .trim()
      .toLowerCase();
  }

  /** Same keys as backend `_mo_part_no_raw` — row dict keys vary by driver/API casing. */
  function partNoFromRow(row) {
    if (!row || typeof row !== 'object') return '';
    const prefer = [
      'Part No',
      'part no',
      'CO_PARTNO',
      'CO_partNo',
      'partno',
      'PARTNO',
    ];
    for (let i = 0; i < prefer.length; i++) {
      const k = prefer[i];
      if (Object.prototype.hasOwnProperty.call(row, k)) {
        const v = row[k];
        if (v != null && v !== '') return normalizePartKey(v);
      }
    }
    const keys = Object.keys(row);
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j];
      if (key === '_dcRowMeta') continue;
      if (/^part\s*no$/i.test(String(key).trim())) {
        return normalizePartKey(row[key]);
      }
    }
    return '';
  }

  function partDayDispatchCell(payload, pk, dayStr) {
    const mapRoot = payload && payload.partDayDispatch;
    if (!mapRoot || pk == null || pk === '') return null;
    let byPart = mapRoot[pk];
    if (!byPart) {
      const keys = Object.keys(mapRoot);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === String(pk).toLowerCase()) {
          byPart = mapRoot[keys[i]];
          break;
        }
      }
    }
    if (!byPart) return null;
    return byPart[dayStr] || null;
  }

  /** Grand Total row day cells: color by aggregate dispatched vs Grand Total scheduled for that day */
  function grandTotalDayDispatchClass(dayNum, payload) {
    const dd = payload.dayDispatch;
    if (!dd) return '';
    const sch = toNum(dd.scheduled && dd.scheduled[String(dayNum)]);
    const dis = toNum(dd.dispatched && dd.dispatched[String(dayNum)]);
    const eps = 1e-9;
    if (sch <= eps) return '';
    if (dis + eps >= sch) return 'ti-dc-cell--ok';
    if (dis > eps) return 'ti-dc-cell--partial';
    return 'ti-dc-cell--short';
  }

  function buildDayDispatchTipHtml(pk, dayStr, payload) {
    const cell = partDayDispatchCell(payload, pk, dayStr);
    const scheduled = cell ? toNum(cell.scheduledQty) : 0;
    const dispatched = cell ? toNum(cell.dispatched) : 0;
    const eps = 1e-9;

    let pctLabel = '–';
    if (scheduled > eps) {
      pctLabel = `${((dispatched / scheduled) * 100).toFixed(1)}%`;
    }
    let status = 'No schedule';
    if (scheduled > eps) {
      if (dispatched + eps >= scheduled) status = 'Fully dispatched';
      else if (dispatched > eps) status = 'Partially dispatched';
      else status = 'Not dispatched';
    }
    return (
      '<div class="ti-dc-stock-tip-inner">' +
      '<div class="ti-dc-stock-tip-head">Dispatch vs schedule</div>' +
      '<div class="ti-dc-stock-tip-rows">' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Scheduled</span>' +
      '<strong class="ti-dc-stock-tip-val">' +
      fmtNum(scheduled) +
      '</strong></div>' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Dispatched</span>' +
      '<strong class="ti-dc-stock-tip-val">' +
      fmtNum(dispatched) +
      '</strong></div>' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">% of schedule</span>' +
      '<strong class="ti-dc-stock-tip-val">' +
      pctLabel +
      '</strong></div>' +
      '<div class="ti-dc-day-tip-status">' +
      escapeHtml(status) +
      '</div></div></div>'
    );
  }

  /** Same tooltip layout as part rows, sourced from aggregate dayDispatch (Grand Total row cells). */
  function buildGrandTotalDayDispatchTipHtml(dayStr, payload) {
    const dd = payload.dayDispatch;
    const scheduled = dd ? toNum(dd.scheduled && dd.scheduled[dayStr]) : 0;
    const dispatched = dd ? toNum(dd.dispatched && dd.dispatched[dayStr]) : 0;
    const pctStored = dd && dd.pct ? dd.pct[dayStr] : null;
    const eps = 1e-9;
    let pctLabel = '–';
    if (scheduled > eps) {
      if (pctStored !== null && pctStored !== undefined) {
        pctLabel = `${Number(pctStored).toFixed(1)}%`;
      } else {
        pctLabel = `${((dispatched / scheduled) * 100).toFixed(1)}%`;
      }
    }
    let status = 'No schedule';
    if (scheduled > eps) {
      if (dispatched + eps >= scheduled) status = 'Fully dispatched';
      else if (dispatched > eps) status = 'Partially dispatched';
      else status = 'Not dispatched';
    }
    return (
      '<div class="ti-dc-stock-tip-inner">' +
      '<div class="ti-dc-stock-tip-head">Dispatch vs schedule</div>' +
      '<div class="ti-dc-stock-tip-rows">' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Scheduled</span>' +
      '<strong class="ti-dc-stock-tip-val">' +
      fmtNum(scheduled) +
      '</strong></div>' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Dispatched</span>' +
      '<strong class="ti-dc-stock-tip-val">' +
      fmtNum(dispatched) +
      '</strong></div>' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">% of schedule</span>' +
      '<strong class="ti-dc-stock-tip-val">' +
      pctLabel +
      '</strong></div>' +
      '<div class="ti-dc-day-tip-status">' +
      escapeHtml(status) +
      '</div></div></div>'
    );
  }

  function parseDayCol(name) {
    const m = /^day\s+(\d+)$/i.exec(String(name || '').trim());
    return m ? parseInt(m[1], 10) : null;
  }

  function toNum(v) {
    if (v === null || v === undefined || v === '') return 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function fmtNum(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number' && !Number.isFinite(v)) return '';
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) return String(v);
    try {
      return n.toLocaleString('en-IN', { maximumFractionDigits: 4 });
    } catch {
      return String(v);
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** Monday-based week containing `d` (local timezone). */
  function startOfWeekMonday(d) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const day = x.getDay();
    const diff = (day + 6) % 7;
    x.setDate(x.getDate() - diff);
    return x;
  }

  function weekRangeContaining(d) {
    const mon = startOfWeekMonday(d);
    const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6);
    return { start: mon, end: sun };
  }

  function nextWeekRangeFromToday() {
    const thisRange = weekRangeContaining(new Date());
    const nextMonday = new Date(thisRange.start);
    nextMonday.setDate(nextMonday.getDate() + 7);
    return weekRangeContaining(nextMonday);
  }

  function noonTs(y, month1, day) {
    return new Date(y, month1 - 1, day, 12, 0, 0, 0).getTime();
  }

  function weeksOfMonth(year, month, dim) {
    const weeks = [];
    let d = 1;
    let i = 0;
    while (d <= dim) {
      const dt = new Date(year, month - 1, d);
      const dow = (dt.getDay() + 6) % 7;
      const end = Math.min(dim, d + (6 - dow));
      const days = [];
      for (let n = d; n <= end; n++) days.push(n);
      weeks.push({
        id: `w${i}`,
        start: d,
        end,
        days,
        label: `${d}–${end}`,
      });
      d = end + 1;
      i += 1;
    }
    return weeks;
  }

  function weekIdForDay(year, month, dim, day) {
    const hit = weeksOfMonth(year, month, dim).find((w) => day >= w.start && day <= w.end);
    return hit ? hit.id : 'w0';
  }

  /** Calendar day numbers within displayed month that fall in the selected week (Mon–Sun). */
  function getDayNumbersInMonthForWeekFilter(weekFilter, year, month, daysInMonth) {
    if (String(weekFilter).startsWith('d')) {
      const n = parseInt(String(weekFilter).slice(1), 10);
      return n >= 1 && n <= daysInMonth ? new Set([n]) : new Set();
    }
    if (String(weekFilter).startsWith('w')) {
      const weeks = weeksOfMonth(year, month, daysInMonth);
      const hit = weeks.find((w) => w.id === weekFilter);
      return new Set(hit ? hit.days : []);
    }
    let range;
    if (weekFilter === 'this_week') {
      range = weekRangeContaining(new Date());
    } else if (weekFilter === 'next_week') {
      range = nextWeekRangeFromToday();
    } else {
      return new Set();
    }

    const startTs = noonTs(
      range.start.getFullYear(),
      range.start.getMonth() + 1,
      range.start.getDate()
    );
    const endTs = noonTs(
      range.end.getFullYear(),
      range.end.getMonth() + 1,
      range.end.getDate()
    );
    const set = new Set();
    for (let d = 1; d <= daysInMonth; d++) {
      const t = noonTs(year, month, d);
      if (t >= startTs && t <= endTs) set.add(d);
    }
    return set;
  }

  function filterColumnNames(names, payload, weekFilter) {
    const dim = payload.daysInMonth || 31;
    const y = payload.year;
    const mo = payload.month;
    const daySet =
      weekFilter === 'full' ? null : getDayNumbersInMonthForWeekFilter(weekFilter, y, mo, dim);

    return names.filter((name) => {
      const d = parseDayCol(name);
      if (d === null) return true;
      if (weekFilter === 'full') return true;
      if (d > dim) return false;
      return daySet && daySet.has(d);
    });
  }

  function rowMatchesLegendFilter(row, meta, payload, legendFilter) {
    if (!legendFilter) return true;
    if (!meta) return false;
    if (meta.isGrandTotal) return true;
    const dayStatus = meta.dayStatus || {};
    const targetStatus =
      legendFilter === 'ok'
        ? 'full'
        : legendFilter === 'partial'
          ? 'partial'
          : legendFilter === 'short'
            ? 'short'
            : legendFilter === 'dispatched'
              ? 'dispatched'
              : '';
    if (!targetStatus) return true;
    const keys = Object.keys(dayStatus);
    for (let i = 0; i < keys.length; i++) {
      const st = dayStatus[keys[i]] && dayStatus[keys[i]].status;
      if (st === targetStatus) return true;
    }
    return false;
  }

  function dayStatusMatchesLegendFilter(status, legendFilter) {
    if (!legendFilter) return true;
    if (!status) return false;
    if (legendFilter === 'ok') return status === 'ok' || status === 'full';
    if (legendFilter === 'partial') return status === 'partial';
    if (legendFilter === 'short') return status === 'short';
    if (legendFilter === 'dispatched') return status === 'dispatched';
    return true;
  }

  function grandTotalDayStatus(dayNum, payload) {
    const dd = payload.dayDispatch;
    if (!dd) return '';
    const sch = toNum(dd.scheduled && dd.scheduled[String(dayNum)]);
    const dis = toNum(dd.dispatched && dd.dispatched[String(dayNum)]);
    const eps = 1e-9;
    if (sch <= eps) return '';
    if (dis + eps >= sch) return 'ok';
    if (dis > eps) return 'partial';
    return 'short';
  }

  function partRowDayStatus(row, dayNum, payload, daysInMonth, raw) {
    const meta = row && row._dcRowMeta;
    if (!meta || dayNum > daysInMonth) return '';
    const pk = partNoFromRow(row);
    const eps = 1e-9;
    if (pk) {
      const dcell = partDayDispatchCell(payload, pk, String(dayNum));
      const sched = dcell ? toNum(dcell.scheduledQty) : 0;
      const disp = dcell ? toNum(dcell.dispatched) : 0;
      if (sched > eps && disp + eps >= sched) return 'dispatched';
    }
    const q = toNum(raw);
    if (q !== 0 && meta.dayStatus && meta.dayStatus[String(dayNum)]) {
      return meta.dayStatus[String(dayNum)].status || '';
    }
    return '';
  }

  function syncLegendFilterUi() {
    const items = document.querySelectorAll('#section-dispatch-calendar [data-dc-legend-filter]');
    for (let i = 0; i < items.length; i++) {
      const el = items[i];
      const key = el.getAttribute('data-dc-legend-filter') || '';
      const active = key === _dcLegendFilter;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function bindLegendFilter(root) {
    const items = document.querySelectorAll('#section-dispatch-calendar [data-dc-legend-filter]');
    if (!items.length) return;
    for (let i = 0; i < items.length; i++) {
      const el = items[i];
      if (el.dataset.dcLegendBound === '1') continue;
      el.dataset.dcLegendBound = '1';
      el.addEventListener('click', () => {
        const key = el.getAttribute('data-dc-legend-filter') || '';
        _dcLegendFilter = _dcLegendFilter === key ? '' : key;
        syncLegendFilterUi();
        if (_lastPayload && root) renderCalendar(root, _lastPayload);
      });
    }
    syncLegendFilterUi();
  }

  function destroyGrid() {
    if (_dcSg && typeof _dcSg.destroy === 'function') {
      try {
        _dcSg.destroy();
      } catch (e) {
        /* ignore */
      }
    }
    _dcSg = null;
  }

  function decorateGrandTotalRow(root) {
    if (!root) return;
    const table = root.querySelector('.sg-table.ti-dc-sg-table');
    if (!table) return;
    const headTh = table.querySelector('thead th');
    if (headTh) {
      root.style.setProperty('--ti-dc-head-h', `${Math.round(headTh.getBoundingClientRect().height)}px`);
    }
    table.querySelectorAll('tbody tr.ti-dc-grand-total-row, tbody tr.sg-sticky-top-row').forEach((tr) => {
      tr.classList.remove('ti-dc-grand-total-row');
      tr.classList.remove('sg-sticky-top-row');
    });
    const bodyRows = Array.from(table.querySelectorAll('tbody tr[data-sg-sticky-top="1"]'));
    for (let i = 0; i < bodyRows.length; i++) {
      const tr = bodyRows[i];
      tr.classList.add('ti-dc-grand-total-row');
      tr.classList.add('sg-sticky-top-row');
      const topPx = getComputedStyle(root).getPropertyValue('--ti-dc-head-h').trim() || '42px';
      tr.querySelectorAll('td').forEach((td) => {
        td.style.top = topPx;
      });
      break;
    }
  }

  function buildDayNonZeroCounts(rows) {
    const out = {};
    const dataRows = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      if (!row || (row._dcRowMeta && row._dcRowMeta.isGrandTotal)) continue;
      const keys = Object.keys(row);
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        const dayNum = parseDayCol(key);
        if (dayNum === null) continue;
        if (toNum(row[key]) > 0) {
          out[String(dayNum)] = (out[String(dayNum)] || 0) + 1;
        }
      }
    }
    return out;
  }

  let gridObserver = null;

  function ensureGridEnhancements(root) {
    if (!root || root.dataset.dcGridEnhanceBound === '1') return;
    root.dataset.dcGridEnhanceBound = '1';
    if (gridObserver) gridObserver.disconnect();
    gridObserver = new MutationObserver(() => {
      decorateGrandTotalRow(root);
    });
    gridObserver.observe(root, { childList: true, subtree: true });
  }

  function setLoading(root, loading) {
    const list = document.getElementById('calPhoneList');
    if (phoneTips() && list) {
      if (loading) {
        if (root) root.hidden = true;
        list.hidden = false;
        list.innerHTML = PhoneUI.skeletonHtml(3);
        return;
      }
      return;
    }
    if (!root) return;
    if (loading) {
      destroyGrid();
      root.innerHTML = '';
      const el = document.createElement('div');
      el.className = 'ti-dc-loading';
      el.innerHTML = '<div class="ti-spinner"></div><span>Loading…</span>';
      root.appendChild(el);
      return;
    }
    root.querySelector('.ti-dc-loading')?.remove();
  }

  function buildColumns(payload, weekFilter) {
    const daysInMonth = payload.daysInMonth || 31;
    const names = filterColumnNames(payload.columns || [], payload, weekFilter);
    const rowsWithMeta = (payload.rows || []).map((r, i) => ({
      ...r,
      _dcRowMeta: (payload.rowMeta || [])[i] || null,
    }));
    const dayNonZeroCounts = buildDayNonZeroCounts(rowsWithMeta);
    return names.map((name) => {
      const dayNum = parseDayCol(name);
      const col = {
        key: name,
        label: name,
        sortable: true,
      };

      if (dayNum !== null) {
        /* Full month: wide enough for two-line headers ("DAY N"); week views slightly narrower */
        col.width = weekFilter === 'full' ? 132 : 96;
        col.className = (raw, row) => {
          const meta = row._dcRowMeta;
          const parts = [];
          if (dayNum > daysInMonth) parts.push('ti-dc-cell--out');
          if (meta && meta.isGrandTotal) {
            const gtStatus = grandTotalDayStatus(dayNum, payload);
            if (gtStatus) {
              if (gtStatus === 'ok') parts.push('ti-dc-cell--ok');
              else if (gtStatus === 'partial') parts.push('ti-dc-cell--partial');
              else if (gtStatus === 'short') parts.push('ti-dc-cell--short');
            }
            return parts.filter(Boolean).join(' ');
          }
          const st = partRowDayStatus(row, dayNum, payload, daysInMonth, raw);
          if (st === 'full') parts.push('ti-dc-cell--ok');
          else if (st === 'partial') parts.push('ti-dc-cell--partial');
          else if (st === 'dispatched') parts.push('ti-dc-cell--dispatched');
          else if (st === 'short') parts.push('ti-dc-cell--short');
          if (st && _dcLegendFilter && !dayStatusMatchesLegendFilter(st, _dcLegendFilter)) {
            parts.push('ti-dc-cell--legend-hidden');
          }
          return parts.join(' ');
        };
        col.format = (raw, row) => {
          const text = raw != null && raw !== '' ? fmtNum(raw) : '';
          const meta = row._dcRowMeta;
          if (meta && meta.isGrandTotal) {
            const dayCount = dayNonZeroCounts[String(dayNum)] || 0;
            const gtLabel = `${text} (${fmtNum(dayCount)})`;
            return (
              '<span class="ti-dc-day-cell ti-dc-day-cell--grand-total" data-dc-grand-total="1" data-dc-day="' +
              String(dayNum) +
              '">' +
              gtLabel +
              '</span>'
            );
          }
          const pk = partNoFromRow(row);
          if (!pk) return text;
          const st = partRowDayStatus(row, dayNum, payload, daysInMonth, raw);
          if (st && _dcLegendFilter && !dayStatusMatchesLegendFilter(st, _dcLegendFilter)) {
            return '';
          }
          return (
            '<span class="ti-dc-day-cell" data-dc-part="' +
            escapeHtml(pk) +
            '" data-dc-day="' +
            String(dayNum) +
            '">' +
            text +
            '</span>'
          );
        };
      } else if (name === TOTAL_QTY) {
        col.width = 152;
        col.className = (raw, row) => (row._dcRowMeta ? 'ti-dc-total-cell' : '');
        col.format = (raw, row) => {
          const text = raw != null && raw !== '' ? fmtNum(raw) : '';
          const meta = row._dcRowMeta;
          if (!meta) return text;
          let fg = meta.stockFg;
          let wip = meta.stockWip;
          if (meta.isGrandTotal && meta.grandTotalStock) {
            fg = meta.grandTotalStock.stockFg;
            wip = meta.grandTotalStock.stockWip;
          }
          return (
            '<span class="ti-dc-total-pill" data-dc-fg="' +
            String(fg) +
            '" data-dc-wip="' +
            String(wip) +
            '">' +
            text +
            '</span>'
          );
        };
      } else if (name === TOTAL_DISPATCHED_QTY) {
        col.width = 168;
        col.format = (raw) => (raw != null && raw !== '' ? fmtNum(raw) : '');
      } else if (name === REMAINING_PRODUCTION) {
        col.width = 180;
        col.className = (raw, row) => (row._dcRowMeta ? 'ti-dc-total-cell' : '');
        col.format = (raw, row) => {
          const text = raw != null && raw !== '' ? fmtNum(raw) : '';
          const meta = row._dcRowMeta;
          if (!meta) return text;
          let fg = meta.stockFg;
          let wip = meta.stockWip;
          if (meta.isGrandTotal && meta.grandTotalStock) {
            fg = meta.grandTotalStock.stockFg;
            wip = meta.grandTotalStock.stockWip;
          }
          return (
            '<span class="ti-dc-remaining-pill" data-dc-scheduled="' +
            String(row[TOTAL_QTY]) +
            '" data-dc-dispatched="' +
            String(row[TOTAL_DISPATCHED_QTY]) +
            '" data-dc-fg="' +
            String(fg) +
            '" data-dc-wip="' +
            String(wip) +
            '">' +
            text +
            '</span>'
          );
        };
      } else if (name === DISPATCHED_PCT) {
        col.width = 132;
        col.format = (raw) => {
          const n = toNum(raw);
          if (raw == null || raw === '' || !Number.isFinite(n)) return '';
          return `${n.toFixed(2)}%`;
        };
      } else if (name && /^part\s*no$/i.test(String(name).trim())) {
        col.width = 220;
        col.format = (raw, row) => {
          const text = escapeHtml(String(raw ?? ''));
          const meta = row._dcRowMeta;
          const info = meta && meta.partInfo;
          if (!info || meta.isGrandTotal) return text;
          return (
            '<span class="ti-dc-part-pill" data-dc-lead-time="' +
            escapeHtml(String(info.leadTime ?? '')) +
            '" data-dc-operations="' +
            escapeHtml(String(info.noOfOperations ?? '')) +
            '" data-dc-tools="' +
            escapeHtml(String(info.tools ?? '')) +
            '">' +
            text +
            '</span>'
          );
        };
      } else {
        col.format = (raw) => (raw != null && raw !== '' ? fmtNum(raw) : '');
      }
      return col;
    });
  }

  function syncSearchAfterGridCreate() {
    const searchEl = document.getElementById('dispatch-calendar-search');
    if (searchEl && searchEl.value) {
      searchEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function renderSuperGrid(root, payload, weekFilter) {
    if (typeof SuperGrid === 'undefined' || typeof SuperGrid.create !== 'function') {
      root.innerHTML =
        '<div class="ti-dc-error">SuperGrid is not loaded. Ensure supergrid.js is included before dispatch_calendar.js.</div>';
      return;
    }

    const countEl = document.getElementById('dispatch-calendar-count');
    const searchEl = document.getElementById('dispatch-calendar-search');

    destroyGrid();
    root.innerHTML = '';

    const allRows = (payload.rows || []).map((r, i) => ({
      ...r,
      _dcRowMeta: (payload.rowMeta || [])[i] || null,
      __sgStickyTop: Boolean((payload.rowMeta || [])[i] && (payload.rowMeta || [])[i].isGrandTotal),
    }));
    const rows = allRows.filter((r) =>
      rowMatchesLegendFilter(r, r._dcRowMeta, payload, _dcLegendFilter)
    );
    _dcVisibleRows = rows;

    const columns = buildColumns(payload, weekFilter);

    _dcSg = SuperGrid.create(root, {
      columns,
      rows,
      options: {
        search: true,
        countLabel: 'rows',
        emptyText: 'No schedule rows for this month',
        layoutKey: SG_LAYOUT_KEY,
        resizable: true,
        pinnable: true,
        reorderable: true,
        exportBtn: false,
        omitToolbar: true,
        countElement: countEl || undefined,
        searchInputElement: searchEl || undefined,
      },
    });

    const tbl = root.querySelector('.sg-table');
    if (tbl) {
      tbl.classList.add('ti-dc-sg-table', 'ti-excel-table', 'ti-excel-table--original');
    }
    root.classList.add('ti-dc-excel-host');
    ensureGridEnhancements(root);
    decorateGrandTotalRow(root);

    syncSearchAfterGridCreate();
    ensureDayTooltipDelegation(root);
  }

  function getDcDayTipEl() {
    if (!_dcDayTipEl || !document.body.contains(_dcDayTipEl)) {
      _dcDayTipEl = document.createElement('div');
      _dcDayTipEl.className = 'ti-dc-stock-tip ti-dc-day-dispatch-tip';
      _dcDayTipEl.setAttribute('role', 'tooltip');
      _dcDayTipEl.hidden = true;
      document.body.appendChild(_dcDayTipEl);
    }
    return _dcDayTipEl;
  }

  function ensureDayTooltipDelegation(root) {
    if (!root || root.dataset.dcDayTipDelegation === '1') return;
    root.dataset.dcDayTipDelegation = '1';

    const tip = getDcDayTipEl();
    let hoverCell = null;

    function hideSoon() {
      if (_dcDayTipHideTimer) clearTimeout(_dcDayTipHideTimer);
      _dcDayTipHideTimer = setTimeout(() => {
        tip.hidden = true;
        tip.innerHTML = '';
        hoverCell = null;
      }, 120);
    }

    root.addEventListener(
      'mouseover',
      (e) => {
        if (phoneTips()) return;
        const cell = e.target.closest && e.target.closest('.ti-dc-day-cell');
        if (!cell || !root.contains(cell)) return;
        if (hoverCell === cell) return;
        hoverCell = cell;
        if (_dcDayTipHideTimer) clearTimeout(_dcDayTipHideTimer);
        const dayStr = cell.dataset.dcDay;
        const payload = _lastPayload;
        if (!payload || dayStr == null) return;
        if (cell.dataset.dcGrandTotal === '1') {
          tip.innerHTML = buildGrandTotalDayDispatchTipHtml(dayStr, payload);
        } else {
          const pk = cell.dataset.dcPart;
          if (pk == null || pk === '') return;
          tip.innerHTML = buildDayDispatchTipHtml(pk, dayStr, payload);
        }
        tip.hidden = false;
        const stockTip = getDcTipEl();
        if (stockTip) {
          stockTip.hidden = true;
        }
        requestAnimationFrame(() => positionDcTip(cell, tip));
      },
      false
    );

    root.addEventListener(
      'mouseout',
      (e) => {
        if (phoneTips()) return;
        const from = e.target.closest && e.target.closest('.ti-dc-day-cell');
        if (!from || !root.contains(from)) return;
        const to = e.relatedTarget;
        if (to && from.contains(to)) return;
        hoverCell = null;
        hideSoon();
      },
      false
    );

    root.addEventListener(
      'mousemove',
      (e) => {
        if (phoneTips()) return;
        const cell = e.target.closest && e.target.closest('.ti-dc-day-cell');
        if (!cell || tip.hidden) return;
        requestAnimationFrame(() => positionDcTip(cell, tip));
      },
      false
    );

    root.addEventListener('click', (e) => {
      if (!phoneTips()) return;
      const cell = e.target.closest && e.target.closest('.ti-dc-day-cell');
      if (!cell || !root.contains(cell)) return;
      e.stopPropagation();
      if (hoverCell === cell && !tip.hidden) {
        tip.hidden = true;
        hoverCell = null;
        return;
      }
      hoverCell = null;
      const dayStr = cell.dataset.dcDay;
      const payload = _lastPayload;
      if (!payload || dayStr == null) return;
      if (cell.dataset.dcGrandTotal === '1') {
        tip.innerHTML = buildGrandTotalDayDispatchTipHtml(dayStr, payload);
      } else {
        const pk = cell.dataset.dcPart;
        if (pk == null || pk === '') return;
        tip.innerHTML = buildDayDispatchTipHtml(pk, dayStr, payload);
      }
      hoverCell = cell;
      tip.hidden = false;
      const stockTip = getDcTipEl();
      if (stockTip) stockTip.hidden = true;
      positionDcTip(cell, tip);
    });
  }

  /**
   * Delegated listeners on #dispatch-calendar-root survive SuperGrid tbody refresh (sort/pin/resize).
   */
  function ensureStockTooltipDelegation(root) {
    if (!root || root.dataset.dcStockTipDelegation === '1') return;
    root.dataset.dcStockTipDelegation = '1';

    const tip = getDcTipEl();
    let hoverPill = null;

    function hideSoon() {
      if (_dcTipHideTimer) clearTimeout(_dcTipHideTimer);
      _dcTipHideTimer = setTimeout(() => {
        tip.hidden = true;
        tip.innerHTML = '';
        hoverPill = null;
      }, 120);
    }

    function showTipForPill(pill) {
      if (!pill || hoverPill === pill) return;
      hoverPill = pill;
      if (_dcTipHideTimer) clearTimeout(_dcTipHideTimer);
      if (_dcDayTipEl && document.body.contains(_dcDayTipEl)) {
        _dcDayTipEl.hidden = true;
      }
      if (pill.classList.contains('ti-dc-part-pill')) {
        tip.innerHTML =
          '<div class="ti-dc-stock-tip-inner">' +
          '<div class="ti-dc-stock-tip-head">Part details</div>' +
          '<div class="ti-dc-stock-tip-rows">' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">Lead Time</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          escapeHtml(pill.dataset.dcLeadTime || '-') +
          '</strong></div>' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">No of Operations</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          escapeHtml(pill.dataset.dcOperations || '-') +
          '</strong></div>' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">Tool(s)</span>' +
          '<strong class="ti-dc-stock-tip-val ti-dc-stock-tip-val--wrap">' +
          escapeHtml(pill.dataset.dcTools || '-') +
          '</strong></div></div></div>';
      } else if (pill.classList.contains('ti-dc-remaining-pill')) {
        tip.innerHTML =
          '<div class="ti-dc-stock-tip-inner">' +
          '<div class="ti-dc-stock-tip-head">Remaining production</div>' +
          '<div class="ti-dc-stock-tip-rows">' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">Total Scheduled</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          fmtNum(pill.dataset.dcScheduled) +
          '</strong></div>' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">Total Dispatched</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          fmtNum(pill.dataset.dcDispatched) +
          '</strong></div>' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">FG (Stock)</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          fmtNum(pill.dataset.dcFg) +
          '</strong></div>' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">WIP (other stages)</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          fmtNum(pill.dataset.dcWip) +
          '</strong></div></div></div>';
      } else {
        tip.innerHTML =
          '<div class="ti-dc-stock-tip-inner">' +
          '<div class="ti-dc-stock-tip-head">Stock availability</div>' +
          '<div class="ti-dc-stock-tip-rows">' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">FG (Stock)</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          fmtNum(pill.dataset.dcFg) +
          '</strong></div>' +
          '<div class="ti-dc-stock-tip-row">' +
          '<span class="ti-dc-stock-tip-label">WIP (other stages)</span>' +
          '<strong class="ti-dc-stock-tip-val">' +
          fmtNum(pill.dataset.dcWip) +
          '</strong></div></div></div>';
      }
      tip.hidden = false;
      requestAnimationFrame(() => positionDcTip(pill, tip));
    }

    root.addEventListener(
      'mouseover',
      (e) => {
        if (phoneTips()) return;
        const pill = e.target.closest && e.target.closest('.ti-dc-total-pill, .ti-dc-remaining-pill, .ti-dc-part-pill');
        if (!pill || !root.contains(pill)) return;
        showTipForPill(pill);
      },
      false
    );

    root.addEventListener(
      'mouseout',
      (e) => {
        if (phoneTips()) return;
        const from = e.target.closest && e.target.closest('.ti-dc-total-pill, .ti-dc-remaining-pill, .ti-dc-part-pill');
        if (!from || !root.contains(from)) return;
        const to = e.relatedTarget;
        if (to && from.contains(to)) return;
        hoverPill = null;
        hideSoon();
      },
      false
    );

    root.addEventListener(
      'mousemove',
      (e) => {
        if (phoneTips()) return;
        const pill = e.target.closest && e.target.closest('.ti-dc-total-pill, .ti-dc-remaining-pill, .ti-dc-part-pill');
        if (!pill || tip.hidden) return;
        requestAnimationFrame(() => positionDcTip(pill, tip));
      },
      false
    );

    root.addEventListener('click', (e) => {
      if (!phoneTips()) return;
      const pill = e.target.closest && e.target.closest('.ti-dc-total-pill, .ti-dc-remaining-pill, .ti-dc-part-pill');
      if (!pill || !root.contains(pill)) return;
      e.stopPropagation();
      if (hoverPill === pill && !tip.hidden) {
        tip.hidden = true;
        hoverPill = null;
        return;
      }
      hoverPill = null;
      showTipForPill(pill);
    });
  }

  function getDcTipEl() {
    if (!_dcTipEl || !document.body.contains(_dcTipEl)) {
      _dcTipEl = document.createElement('div');
      _dcTipEl.className = 'ti-dc-stock-tip';
      _dcTipEl.setAttribute('role', 'tooltip');
      _dcTipEl.hidden = true;
      document.body.appendChild(_dcTipEl);
    }
    return _dcTipEl;
  }

  function positionDcTip(anchor, tip) {
    if (phoneTips()) {
      tip.hidden = false;
      attachTipClose(tip);
      return;
    }
    const pad = 10;
    const gap = 10;
    tip.hidden = false;
    tip.style.visibility = 'hidden';
    tip.style.left = '0';
    tip.style.top = '0';
    const tw = tip.offsetWidth || 280;
    const th = tip.offsetHeight || 120;
    const r = anchor.getBoundingClientRect();
    let left = r.left + r.width / 2 - tw / 2;
    let top = r.bottom + gap;
    left = Math.max(pad, Math.min(left, window.innerWidth - tw - pad));
    if (top + th > window.innerHeight - pad) {
      top = Math.max(pad, r.top - gap - th);
    }
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    tip.style.visibility = '';
  }

  let _viewMonth = null;
  let _viewYear = null;
  let _focusDay = null;
  let _phoneSort = 'due';

  function activePeriod() {
    if (_viewMonth && _viewYear) return { month: _viewMonth, year: _viewYear };
    const loc = new URLSearchParams(window.location.search);
    const month = Number(loc.get('month'));
    const year = Number(loc.get('year'));
    const now = new Date();
    return {
      month: month >= 1 && month <= 12 ? month : now.getMonth() + 1,
      year: year >= 1900 && year <= 2100 ? year : now.getFullYear(),
    };
  }

  async function fetchPayload() {
    const params = new URLSearchParams();
    const period = activePeriod();
    params.set('month', String(period.month));
    params.set('year', String(period.year));
    const rowFilter = dispatchRowFilter();
    if (rowFilter) params.set('rowFilter', rowFilter);
    const res = await fetch(`${DEFAULT_ENDPOINT}?${params.toString()}`, {
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error || 'Failed to load Dispatch Calendar');
    }
    return data;
  }

  function dispatchRowFilter() {
    const v = new URLSearchParams(window.location.search).get('rowFilter');
    return v && String(v).trim() ? String(v).trim() : undefined;
  }

  function updateBalanceHint() {
    const el = document.getElementById('dispatch-balance-hint');
    if (!el) return;
    const on = dispatchRowFilter() === 'balance';
    el.hidden = !on;
    el.style.display = on ? '' : 'none';
  }

  function exportCalendarExcel(payload) {
    if (!payload) return;
    const params = new URLSearchParams();
    if (payload.month) params.set('month', String(payload.month));
    if (payload.year) params.set('year', String(payload.year));
    const rowFilter = dispatchRowFilter();
    if (rowFilter) params.set('rowFilter', rowFilter);
    apiDownloadGet(`/api/dispatch-calendar/export?${params.toString()}`, 'dispatch_calendar.xlsx');
  }

  function updateSubtitle(el, payload) {
    if (!el || !payload) return;
    const mo = payload.month;
    const yr = payload.year;
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const label = mo >= 1 && mo <= 12 ? monthNames[mo - 1] : String(mo);
    el.textContent = `${label} ${yr}`;
    const pick = document.getElementById('calPickDate');
    if (pick) pick.textContent = `${label.slice(0, 3)} ${yr}`;
  }

  function syncWeekSelect() {
    const sel = document.getElementById('dispatch-calendar-week');
    if (sel && [...sel.options].some((o) => o.value === _dcWeekFilter) && sel.value !== _dcWeekFilter) {
      sel.value = _dcWeekFilter;
    }
  }

  async function loadDispatchMtdKpi() {
    const elTotal = document.getElementById('dc-kpi-dispatch-total-so');
    if (!elTotal || typeof window.Hub === 'undefined' || !window.Hub.api || !window.Hub.utils) return;
    try {
      const period = activePeriod();
      const scopeEl = document.getElementById('dc-kpi-scope');
      if (scopeEl) {
        const now = new Date();
        const isCurrent = Number(period.month) === now.getMonth() + 1 && Number(period.year) === now.getFullYear();
        scopeEl.textContent = isCurrent
          ? 'This month'
          : new Date(period.year, period.month - 1, 1).toLocaleString('en-IN', { month: 'short', year: 'numeric' });
      }
      const summary = await window.Hub.api.getReportSummary(period.month, period.year);
      const dispatchKpi = summary.dispatch_kpi || {};
      const dispatchScheduled = Number(dispatchKpi.scheduled) || 0;
      const dispatchQtyMtd = Number(summary.dispatch_qty_mtd) || 0;
      const dispatchPct = dispatchScheduled > 0 ? Math.round((dispatchQtyMtd / dispatchScheduled) * 100) : 0;
      elTotal.textContent = window.Hub.utils.formatIndian(dispatchScheduled);
      const qEl = document.getElementById('dc-kpi-dispatch-qty');
      const pEl = document.getElementById('dc-kpi-dispatch-pct');
      if (qEl) qEl.textContent = window.Hub.utils.formatIndian(dispatchQtyMtd);
      const label = `${dispatchPct}%`;
      if (pEl) pEl.textContent = label;
      document.querySelectorAll('[data-cal-kpi-pct]').forEach((el) => {
        el.textContent = label;
      });
      const fillEl = document.getElementById('dc-kpi-progress-fill');
      if (fillEl) fillEl.style.width = Math.max(0, Math.min(100, dispatchPct)) + '%';
    } catch (e) {
      console.error('Dispatch MTD KPI:', e);
    }
  }

  let _dcWeekTouched = false;

  function partLabelFromRow(row) {
    if (!row || typeof row !== 'object') return '';
    const prefer = ['Part No', 'part no', 'CO_PARTNO', 'CO_partNo', 'partno', 'PARTNO'];
    for (let i = 0; i < prefer.length; i++) {
      const k = prefer[i];
      if (Object.prototype.hasOwnProperty.call(row, k) && row[k] != null && row[k] !== '') {
        return String(row[k]);
      }
    }
    const keys = Object.keys(row);
    for (let j = 0; j < keys.length; j++) {
      if (/^part\s*no$/i.test(String(keys[j]).trim())) return String(row[keys[j]] ?? '');
    }
    return '';
  }

  function dayRaw(row, dayNum) {
    if (!row) return null;
    const keys = Object.keys(row);
    for (let i = 0; i < keys.length; i++) {
      if (parseDayCol(keys[i]) === dayNum) return row[keys[i]];
    }
    return null;
  }

  function visibleDayNumbers(payload, weekFilter) {
    const dim = (payload && payload.daysInMonth) || 31;
    if (weekFilter === 'full') {
      const days = [];
      for (let d = 1; d <= dim; d++) days.push(d);
      return days;
    }
    const set = getDayNumbersInMonthForWeekFilter(weekFilter, payload.year, payload.month, dim);
    return set ? Array.from(set).sort((a, b) => a - b) : [];
  }

  function weekdayLetter(year, month, day) {
    const names = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
    const dt = new Date(year, (month || 1) - 1, day);
    return names[dt.getDay()] || '';
  }

  function isCalToday(payload, day) {
    const now = new Date();
    return Number(payload && payload.year) === now.getFullYear()
      && Number(payload && payload.month) === now.getMonth() + 1
      && Number(day) === now.getDate();
  }

  function barWidth(planned, done) {
    const p = toNum(planned);
    if (p <= 0) return 0;
    return Math.max(0, Math.min(100, (100 * toNum(done)) / p));
  }

  const DC_STATUS_RANK = { short: 4, partial: 3, dispatched: 2, full: 1, ok: 1 };
  const DC_STATUS_LABEL = {
    short: 'Shortage',
    partial: 'Partial',
    dispatched: 'Dispatched',
    full: 'Covered',
    ok: 'Covered',
  };

  function ensurePhoneWeek(payload) {
    if (!phoneTips() || !payload) return;
    const dim = payload.daysInMonth || 31;
    const now = new Date();
    const today = now.getFullYear() === Number(payload.year) && now.getMonth() + 1 === Number(payload.month)
      ? Math.min(dim, now.getDate())
      : 1;
    if (_calScope === 'month') {
      _dcWeekFilter = 'full';
      return;
    }
    if (_calScope === 'week') {
      const weeks = weeksOfMonth(payload.year, payload.month, dim);
      const current = String(_dcWeekFilter).startsWith('w') && weeks.some((w) => w.id === _dcWeekFilter)
        ? _dcWeekFilter
        : weekIdForDay(payload.year, payload.month, dim, today);
      _dcWeekFilter = current;
      return;
    }
    const picked = String(_dcWeekFilter).startsWith('d') ? parseInt(String(_dcWeekFilter).slice(1), 10) : today;
    const day = picked >= 1 && picked <= dim ? picked : today;
    _dcWeekFilter = `d${day}`;
  }

  function paintScope() {
    document.querySelectorAll('#section-dispatch-calendar #calScope [data-cal-scope]').forEach((btn) => {
      const on = btn.getAttribute('data-cal-scope') === _calScope;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function paintWeekChips(payload) {
    const section = document.getElementById('section-dispatch-calendar');
    const strip = section && section.querySelector('#calWeekStrip');
    const pop = section && section.querySelector('#calMonthPop');
    paintScope();
    if (!strip || !payload) return;
    if (_calScope === 'month') {
      strip.hidden = true;
      strip.innerHTML = '';
      strip.dataset.monthKey = '';
      if (pop) {
        pop.hidden = true;
        pop.innerHTML = '';
      }
      return;
    }
    strip.hidden = false;
    if (pop && _calScope !== 'day') {
      pop.hidden = true;
      pop.innerHTML = '';
    }
    const dim = payload.daysInMonth || 31;
    const y = payload.year;
    const mo = payload.month;
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][(mo || 1) - 1];
    const key = `${_calScope}-${y}-${mo}-${_dcWeekFilter}`;
    if (strip.dataset.monthKey === key) return;
    strip.dataset.monthKey = key;
    strip.innerHTML = '';

    if (_calScope === 'week') {
      const weeks = weeksOfMonth(y, mo, dim);
      const idx = Math.max(0, weeks.findIndex((w) => w.id === _dcWeekFilter));
      const w = weeks[idx] || weeks[0];
      const prev = document.createElement('button');
      prev.type = 'button';
      prev.className = 'm-cal-pick__arrow';
      prev.dataset.calWeekNav = '-1';
      prev.setAttribute('aria-label', 'Previous week');
      prev.textContent = '‹';
      prev.disabled = idx <= 0;
      const label = document.createElement('span');
      label.className = 'm-cal-pick__label';
      label.textContent = w ? `${w.label} ${mon}` : '';
      const next = document.createElement('button');
      next.type = 'button';
      next.className = 'm-cal-pick__arrow';
      next.dataset.calWeekNav = '1';
      next.setAttribute('aria-label', 'Next week');
      next.textContent = '›';
      next.disabled = idx >= weeks.length - 1;
      strip.appendChild(prev);
      strip.appendChild(label);
      strip.appendChild(next);
    } else {
      const day = String(_dcWeekFilter).startsWith('d')
        ? parseInt(String(_dcWeekFilter).slice(1), 10)
        : 1;
      const d = day >= 1 && day <= dim ? day : 1;
      const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(y, mo - 1, d).getDay()];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'm-cal-pick__date';
      btn.dataset.calOpenDate = '1';
      btn.setAttribute('aria-label', 'Choose day');
      btn.setAttribute('aria-expanded', pop && !pop.hidden ? 'true' : 'false');
      btn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg><span>${wd} ${d}</span>`;
      strip.appendChild(btn);
    }

    if (strip.dataset.bound !== '1') {
      strip.dataset.bound = '1';
      strip.addEventListener('click', (e) => {
        const nav = e.target.closest('[data-cal-week-nav]');
        if (nav && !nav.disabled) {
          if (!_lastPayload) return;
          const weeks = weeksOfMonth(_lastPayload.year, _lastPayload.month, _lastPayload.daysInMonth || 31);
          const cur = Math.max(0, weeks.findIndex((w) => w.id === _dcWeekFilter));
          const nextIdx = cur + Number(nav.getAttribute('data-cal-week-nav') || 0);
          if (nextIdx < 0 || nextIdx >= weeks.length) return;
          _dcWeekTouched = true;
          _dcWeekFilter = weeks[nextIdx].id;
          const root = document.getElementById('dispatch-calendar-root');
          if (root) renderCalendar(root, _lastPayload);
          return;
        }
        if (e.target.closest('[data-cal-open-date]')) {
          toggleMonthPop();
        }
      });
    }
  }

  function phoneDayColorMap(payload) {
    const map = {};
    const dim = (payload && payload.daysInMonth) || 31;
    for (let d = 1; d <= dim; d++) {
      const st = grandTotalDayStatus(d, payload);
      if (st) map[d] = st === 'full' ? 'ok' : st;
    }
    return map;
  }

  function toggleMonthPop() {
    const section = document.getElementById('section-dispatch-calendar');
    const pop = section && section.querySelector('#calMonthPop');
    const btn = section && section.querySelector('#calWeekStrip [data-cal-open-date]');
    if (!pop || !_lastPayload) return;
    if (!pop.hidden) {
      pop.hidden = true;
      pop.innerHTML = '';
      if (btn) btn.setAttribute('aria-expanded', 'false');
      return;
    }
    paintMonthPop(pop, _lastPayload);
    pop.hidden = false;
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }

  function paintMonthPop(pop, payload) {
    const dim = payload.daysInMonth || 31;
    const y = payload.year;
    const mo = payload.month;
    const mon = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][(mo || 1) - 1];
    const selected = String(_dcWeekFilter).startsWith('d')
      ? parseInt(String(_dcWeekFilter).slice(1), 10)
      : 0;
    const colors = phoneDayColorMap(payload);
    const firstDow = new Date(y, mo - 1, 1).getDay();
    const heads = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
    let html = `<div class="m-cal-monthpop__head">${mon} ${y}</div><div class="m-cal-monthpop__grid">`;
    heads.forEach((h) => {
      html += `<span class="m-cal-monthpop__dow">${h}</span>`;
    });
    for (let i = 0; i < firstDow; i++) html += '<span class="m-cal-monthpop__pad"></span>';
    for (let d = 1; d <= dim; d++) {
      const tone = colors[d] || '';
      const on = d === selected ? ' is-on' : '';
      const cls = tone ? ` m-cal-day--${tone}` : '';
      html += `<button type="button" class="m-cal-monthpop__day${cls}${on}" data-cal-day="${d}">${d}</button>`;
    }
    html += '</div>';
    pop.innerHTML = html;
    if (pop.dataset.bound !== '1') {
      pop.dataset.bound = '1';
      pop.addEventListener('click', (e) => {
        const dayBtn = e.target.closest('[data-cal-day]');
        if (!dayBtn) return;
        const dayNum = parseInt(dayBtn.getAttribute('data-cal-day'), 10);
        if (!dayNum) return;
        _dcWeekTouched = true;
        _dcWeekFilter = `d${dayNum}`;
        pop.hidden = true;
        pop.innerHTML = '';
        const root = document.getElementById('dispatch-calendar-root');
        if (root && _lastPayload) renderCalendar(root, _lastPayload);
      });
    }
  }

  function paintSortMenu() {
    const section = document.getElementById('section-dispatch-calendar');
    const menu = section && section.querySelector('#calSortMenu');
    if (!menu) return;
    const opts = [
      { id: 'due', label: 'Due' },
      { id: 'qty', label: 'Qty' },
      { id: 'part', label: 'Part' },
    ];
    menu.innerHTML = opts.map((o) => `<button type="button" data-cal-sort="${o.id}" class="${o.id === _phoneSort ? 'is-on' : ''}">${o.label}</button>`).join('');
  }

  function bindPhoneChrome(reload) {
    const section = document.getElementById('section-dispatch-calendar');
    if (!section) return;
    const sortMenu = section.querySelector('#calSortMenu');
    const scope = section.querySelector('#calScope');
    if (scope && scope.dataset.bound !== '1') {
      scope.dataset.bound = '1';
      scope.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-cal-scope]');
        if (!btn) return;
        _calScope = btn.getAttribute('data-cal-scope') || 'week';
        _dcWeekTouched = true;
        const root = document.getElementById('dispatch-calendar-root');
        if (root && _lastPayload) renderCalendar(root, _lastPayload);
      });
    }
    if (window.PhoneUI?.bindCalSearchLens) window.PhoneUI.bindCalSearchLens(section);
    if (sortMenu && sortMenu.dataset.bound !== '1') {
      sortMenu.dataset.bound = '1';
      sortMenu.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-cal-sort]');
        if (!btn) return;
        _phoneSort = btn.getAttribute('data-cal-sort') || 'due';
        paintSortMenu();
        const root = document.getElementById('dispatch-calendar-root');
        if (root && _lastPayload) renderCalendar(root, _lastPayload);
      });
    }
    paintSortMenu();
  }

  function openCalSheet(title, html) {
    const sheet = document.getElementById('calDaySheet');
    const titleEl = document.getElementById('calDaySheetTitle');
    const body = document.getElementById('calDaySheetBody');
    if (!sheet || !body) return;
    if (titleEl) titleEl.textContent = title || 'Details';
    body.innerHTML = html || '';
    sheet.hidden = false;
    sheet.classList.remove('dpr-hidden');
  }

  function closeCalSheet() {
    const sheet = document.getElementById('calDaySheet');
    if (!sheet) return;
    sheet.hidden = true;
    sheet.classList.add('dpr-hidden');
  }

  function bindCalSheet() {
    const close = () => closeCalSheet();
    const x = document.getElementById('calDaySheetClose');
    const back = document.getElementById('calDaySheetBackdrop');
    if (x && x.dataset.bound !== '1') {
      x.dataset.bound = '1';
      x.addEventListener('click', close);
    }
    if (back && back.dataset.bound !== '1') {
      back.dataset.bound = '1';
      back.addEventListener('click', close);
    }
    if (!window.__calSheetEsc) {
      window.__calSheetEsc = true;
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const sheet = document.getElementById('calDaySheet');
        if (sheet && !sheet.hidden) closeCalSheet();
      });
    }
  }

  function duePhrase(payload, day) {
    if (isCalToday(payload, day)) return 'Today';
    const now = new Date();
    const cell = new Date(Number(payload.year), Number(payload.month) - 1, Number(day));
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const label = `${names[cell.getDay()]} ${day}`;
    const diff = Math.round((cell - today) / 86400000);
    if (diff === 1) return 'Tomorrow';
    return label;
  }

  function dispatchSlots(row, payload, days) {
    const slots = [];
    days.forEach((day) => {
      const raw = dayRaw(row, day);
      const qty = toNum(raw);
      const st = partRowDayStatus(row, day, payload, payload.daysInMonth || 31, raw);
      if (qty <= 0 && !st) return;
      if (st && _dcLegendFilter && !dayStatusMatchesLegendFilter(st, _dcLegendFilter)) return;
      slots.push({ day, qty, status: st || '' });
    });
    return slots;
  }

  function appendSlotButton(parent, slot, payload, pk, label, hint, hero) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = hero ? 'm-cal-next' : 'm-cal-slot';
    if (slot.status) btn.classList.add(`m-cal-day--${slot.status === 'full' || slot.status === 'ok' ? 'ok' : slot.status}`);
    const when = document.createElement('span');
    when.className = hero ? 'm-cal-next__when' : 'm-cal-slot__when';
    when.textContent = duePhrase(payload, slot.day);
    const qty = document.createElement('b');
    qty.className = hero ? 'm-cal-next__qty' : 'm-cal-slot__qty';
    qty.textContent = fmtNum(slot.qty) || '—';
    btn.appendChild(when);
    btn.appendChild(qty);
    if (hero) {
      const note = document.createElement('span');
      note.className = 'm-cal-next__hint';
      note.textContent = hint;
      btn.appendChild(note);
    }
    btn.addEventListener('click', () => {
      if (!pk) return;
      openCalSheet(`${label} · ${duePhrase(payload, slot.day)}`, buildDayDispatchTipHtml(pk, String(slot.day), payload));
    });
    parent.appendChild(btn);
  }

  function renderPhoneList(list, payload) {
    const search = (document.getElementById('dispatch-calendar-search')?.value || '').trim().toLowerCase();
    const days = visibleDayNumbers(payload, _dcWeekFilter);
    const allRows = (payload.rows || []).map((r, i) => ({
      ...r,
      _dcRowMeta: (payload.rowMeta || [])[i] || null,
    }));
    let rows = allRows.filter((r) => {
      if (r._dcRowMeta && r._dcRowMeta.isGrandTotal) return false;
      return rowMatchesLegendFilter(r, r._dcRowMeta, payload, _dcLegendFilter);
    });
    if (search) {
      rows = rows.filter((r) => partLabelFromRow(r).toLowerCase().includes(search));
    }
    rows = rows.filter((r) => dispatchSlots(r, payload, days).length);
    const countEl = document.getElementById('dispatch-calendar-count');
    if (countEl) countEl.textContent = rows.length ? `${rows.length} parts` : '';
    const scroll = list.scrollTop;
    list.innerHTML = '';
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'm-list-empty';
      empty.innerHTML = '<p>Nothing due in this view. Try another week, or clear filters.</p>';
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'm-sheet-btn';
      clear.textContent = 'Clear filters';
      clear.addEventListener('click', () => {
        _dcLegendFilter = '';
        const input = document.getElementById('dispatch-calendar-search');
        if (input) input.value = '';
        syncLegendFilterUi();
        const root = document.getElementById('dispatch-calendar-root');
        if (root && _lastPayload) renderCalendar(root, _lastPayload);
      });
      empty.appendChild(clear);
      list.appendChild(empty);
      return;
    }
    rows.sort((a, b) => {
      const sa = dispatchSlots(a, payload, days);
      const sb = dispatchSlots(b, payload, days);
      if (_phoneSort === 'part') {
        return partLabelFromRow(a).localeCompare(partLabelFromRow(b), undefined, { numeric: true });
      }
      if (_phoneSort === 'qty') {
        const qa = sa.reduce((n, s) => n + toNum(s.qty), 0);
        const qb = sb.reduce((n, s) => n + toNum(s.qty), 0);
        return qb - qa;
      }
      const openA = sa.find((s) => s.status && s.status !== 'dispatched' && s.status !== 'ok' && s.status !== 'full');
      const openB = sb.find((s) => s.status && s.status !== 'dispatched' && s.status !== 'ok' && s.status !== 'full');
      const da = (openA || sa[0] || {}).day || 99;
      const db = (openB || sb[0] || {}).day || 99;
      if (da !== db) return da - db;
      return partLabelFromRow(a).localeCompare(partLabelFromRow(b), undefined, { numeric: true });
    });
    rows.forEach((row) => {
      const pk = partNoFromRow(row);
      const label = partLabelFromRow(row) || pk || 'Part';
      const meta = row._dcRowMeta || {};
      const slots = dispatchSlots(row, payload, days);
      const next = slots.find((s) => s.status && s.status !== 'dispatched' && s.status !== 'ok' && s.status !== 'full') || slots[0];
      const tone = next && next.status ? (next.status === 'full' || next.status === 'ok' ? 'ok' : next.status) : '';
      const article = document.createElement('article');
      article.className = 'm-tool-row m-cal-card';
      if (tone) article.dataset.tone = tone;
      const top = document.createElement('div');
      top.className = 'm-tool-row__top';
      const id = document.createElement('div');
      id.className = 'm-tool-row__id';
      id.textContent = label;
      top.appendChild(id);
      if (next && next.status) {
        const chip = document.createElement('span');
        chip.className = `m-cal-pct m-cal-status--${tone}`;
        chip.textContent = DC_STATUS_LABEL[next.status] || next.status;
        top.appendChild(chip);
      }
      article.appendChild(top);
      if (!next) {
        const clear = document.createElement('p');
        clear.className = 'm-cal-clear';
        clear.textContent = 'Nothing due in this view';
        article.appendChild(clear);
      } else {
        const hint = next.status === 'dispatched' || next.status === 'ok' || next.status === 'full' ? 'dispatched' : 'to dispatch';
        appendSlotButton(article, next, payload, pk, label, hint, true);
        const rest = slots.filter((s) => s !== next);
        const shown = rest.slice(0, 3);
        const extra = rest.slice(3);
        shown.forEach((slot) => appendSlotButton(article, slot, payload, pk, label, '', false));
        if (extra.length) {
          const moreDays = document.createElement('div');
          moreDays.className = 'm-cal-extra';
          moreDays.hidden = true;
          extra.forEach((slot) => appendSlotButton(moreDays, slot, payload, pk, label, '', false));
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'm-cal-details';
          toggle.textContent = `${extra.length} later days`;
          toggle.addEventListener('click', () => {
            moreDays.hidden = !moreDays.hidden;
            toggle.textContent = moreDays.hidden ? `${extra.length} later days` : 'Hide later days';
          });
          article.appendChild(toggle);
          article.appendChild(moreDays);
        }
      }
      const month = document.createElement('p');
      month.className = 'm-cal-month';
      month.textContent = `Month ${fmtNum(row[TOTAL_QTY]) || '—'} scheduled · ${fmtNum(row[TOTAL_DISPATCHED_QTY]) || '—'} dispatched`;
      article.appendChild(month);
      const moreTpl = document.createElement('template');
      moreTpl.innerHTML = PhoneUI.detailsBtnHtml(false);
      const moreBtn = moreTpl.content.firstElementChild;
      const moreWrap = document.createElement('div');
      moreWrap.className = 'm-tool-more-wrap';
      const more = document.createElement('dl');
      more.className = 'm-tool-more';
      [
        ['FG stock', fmtNum(meta.stockFg) || '—'],
        ['WIP', fmtNum(meta.stockWip) || '—'],
        ['Remaining', fmtNum(row[REMAINING_PRODUCTION]) || '—'],
        ['Lead time', meta.leadTime || (meta.partInfo && meta.partInfo.leadTime) || '—'],
        ['Tools', meta.tools || (meta.partInfo && meta.partInfo.tools) || '—'],
      ].forEach(([dt, dd]) => {
        const wrap = document.createElement('div');
        const dte = document.createElement('dt');
        dte.textContent = dt;
        const dde = document.createElement('dd');
        dde.textContent = dd == null || dd === '' ? '—' : String(dd);
        wrap.appendChild(dte);
        wrap.appendChild(dde);
        more.appendChild(wrap);
      });
      moreWrap.appendChild(more);
      moreBtn.addEventListener('click', () => {
        const open = !article.classList.contains('is-open');
        article.classList.toggle('is-open', open);
        moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      const foot = document.createElement('div');
      foot.className = 'm-tool-row__foot';
      foot.appendChild(moreBtn);
      article.appendChild(foot);
      article.appendChild(moreWrap);
      list.appendChild(article);
    });
    list.scrollTop = scroll;
    if (window.PhoneUI) PhoneUI.stagger(list);
  }

  function renderCalendar(root, payload) {
    ensurePhoneWeek(payload);
    syncWeekSelect();
    paintWeekChips(payload);
    const list = document.getElementById('calPhoneList');
    if (phoneTips()) {
      if (root) root.hidden = true;
      if (list) {
        list.hidden = false;
        renderPhoneList(list, payload);
      }
      return;
    }
    if (list) {
      list.hidden = true;
      list.innerHTML = '';
    }
    if (root) root.hidden = false;
    const sel = document.getElementById('dispatch-calendar-week');
    const desktopFilter = sel && ['full', 'this_week', 'next_week'].includes(sel.value) ? sel.value : 'full';
    renderSuperGrid(root, payload, desktopFilter);
  }

  const DispatchCalendarPage = {
    init() {
      const root = document.getElementById('dispatch-calendar-root');
      const subtitle = document.getElementById('dispatch-calendar-subtitle');
      const refreshBtn = document.getElementById('dispatch-calendar-refresh');
      const exportBtn = document.getElementById('dispatch-calendar-export');
      if (!root) return;
      bindLegendFilter(root);

      ensureStockTooltipDelegation(root);
      ensureDayTooltipDelegation(root);

      const weekSel = document.getElementById('dispatch-calendar-week');
      if (weekSel && weekSel.dataset.dcWeekBound !== '1') {
        weekSel.dataset.dcWeekBound = '1';
        weekSel.value = _dcWeekFilter;
        weekSel.addEventListener('change', () => {
          const mode = weekSel.value;
          if (!mode || mode === _dcWeekFilter) return;
          _dcWeekTouched = true;
          _dcWeekFilter = mode;
          syncWeekSelect();
          paintWeekChips();
          if (_lastPayload) renderCalendar(root, _lastPayload);
        });
      }
      document.querySelectorAll('[data-cal-week]').forEach((btn) => {
        if (btn.dataset.calWeekBound === '1') return;
        btn.dataset.calWeekBound = '1';
        btn.addEventListener('click', () => {
          const mode = btn.getAttribute('data-cal-week') || 'full';
          _dcWeekTouched = true;
          _dcWeekFilter = mode;
          syncWeekSelect();
          paintWeekChips();
          if (_lastPayload) renderCalendar(root, _lastPayload);
        });
      });
      const searchEl = document.getElementById('dispatch-calendar-search');
      if (searchEl && searchEl.dataset.dcPhoneSearch !== '1') {
        searchEl.dataset.dcPhoneSearch = '1';
        searchEl.addEventListener('input', () => {
          if (!phoneTips() || !_lastPayload) return;
          const list = document.getElementById('calPhoneList');
          if (list && !list.hidden) renderPhoneList(list, _lastPayload);
        });
      }
      bindCalSheet();
      if (window.matchMedia && !window.__dcPhoneMq) {
        window.__dcPhoneMq = true;
        const mq = window.matchMedia('(max-width: 768px)');
        const onMq = () => {
          const host = document.getElementById('dispatch-calendar-root');
          if (host && document.getElementById('section-dispatch-calendar') && _lastPayload) {
            renderCalendar(host, _lastPayload);
          }
        };
        if (mq.addEventListener) mq.addEventListener('change', onMq);
        else if (mq.addListener) mq.addListener(onMq);
      }
      syncWeekSelect();
      paintWeekChips();

      const load = async () => {
        setLoading(root, true);
        try {
          updateBalanceHint();
          const [payload] = await Promise.all([fetchPayload(), loadDispatchMtdKpi()]);
          _lastPayload = payload;
          syncLegendFilterUi();
          updateSubtitle(subtitle, payload);
          setLoading(root, false);
          renderCalendar(root, payload);
        } catch (e) {
          console.error(e);
          destroyGrid();
          _lastPayload = null;
          setLoading(root, false);
          const msg = e && e.message ? e.message : 'Failed to load';
          const list = document.getElementById('calPhoneList');
          if (phoneTips() && list) {
            root.hidden = true;
            list.hidden = false;
            list.innerHTML = '<div class="m-list-empty"></div>';
            list.querySelector('.m-list-empty').textContent = msg;
          } else {
            root.hidden = false;
            root.innerHTML = '<div class="ti-dc-error">' + msg + '</div>';
          }
        }
      };

      if (refreshBtn) refreshBtn.addEventListener('click', () => load());
      if (exportBtn) exportBtn.addEventListener('click', () => exportCalendarExcel(_lastPayload));

      bindPhoneChrome(load);
      _dcLoadFn = load;
      load();
    },
    refresh() {
      if (typeof _dcLoadFn === 'function') _dcLoadFn();
    },
    unmount() {
      if (gridObserver) {
        gridObserver.disconnect();
        gridObserver = null;
      }
      _dcLoadFn = null;
    },
  };

  window.DispatchCalendarPage = DispatchCalendarPage;
})();
