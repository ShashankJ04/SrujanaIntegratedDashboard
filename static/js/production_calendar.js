/**
 * Production Calendar — standalone SuperGrid view for the production schedule.
 * Separate from dispatch_calendar.js to keep concerns clear.
 */
(function () {
  'use strict';

  const PART_NO = 'Part No';
  const PLANNED_QTY = 'Planned Qty';
  const BALANCE_PRODUCTION = 'Balance Qty';
  const PRODUCED_QTY = 'Produced Qty';
  const COMPLETION_PCT = '% Completion';
  const OPENING_STOCK = 'Opening Stock';
  const ESTIMATED_TIME = 'Estimated Time';
  const WORK_HOURS_PER_DAY = 6;
  const SG_LAYOUT_KEY = 'production_calendar_v7';
  const DEFAULT_ENDPOINT = '/api/production-calendar';

  let _sg = null;
  let _tipEl = null;
  let _tipHideTimer = null;
  let _dayTipEl = null;
  let _dayTipHideTimer = null;
  let _lastPayload = null;
  let _weekFilter = 'full';
  let _calScope = 'week';
  let _legendFilter = '';
  let _showCompleted = false;
  let _loadFn = null;

  // ── Utility helpers ──────────────────────────────────────────────────

  function normalizePartKey(v) {
    return String(v || '').trim().toLowerCase();
  }

  function partNoFromRow(row) {
    if (!row || typeof row !== 'object') return '';
    const prefer = ['Part No', 'part no', 'CO_PARTNO', 'CO_partNo', 'partno', 'PARTNO'];
    for (const k of prefer) {
      if (Object.prototype.hasOwnProperty.call(row, k)) {
        const v = row[k];
        if (v != null && v !== '') return normalizePartKey(v);
      }
    }
    for (const key of Object.keys(row)) {
      if (key === '_pcRowMeta') continue;
      if (/^part\s*no$/i.test(String(key).trim())) return normalizePartKey(row[key]);
    }
    return '';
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
    try { return n.toLocaleString('en-IN', { maximumFractionDigits: 4 }); }
    catch { return String(v); }
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ── Dispatch / PDD lookup ────────────────────────────────────────────

  function partDayDispatchCell(payload, pk, dayStr) {
    const mapRoot = payload && payload.partDayDispatch;
    if (!mapRoot || pk == null || pk === '') return null;
    let byPart = mapRoot[pk];
    if (!byPart) {
      for (const k of Object.keys(mapRoot)) {
        if (k.toLowerCase() === String(pk).toLowerCase()) { byPart = mapRoot[k]; break; }
      }
    }
    return byPart ? (byPart[dayStr] || null) : null;
  }

  // ── Week filtering ───────────────────────────────────────────────────

  function startOfWeekMonday(d) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x;
  }

  function weekRangeContaining(d) {
    const mon = startOfWeekMonday(d);
    return { start: mon, end: new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6) };
  }

  function nextWeekRange() {
    const mon = startOfWeekMonday(new Date());
    mon.setDate(mon.getDate() + 7);
    return weekRangeContaining(mon);
  }

  function noonTs(y, m, d) { return new Date(y, m - 1, d, 12, 0, 0, 0).getTime(); }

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

  function dayNumbersInWeek(weekFilter, year, month, daysInMonth) {
    if (String(weekFilter).startsWith('d')) {
      const n = parseInt(String(weekFilter).slice(1), 10);
      return n >= 1 && n <= daysInMonth ? new Set([n]) : new Set();
    }
    if (String(weekFilter).startsWith('w')) {
      const hit = weeksOfMonth(year, month, daysInMonth).find((w) => w.id === weekFilter);
      return new Set(hit ? hit.days : []);
    }
    let range;
    if (weekFilter === 'this_week') range = weekRangeContaining(new Date());
    else if (weekFilter === 'next_week') range = nextWeekRange();
    else return new Set();
    const s = noonTs(range.start.getFullYear(), range.start.getMonth() + 1, range.start.getDate());
    const e = noonTs(range.end.getFullYear(), range.end.getMonth() + 1, range.end.getDate());
    const set = new Set();
    for (let d = 1; d <= daysInMonth; d++) { const t = noonTs(year, month, d); if (t >= s && t <= e) set.add(d); }
    return set;
  }

  function filterColumnNames(names, payload, weekFilter) {
    const dim = payload.daysInMonth || 31;
    const daySet = weekFilter === 'full' ? null : dayNumbersInWeek(weekFilter, payload.year, payload.month, dim);
    return names.filter((name) => {
      const d = parseDayCol(name);
      if (d === null) return true;
      if (weekFilter === 'full') return true;
      if (d > dim) return false;
      return daySet && daySet.has(d);
    });
  }

  // ── Legend / status helpers ──────────────────────────────────────────

  const QTY_EPS = 1e-4;

  function rowMatchesLegend(row, meta, legendFilter, payload) {
    if (meta && meta.isGrandTotal) return true;
    if (!meta) return false;

    const columns = (payload && payload.columns) || [];
    const hasPending = columns.some((col) => {
      const dayNum = parseDayCol(col);
      return dayNum !== null && toNum(row[col]) > QTY_EPS;
    });

    if (!hasPending && !_showCompleted) return false;

    if (!legendFilter) return true;
    for (const col of columns) {
      const dayNum = parseDayCol(col);
      if (dayNum === null || toNum(row[col]) <= QTY_EPS) continue;
      const st = partRowProductionStatus(row, dayNum, payload, row[col]);
      if (dayStatusMatchesLegend(st, legendFilter)) return true;
    }
    return false;
  }

  function dayStatusMatchesLegend(status, legendFilter) {
    if (!legendFilter) return true;
    if (!status) return false;
    return status === legendFilter;
  }

  function partRowProductionStatus(row, dayNum, payload, raw) {
    const val = toNum(raw);
    if (val <= QTY_EPS) return '';
    const now = new Date();
    const year = payload.year;
    const month = payload.month;
    if (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1)) return 'overdue';
    if (year === now.getFullYear() && month === now.getMonth() + 1 && dayNum < now.getDate()) return 'overdue';
    return 'pending';
  }

  function productionStatusClass(status) {
    if (status === 'pending') return 'ti-dc-cell--short';
    if (status === 'overdue') return 'ti-dc-cell--partial';
    return '';
  }

  // ── Legend UI ────────────────────────────────────────────────────────

  function syncLegendUi() {
    document.querySelectorAll('#section-production-calendar [data-dc-legend-filter]').forEach((el) => {
      const key = el.getAttribute('data-dc-legend-filter') || '';
      el.classList.toggle('is-active', key === _legendFilter);
      el.setAttribute('aria-pressed', key === _legendFilter ? 'true' : 'false');
    });
  }

  function bindLegendFilter(root) {
    document.querySelectorAll('#section-production-calendar [data-dc-legend-filter]').forEach((el) => {
      if (el.dataset.pcLegendBound === '1') return;
      el.dataset.pcLegendBound = '1';
      el.addEventListener('click', () => {
        const key = el.getAttribute('data-dc-legend-filter') || '';
        _legendFilter = _legendFilter === key ? '' : key;
        syncLegendUi();
        if (_lastPayload && root) renderCalendar(root, _lastPayload);
      });
    });

    const completedBoxes = [
      document.getElementById('pc-show-completed'),
      document.getElementById('pc-show-completed-phone'),
    ].filter(Boolean);
    completedBoxes.forEach((cb) => {
      if (cb.dataset.pcBound === '1') return;
      cb.dataset.pcBound = '1';
      cb.checked = _showCompleted;
      cb.addEventListener('change', () => {
        _showCompleted = cb.checked;
        completedBoxes.forEach((other) => {
          if (other !== cb) other.checked = _showCompleted;
        });
        if (_lastPayload && root) renderCalendar(root, _lastPayload);
      });
    });

    syncLegendUi();
  }

  // ── Grid lifecycle ──────────────────────────────────────────────────

  function destroyGrid() {
    if (_sg && typeof _sg.destroy === 'function') { try { _sg.destroy(); } catch {} }
    _sg = null;
  }

  function setLoading(root, on) {
    const list = document.getElementById('calPhoneList');
    if (phoneTips() && list) {
      if (on) {
        if (root) root.hidden = true;
        list.hidden = false;
        list.innerHTML = '<div class="m-list-empty">Loading…</div>';
        return;
      }
      return;
    }
    if (!root) return;
    if (on) {
      destroyGrid();
      root.innerHTML = '<div class="ti-dc-loading"><div class="ti-spinner"></div><span>Loading…</span></div>';
      return;
    }
    const el = root.querySelector('.ti-dc-loading');
    if (el) el.remove();
  }

  function decorateGrandTotal(root) {
    if (!root) return;
    const table = root.querySelector('.sg-table.ti-dc-sg-table');
    if (!table) return;
    const headTh = table.querySelector('thead th');
    if (headTh) root.style.setProperty('--ti-dc-head-h', `${Math.round(headTh.getBoundingClientRect().height)}px`);
    table.querySelectorAll('tbody tr.ti-dc-grand-total-row, tbody tr.sg-sticky-top-row').forEach((tr) => {
      tr.classList.remove('ti-dc-grand-total-row', 'sg-sticky-top-row');
    });
    const stRows = Array.from(table.querySelectorAll('tbody tr[data-sg-sticky-top="1"]'));
    for (const tr of stRows) {
      tr.classList.add('ti-dc-grand-total-row', 'sg-sticky-top-row');
      const top = getComputedStyle(root).getPropertyValue('--ti-dc-head-h').trim() || '42px';
      tr.querySelectorAll('td').forEach((td) => { td.style.top = top; });
      break;
    }
  }

  let gridObserver = null;

  function ensureGridEnhancements(root) {
    if (!root || root.dataset.pcGridEnhanceBound === '1') return;
    root.dataset.pcGridEnhanceBound = '1';
    if (gridObserver) gridObserver.disconnect();
    gridObserver = new MutationObserver(() => decorateGrandTotal(root));
    gridObserver.observe(root, { childList: true, subtree: true });
  }

  // ── Day non-zero counts (for Grand Total label) ─────────────────────

  function buildDayNonZeroCounts(rows) {
    const out = {};
    for (const row of (rows || [])) {
      if (!row || (row._pcRowMeta && row._pcRowMeta.isGrandTotal)) continue;
      for (const key of Object.keys(row)) {
        const dayNum = parseDayCol(key);
        if (dayNum !== null && toNum(row[key]) > 0) out[String(dayNum)] = (out[String(dayNum)] || 0) + 1;
      }
    }
    return out;
  }

  const FIXED_COLUMN_ORDER = [
    PART_NO,
    BALANCE_PRODUCTION,
    PRODUCED_QTY,
    COMPLETION_PCT,
    ESTIMATED_TIME,
  ];

  function sortProductionColumnNames(names) {
    const fixed = [];
    const days = [];
    for (const name of names) {
      if (parseDayCol(name) !== null) days.push(name);
      else fixed.push(name);
    }
    const rank = (n) => {
      const i = FIXED_COLUMN_ORDER.indexOf(n);
      return i === -1 ? 999 : i;
    };
    fixed.sort((a, b) => rank(a) - rank(b));
    days.sort((a, b) => parseDayCol(a) - parseDayCol(b));
    return fixed.concat(days);
  }

  // ── Column builders ─────────────────────────────────────────────────

  function buildColumns(payload, weekFilter) {
    const daysInMonth = payload.daysInMonth || 31;
    const names = sortProductionColumnNames(
      filterColumnNames(payload.columns || [], payload, weekFilter)
    );
    const rowsWithMeta = (payload.rows || []).map((r, i) => ({
      ...r,
      _pcRowMeta: (payload.rowMeta || [])[i] || null,
    }));
    const dayNonZeroCounts = buildDayNonZeroCounts(rowsWithMeta);

    return names.map((name) => {
      const dayNum = parseDayCol(name);
      const col = { key: name, label: name, sortable: true };

      if (dayNum !== null) {
        col.width = weekFilter === 'full' ? 132 : 96;
        col.className = (raw, row) => {
          const meta = row._pcRowMeta;
          const parts = [];
          if (dayNum > daysInMonth) parts.push('ti-dc-cell--out');
          if (meta && meta.isGrandTotal) return parts.join(' ');
          const st = partRowProductionStatus(row, dayNum, payload, raw);
          const cls = productionStatusClass(st);
          if (cls) parts.push(cls);
          if (st && _legendFilter && !dayStatusMatchesLegend(st, _legendFilter)) parts.push('ti-dc-cell--legend-hidden');
          return parts.join(' ');
        };
        col.format = (raw, row) => {
          const meta = row._pcRowMeta;
          const pk = partNoFromRow(row);
          if (meta && meta.isGrandTotal) {
            const cnt = dayNonZeroCounts[String(dayNum)] || 0;
            const text = raw != null && raw !== '' ? fmtNum(raw) : '';
            return '<span class="ti-dc-day-cell ti-dc-day-cell--grand-total" data-pc-grand-total="1" data-pc-day="' + dayNum + '">' + text + ' (' + fmtNum(cnt) + ')</span>';
          }
          if (!pk) return raw != null && raw !== '' ? fmtNum(raw) : '';
          // Show actual produced qty when cell is empty and Show Completed is on
          if ((raw == null || raw === '' || toNum(raw) <= QTY_EPS) && _showCompleted && pk) {
            const daily = partDailyProductionMap(payload, pk);
            const dayProd = daily ? toNum(daily[String(dayNum)]) : 0;
            if (dayProd > 0) {
              return '<span class="ti-dc-day-cell ti-dc-day-cell--completed" data-pc-part="' + escapeHtml(pk) + '" data-pc-day="' + dayNum + '">' + fmtNum(dayProd) + '</span>';
            }
            return '';
          }
          const text = raw != null && raw !== '' ? fmtNum(raw) : '';
          const st = partRowProductionStatus(row, dayNum, payload, raw);
          if (st && _legendFilter && !dayStatusMatchesLegend(st, _legendFilter)) return '';
          return '<span class="ti-dc-day-cell" data-pc-part="' + escapeHtml(pk) + '" data-pc-day="' + dayNum + '">' + text + '</span>';
        };

      } else if (/^part\s*no$/i.test(String(name).trim())) {
        col.width = 220;
        col.format = (raw, row) => {
          const text = escapeHtml(String(raw ?? ''));
          const meta = row._pcRowMeta;
          const info = meta && meta.partInfo;
          if (!info || (meta && meta.isGrandTotal)) return text;
          return '<span class="ti-pc-part-pill" data-pc-lead-time="' + escapeHtml(String(info.leadTime ?? ''))
            + '" data-pc-operations="' + escapeHtml(String(info.noOfOperations ?? ''))
            + '" data-pc-tools="' + escapeHtml(String(info.tools ?? ''))
            + '" data-pc-spm="' + escapeHtml(String(info.spm ?? ''))
            + '" data-pc-cavity="' + escapeHtml(String(info.cavity ?? ''))
            + '">' + text + '</span>';
        };

      } else if (name === BALANCE_PRODUCTION) {
        col.label = PLANNED_QTY;
        col.width = 160;
        col.align = 'right';
        col.format = (raw) => (raw != null && raw !== '' && toNum(raw) !== 0 ? fmtNum(raw) : '');

      } else if (name === PRODUCED_QTY) {
        col.width = 140;
        col.align = 'right';
        col.format = (raw) => (raw != null && raw !== '' && toNum(raw) !== 0 ? fmtNum(raw) : '');

      } else if (name === COMPLETION_PCT) {
        col.width = 120;
        col.align = 'right';
        col.format = (raw) => {
          if (raw == null || raw === '') return '—';
          const n = Number(raw);
          if (!Number.isFinite(n)) return '—';
          return n.toFixed(1) + '%';
        };

      } else if (name === OPENING_STOCK) {
        col.width = 140;
        col.align = 'right';
        col.format = (raw) => (raw != null && raw !== '' && toNum(raw) !== 0 ? fmtNum(raw) : '');

      } else if (name === ESTIMATED_TIME) {
        col.width = 140;
        col.format = (raw) => {
          if (raw == null || raw === '') return '—';
          const n = Number(raw);
          if (!Number.isFinite(n)) return '—';
          if (n < 1 && n > 0) return (n * WORK_HOURS_PER_DAY).toFixed(1) + ' hrs';
          return n.toFixed(1) + ' days';
        };

      } else {
        col.format = (raw) => (raw != null && raw !== '' ? fmtNum(raw) : '');
      }

      return col;
    });
  }

  // ── Tooltips ────────────────────────────────────────────────────────

  function getTipEl() {
    if (!_tipEl || !document.body.contains(_tipEl)) {
      _tipEl = document.createElement('div');
      _tipEl.className = 'ti-dc-stock-tip';
      _tipEl.setAttribute('role', 'tooltip');
      _tipEl.hidden = true;
      document.body.appendChild(_tipEl);
    }
    return _tipEl;
  }

  function getDayTipEl() {
    if (!_dayTipEl || !document.body.contains(_dayTipEl)) {
      _dayTipEl = document.createElement('div');
      _dayTipEl.className = 'ti-dc-stock-tip ti-dc-day-dispatch-tip';
      _dayTipEl.setAttribute('role', 'tooltip');
      _dayTipEl.hidden = true;
      document.body.appendChild(_dayTipEl);
    }
    return _dayTipEl;
  }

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

  function positionTip(anchor, tip) {
    if (phoneTips()) {
      tip.hidden = false;
      attachTipClose(tip);
      return;
    }
    const pad = 10, gap = 10;
    tip.hidden = false;
    tip.style.visibility = 'hidden';
    tip.style.left = '0'; tip.style.top = '0';
    const tw = tip.offsetWidth || 280, th = tip.offsetHeight || 120;
    const r = anchor.getBoundingClientRect();
    let left = r.left + r.width / 2 - tw / 2;
    let top = r.bottom + gap;
    left = Math.max(pad, Math.min(left, window.innerWidth - tw - pad));
    if (top + th > window.innerHeight - pad) top = Math.max(pad, r.top - gap - th);
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
    tip.style.visibility = '';
  }

  function partDailyProductionMap(payload, pk) {
    const mapRoot = payload && payload.partDailyProduction;
    if (!mapRoot || pk == null || pk === '') return null;
    if (mapRoot[pk]) return mapRoot[pk];
    for (const k of Object.keys(mapRoot)) {
      if (k.toLowerCase() === String(pk).toLowerCase()) return mapRoot[k];
    }
    return null;
  }

  function productionScheduleDays(payload, pk) {
    const rows = payload && payload.rows;
    const columns = payload && payload.columns;
    if (!rows || !columns) return [];
    for (let i = 0; i < rows.length; i++) {
      if (partNoFromRow(rows[i]) !== pk) continue;
      const row = rows[i];
      const days = [];
      for (const col of columns) {
        const d = parseDayCol(col);
        if (d !== null && toNum(row[col]) > 0) days.push(d);
      }
      days.sort((a, b) => a - b);
      return days;
    }
    return [];
  }

  function previousProductionScheduleDay(scheduleDays, currentDay) {
    let prev = null;
    for (const d of scheduleDays) {
      if (d < currentDay) prev = d;
      else break;
    }
    return prev;
  }

  function producedQtyForScheduleWindow(payload, pk, currentDay) {
    const current = parseInt(String(currentDay), 10);
    if (!Number.isFinite(current) || current < 1) return 0;
    const scheduleDays = productionScheduleDays(payload, pk);
    const prev = previousProductionScheduleDay(scheduleDays, current);
    const startDay = prev != null ? prev + 1 : 1;
    const daily = partDailyProductionMap(payload, pk);
    if (!daily || startDay > current) return 0;
    let sum = 0;
    for (let d = startDay; d <= current; d++) sum += toNum(daily[String(d)]);
    return sum;
  }

  function partRowDayScheduleQty(payload, pk, dayNum) {
    const rows = payload && payload.rows;
    if (!rows || dayNum == null) return 0;
    const col = 'day ' + dayNum;
    for (let i = 0; i < rows.length; i++) {
      if (partNoFromRow(rows[i]) === pk) return toNum(rows[i][col]);
    }
    return 0;
  }

  function cumulativeProductionRequired(payload, pk, throughDay) {
    const current = parseInt(String(throughDay), 10);
    if (!Number.isFinite(current) || current < 1) return 0;
    const scheduleDays = productionScheduleDays(payload, pk);
    let sum = 0;
    for (const d of scheduleDays) {
      if (d <= current) sum += partRowDayScheduleQty(payload, pk, d);
    }
    return sum;
  }

  function cumulativeProductionProduced(payload, pk, throughDay) {
    const current = parseInt(String(throughDay), 10);
    if (!Number.isFinite(current) || current < 1) return 0;
    const daily = partDailyProductionMap(payload, pk);
    if (!daily) return 0;
    let sum = 0;
    for (let d = 1; d <= current; d++) sum += toNum(daily[String(d)]);
    return sum;
  }

  function cumProdReqForDay(payload, pk, currentDay) {
    const current = parseInt(String(currentDay), 10);
    if (!Number.isFinite(current) || current < 1) return 0;
    const cumReq = cumulativeProductionRequired(payload, pk, current);
    const cumProduced = cumulativeProductionProduced(payload, pk, current);
    return cumReq - cumProduced;
  }

  function prodBalToDate(payload, pk, currentDay) {
    return cumProdReqForDay(payload, pk, currentDay);
  }

  function buildDayTipHtml(pk, dayStr, payload) {
    let conVal = 0, rmName = 'N/A', rmAvailable = 0;
    let originalScheduled = 0;
    if (payload.rows && payload.rowMeta) {
      for (let i = 0; i < payload.rows.length; i++) {
        if (partNoFromRow(payload.rows[i]) === pk) {
          const meta = payload.rowMeta[i];
          if (meta && meta.partInfo) {
            conVal = toNum(meta.partInfo.conVal);
            rmName = meta.partInfo.rmName || 'N/A';
            rmAvailable = toNum(meta.partInfo.rmAvailable);
          }
          if (meta && meta.originalScheduled) {
            originalScheduled = toNum(meta.originalScheduled[String(dayStr)]);
          }
          break;
        }
      }
    }
    const producedToDate = cumulativeProductionProduced(payload, pk, dayStr);
    const daily = partDailyProductionMap(payload, pk);
    const totalProduced = daily ? Object.values(daily).reduce((s, v) => s + toNum(v), 0) : 0;

    const rmRequired = conVal > 0 && originalScheduled > 0 ? fmtNum(Math.max(0, originalScheduled / conVal)) : '0';
    return (
      '<div class="ti-dc-stock-tip-inner">' +
      '<div class="ti-dc-stock-tip-head">Production Details</div>' +
      '<div class="ti-dc-stock-tip-rows">' +
      (originalScheduled > 0 ? '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Dispatch Scheduled Qty</span><strong class="ti-dc-stock-tip-val">' + fmtNum(originalScheduled) + '</strong></div>' : '') +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Produced (Month)</span><strong class="ti-dc-stock-tip-val">' + fmtNum(totalProduced) + '</strong></div>' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">RM</span><strong class="ti-dc-stock-tip-val">' + escapeHtml(rmName) + '</strong></div>' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">RM Required</span><strong class="ti-dc-stock-tip-val">' + rmRequired + '</strong></div>' +
      '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Total RM Available</span><strong class="ti-dc-stock-tip-val">' + fmtNum(rmAvailable) + '</strong></div>' +
      '</div></div>'
    );
  }

  function ensureDayTooltip(root) {
    if (!root || root.dataset.pcDayTipBound === '1') return;
    root.dataset.pcDayTipBound = '1';
    const tip = getDayTipEl();
    let hoverCell = null;

    function hideSoon() {
      if (_dayTipHideTimer) clearTimeout(_dayTipHideTimer);
      _dayTipHideTimer = setTimeout(() => { tip.hidden = true; tip.innerHTML = ''; hoverCell = null; }, 120);
    }

    root.addEventListener('mouseover', (e) => {
      if (phoneTips()) return;
      const cell = e.target.closest && e.target.closest('.ti-dc-day-cell');
      if (!cell || !root.contains(cell) || hoverCell === cell) return;
      hoverCell = cell;
      if (_dayTipHideTimer) clearTimeout(_dayTipHideTimer);
      const dayStr = cell.dataset.pcDay;
      const payload = _lastPayload;
      if (!payload || dayStr == null) return;
      if (cell.dataset.pcGrandTotal === '1') {
        tip.innerHTML = '';
        return;
      }
      const pk = cell.dataset.pcPart;
      if (!pk) return;
      tip.innerHTML = buildDayTipHtml(pk, dayStr, payload);
      tip.hidden = false;
      const stockTip = getTipEl();
      if (stockTip) stockTip.hidden = true;
      requestAnimationFrame(() => positionTip(cell, tip));
    }, false);

    root.addEventListener('mouseout', (e) => {
      if (phoneTips()) return;
      const from = e.target.closest && e.target.closest('.ti-dc-day-cell');
      if (!from || !root.contains(from)) return;
      if (e.relatedTarget && from.contains(e.relatedTarget)) return;
      hoverCell = null;
      hideSoon();
    }, false);

    root.addEventListener('mousemove', (e) => {
      if (phoneTips()) return;
      const cell = e.target.closest && e.target.closest('.ti-dc-day-cell');
      if (!cell || tip.hidden) return;
      requestAnimationFrame(() => positionTip(cell, tip));
    }, false);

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
      const dayStr = cell.dataset.pcDay;
      const payload = _lastPayload;
      if (!payload || dayStr == null || cell.dataset.pcGrandTotal === '1') return;
      const pk = cell.dataset.pcPart;
      if (!pk) return;
      tip.innerHTML = buildDayTipHtml(pk, dayStr, payload);
      hoverCell = cell;
      tip.hidden = false;
      const stockTip = getTipEl();
      if (stockTip) stockTip.hidden = true;
      positionTip(cell, tip);
    });
  }

  function ensureStockTooltip(root) {
    if (!root || root.dataset.pcStockTipBound === '1') return;
    root.dataset.pcStockTipBound = '1';
    const tip = getTipEl();
    let hoverPill = null;

    function hideSoon() {
      if (_tipHideTimer) clearTimeout(_tipHideTimer);
      _tipHideTimer = setTimeout(() => { tip.hidden = true; tip.innerHTML = ''; hoverPill = null; }, 120);
    }

    function showTip(pill) {
      if (!pill || hoverPill === pill) return;
      hoverPill = pill;
      if (_tipHideTimer) clearTimeout(_tipHideTimer);
      if (_dayTipEl && document.body.contains(_dayTipEl)) _dayTipEl.hidden = true;

      if (pill.classList.contains('ti-pc-part-pill')) {
        tip.innerHTML =
          '<div class="ti-dc-stock-tip-inner"><div class="ti-dc-stock-tip-head">Part details</div><div class="ti-dc-stock-tip-rows">' +
          '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Lead Time</span><strong class="ti-dc-stock-tip-val">' + escapeHtml(pill.dataset.pcLeadTime || '-') + '</strong></div>' +
          '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">No of Operations</span><strong class="ti-dc-stock-tip-val">' + escapeHtml(pill.dataset.pcOperations || '-') + '</strong></div>' +
          '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Tool(s)</span><strong class="ti-dc-stock-tip-val ti-dc-stock-tip-val--wrap">' + escapeHtml(pill.dataset.pcTools || '-') + '</strong></div>' +
          '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">SPM</span><strong class="ti-dc-stock-tip-val">' + escapeHtml(pill.dataset.pcSpm || '-') + '</strong></div>' +
          '<div class="ti-dc-stock-tip-row"><span class="ti-dc-stock-tip-label">Cavity</span><strong class="ti-dc-stock-tip-val">' + escapeHtml(pill.dataset.pcCavity || '-') + '</strong></div>' +
          '</div></div>';
      } else {
        return;
      }
      tip.hidden = false;
      requestAnimationFrame(() => positionTip(pill, tip));
    }

    root.addEventListener('mouseover', (e) => {
      if (phoneTips()) return;
      const pill = e.target.closest && e.target.closest('.ti-pc-part-pill');
      if (pill && root.contains(pill)) showTip(pill);
    }, false);
    root.addEventListener('mouseout', (e) => {
      if (phoneTips()) return;
      const from = e.target.closest && e.target.closest('.ti-pc-part-pill');
      if (!from || !root.contains(from)) return;
      if (e.relatedTarget && from.contains(e.relatedTarget)) return;
      hoverPill = null;
      hideSoon();
    }, false);
    root.addEventListener('mousemove', (e) => {
      if (phoneTips()) return;
      const pill = e.target.closest && e.target.closest('.ti-pc-part-pill');
      if (pill && !tip.hidden) requestAnimationFrame(() => positionTip(pill, tip));
    }, false);
    root.addEventListener('click', (e) => {
      if (!phoneTips()) return;
      const pill = e.target.closest && e.target.closest('.ti-pc-part-pill');
      if (!pill || !root.contains(pill)) return;
      e.stopPropagation();
      if (hoverPill === pill && !tip.hidden) {
        tip.hidden = true;
        hoverPill = null;
        return;
      }
      hoverPill = null;
      showTip(pill);
    });
  }

  // ── Grid render ─────────────────────────────────────────────────────

  function renderGrid(root, payload, weekFilter) {
    if (typeof SuperGrid === 'undefined' || typeof SuperGrid.create !== 'function') {
      root.innerHTML = '<div class="ti-dc-error">SuperGrid not loaded.</div>';
      return;
    }

    const countEl = document.getElementById('dispatch-calendar-count');
    const searchEl = document.getElementById('dispatch-calendar-search');

    destroyGrid();
    root.innerHTML = '';

    const allRows = (payload.rows || []).map((r, i) => ({
      ...r,
      _pcRowMeta: (payload.rowMeta || [])[i] || null,
      __sgStickyTop: Boolean((payload.rowMeta || [])[i] && (payload.rowMeta || [])[i].isGrandTotal),
    }));
    const rows = allRows.filter((r) =>
      rowMatchesLegend(r, r._pcRowMeta, _legendFilter, payload)
    );

    _sg = SuperGrid.create(root, {
      columns: buildColumns(payload, weekFilter),
      rows,
      options: {
        search: true,
        countLabel: 'rows',
        emptyText: 'No production rows for this month',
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
    if (tbl) tbl.classList.add('ti-dc-sg-table', 'ti-excel-table', 'ti-excel-table--original');
    root.classList.add('ti-dc-excel-host');
    ensureGridEnhancements(root);
    decorateGrandTotal(root);

    if (searchEl && searchEl.value) searchEl.dispatchEvent(new Event('input', { bubbles: true }));
    ensureDayTooltip(root);
  }

  // ── Data fetch + KPI ────────────────────────────────────────────────

  let _viewMonth = null;
  let _viewYear = null;
  let _focusDay = null;
  let _phoneSort = 'due';

  function activePeriod() {
    if (_viewMonth && _viewYear) return { month: _viewMonth, year: _viewYear };
    const now = new Date();
    return { month: now.getMonth() + 1, year: now.getFullYear() };
  }

  async function fetchPayload() {
    const period = activePeriod();
    const params = new URLSearchParams();
    params.set('month', String(period.month));
    params.set('year', String(period.year));
    const res = await fetch(`${DEFAULT_ENDPOINT}?${params.toString()}`, { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || 'Failed to load Production Calendar');
    return data;
  }

  function updateSubtitle(el, payload) {
    if (!el || !payload) return;
    const names = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const mo = payload.month;
    el.textContent = (mo >= 1 && mo <= 12 ? names[mo - 1] : String(mo)) + ' ' + payload.year;
    const pick = document.getElementById('calPickDate');
    if (pick && mo >= 1 && mo <= 12) pick.textContent = `${names[mo - 1].slice(0, 3)} ${payload.year}`;
  }

  function syncWeekSelect() {
    const sel = document.getElementById('dispatch-calendar-week');
    if (sel && [...sel.options].some((o) => o.value === _weekFilter) && sel.value !== _weekFilter) {
      sel.value = _weekFilter;
    }
  }

  function updateProductionKpi(payload) {
    const plannedEl = document.getElementById('dc-kpi-dispatch-total-so');
    const producedEl = document.getElementById('dc-kpi-dispatch-qty');
    const pctEl = document.getElementById('dc-kpi-dispatch-pct');
    const balanceEl = document.getElementById('dc-kpi-production-balance');
    if (!plannedEl || typeof window.Hub === 'undefined' || !window.Hub.utils) return;

    const kpi = payload && payload.productionKpi;
    const fmt = window.Hub.utils.formatIndian;
    if (kpi) {
      const planned = Number(kpi.planned) || 0;
      const produced = Number(kpi.produced) || 0;
      const balance = Number(kpi.balance) || 0;
      const pct = planned > 0 ? (produced / planned) * 100 : 0;
      plannedEl.textContent = fmt(planned);
      if (producedEl) producedEl.textContent = fmt(produced);
      if (pctEl) pctEl.textContent = (Number.isFinite(pct) ? pct.toFixed(1) : '0') + '%';
      if (balanceEl) balanceEl.textContent = fmt(balance);
      return;
    }

    const rows = payload && payload.rows;
    const rowMeta = payload && payload.rowMeta;
    if (!rows || !rowMeta) return;
    for (let i = 0; i < rows.length; i++) {
      if (rowMeta[i] && rowMeta[i].isGrandTotal) {
        const row = rows[i];
        const planned = toNum(row[PLANNED_QTY]);
        const produced = toNum(row[PRODUCED_QTY]);
        const balance = planned - produced;
        const pct = planned > 0 ? (produced / planned) * 100 : 0;
        plannedEl.textContent = fmt(planned);
        if (producedEl) producedEl.textContent = fmt(produced);
        if (pctEl) pctEl.textContent = (Number.isFinite(pct) ? pct.toFixed(1) : '0') + '%';
        if (balanceEl) balanceEl.textContent = fmt(balance);
        break;
      }
    }
  }

  // ── Public API ──────────────────────────────────────────────────────

  let _weekTouched = false;

  function partLabelFromRow(row) {
    if (!row || typeof row !== 'object') return '';
    const prefer = ['Part No', 'part no', 'CO_PARTNO', 'CO_partNo', 'partno', 'PARTNO'];
    for (const k of prefer) {
      if (Object.prototype.hasOwnProperty.call(row, k) && row[k] != null && row[k] !== '') return String(row[k]);
    }
    for (const key of Object.keys(row)) {
      if (/^part\s*no$/i.test(String(key).trim())) return String(row[key] ?? '');
    }
    return '';
  }

  function dayRaw(row, dayNum) {
    if (!row) return null;
    for (const key of Object.keys(row)) {
      if (parseDayCol(key) === dayNum) return row[key];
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
    const set = dayNumbersInWeek(weekFilter, payload.year, payload.month, dim);
    return set ? Array.from(set).sort((a, b) => a - b) : [];
  }

  function weekdayLetter(year, month, day) {
    const names = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
    return names[new Date(year, (month || 1) - 1, day).getDay()] || '';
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

  const PC_RANK = { overdue: 3, pending: 2, completed: 1 };
  const PC_LABEL = { overdue: 'Overdue', pending: 'Pending', completed: 'Done' };

  function ensurePhoneWeek(payload) {
    if (!phoneTips() || !payload) return;
    const dim = payload.daysInMonth || 31;
    const now = new Date();
    const today = now.getFullYear() === Number(payload.year) && now.getMonth() + 1 === Number(payload.month)
      ? Math.min(dim, now.getDate())
      : 1;
    if (_calScope === 'month') {
      _weekFilter = 'full';
      return;
    }
    if (_calScope === 'week') {
      const weeks = weeksOfMonth(payload.year, payload.month, dim);
      _weekFilter = String(_weekFilter).startsWith('w') && weeks.some((w) => w.id === _weekFilter)
        ? _weekFilter
        : weekIdForDay(payload.year, payload.month, dim, today);
      return;
    }
    const picked = String(_weekFilter).startsWith('d') ? parseInt(String(_weekFilter).slice(1), 10) : today;
    const day = picked >= 1 && picked <= dim ? picked : today;
    _weekFilter = `d${day}`;
  }

  function paintScope() {
    document.querySelectorAll('#section-production-calendar #calScope [data-cal-scope]').forEach((btn) => {
      const on = btn.getAttribute('data-cal-scope') === _calScope;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function paintWeekChips(payload) {
    const section = document.getElementById('section-production-calendar');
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
    const key = `${_calScope}-${y}-${mo}-${_weekFilter}`;
    if (strip.dataset.monthKey === key) return;
    strip.dataset.monthKey = key;
    strip.innerHTML = '';

    if (_calScope === 'week') {
      const weeks = weeksOfMonth(y, mo, dim);
      const idx = Math.max(0, weeks.findIndex((w) => w.id === _weekFilter));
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
      const day = String(_weekFilter).startsWith('d')
        ? parseInt(String(_weekFilter).slice(1), 10)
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
          const cur = Math.max(0, weeks.findIndex((w) => w.id === _weekFilter));
          const nextIdx = cur + Number(nav.getAttribute('data-cal-week-nav') || 0);
          if (nextIdx < 0 || nextIdx >= weeks.length) return;
          _weekTouched = true;
          _weekFilter = weeks[nextIdx].id;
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
    const rank = { overdue: 3, pending: 2, completed: 1 };
    const rows = payload.rows || [];
    const metas = payload.rowMeta || [];
    for (let d = 1; d <= dim; d++) {
      let best = '';
      let bestRank = 0;
      for (let i = 0; i < rows.length; i++) {
        const meta = metas[i];
        if (meta && meta.isGrandTotal) continue;
        const row = { ...rows[i], _pcRowMeta: meta };
        const view = productionDayView(row, d, payload);
        const st = view.status || '';
        const r = rank[st] || 0;
        if (r > bestRank) {
          bestRank = r;
          best = st;
        }
      }
      if (best) map[d] = best;
    }
    return map;
  }

  function toggleMonthPop() {
    const section = document.getElementById('section-production-calendar');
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
    const selected = String(_weekFilter).startsWith('d')
      ? parseInt(String(_weekFilter).slice(1), 10)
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
        _weekTouched = true;
        _weekFilter = `d${dayNum}`;
        pop.hidden = true;
        pop.innerHTML = '';
        const root = document.getElementById('dispatch-calendar-root');
        if (root && _lastPayload) renderCalendar(root, _lastPayload);
      });
    }
  }

  function paintSortMenu() {
    const section = document.getElementById('section-production-calendar');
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
    const section = document.getElementById('section-production-calendar');
    if (!section) return;
    const searchBtn = section.querySelector('#calSearchBtn');
    const sortMenu = section.querySelector('#calSortMenu');
    const scope = section.querySelector('#calScope');
    if (scope && scope.dataset.bound !== '1') {
      scope.dataset.bound = '1';
      scope.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-cal-scope]');
        if (!btn) return;
        _calScope = btn.getAttribute('data-cal-scope') || 'week';
        _weekTouched = true;
        const root = document.getElementById('dispatch-calendar-root');
        if (root && _lastPayload) renderCalendar(root, _lastPayload);
      });
    }
    if (searchBtn && searchBtn.dataset.bound !== '1') {
      searchBtn.dataset.bound = '1';
      searchBtn.addEventListener('click', () => {
        const open = !section.classList.contains('is-search-open');
        section.classList.toggle('is-search-open', open);
        searchBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) section.querySelector('#dispatch-calendar-search')?.focus();
      });
    }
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
  }

  function productionDayView(row, day, payload) {
    const raw = dayRaw(row, day);
    const st = partRowProductionStatus(row, day, payload, raw);
    if (st) return { status: st, qty: raw };
    if (_showCompleted) {
      const pk = partNoFromRow(row);
      const daily = partDailyProductionMap(payload, pk);
      const produced = daily ? toNum(daily[String(day)]) : 0;
      if (produced > QTY_EPS) return { status: 'completed', qty: produced };
    }
    return { status: '', qty: raw };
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

  function productionSlots(row, payload, days) {
    const slots = [];
    days.forEach((day) => {
      const view = productionDayView(row, day, payload);
      if (!view.status && toNum(view.qty) <= 0) return;
      if (view.status && _legendFilter && !dayStatusMatchesLegend(view.status, _legendFilter)) return;
      slots.push({ day, qty: toNum(view.qty), status: view.status || '' });
    });
    return slots;
  }

  function appendProdSlot(parent, slot, payload, pk, label, hint, hero) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = hero ? 'm-cal-next' : 'm-cal-slot';
    if (slot.status) btn.classList.add(`m-cal-day--${slot.status}`);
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
      openCalSheet(`${label} · ${duePhrase(payload, slot.day)}`, buildDayTipHtml(pk, String(slot.day), payload));
    });
    parent.appendChild(btn);
  }

  function renderPhoneList(list, payload) {
    const search = (document.getElementById('dispatch-calendar-search')?.value || '').trim().toLowerCase();
    const days = visibleDayNumbers(payload, _weekFilter);
    const allRows = (payload.rows || []).map((r, i) => ({
      ...r,
      _pcRowMeta: (payload.rowMeta || [])[i] || null,
    }));
    let rows = allRows.filter((r) => {
      if (r._pcRowMeta && r._pcRowMeta.isGrandTotal) return false;
      return rowMatchesLegend(r, r._pcRowMeta, _legendFilter, payload);
    });
    if (search) rows = rows.filter((r) => partLabelFromRow(r).toLowerCase().includes(search));
    rows = rows.filter((r) => productionSlots(r, payload, days).length);
    const countEl = document.getElementById('dispatch-calendar-count');
    if (countEl) countEl.textContent = rows.length ? `${rows.length} parts` : '';
    const scroll = list.scrollTop;
    list.innerHTML = '';
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'm-list-empty';
      const p = document.createElement('p');
      p.textContent = 'Nothing due in this view. Try another week, or clear filters.';
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'm-sheet-btn';
      clear.textContent = 'Clear filters';
      clear.addEventListener('click', () => {
        _legendFilter = '';
        const input = document.getElementById('dispatch-calendar-search');
        if (input) input.value = '';
        const cb = document.getElementById('pc-show-completed');
        syncLegendUi();
        const root = document.getElementById('dispatch-calendar-root');
        if (cb) cb.checked = _showCompleted;
        if (root && _lastPayload) renderCalendar(root, _lastPayload);
      });
      empty.appendChild(p);
      empty.appendChild(clear);
      list.appendChild(empty);
      return;
    }
    rows.sort((a, b) => {
      const sa = productionSlots(a, payload, days);
      const sb = productionSlots(b, payload, days);
      if (_phoneSort === 'part') {
        return partLabelFromRow(a).localeCompare(partLabelFromRow(b), undefined, { numeric: true });
      }
      if (_phoneSort === 'qty') {
        const qa = sa.reduce((n, s) => n + toNum(s.qty), 0);
        const qb = sb.reduce((n, s) => n + toNum(s.qty), 0);
        return qb - qa;
      }
      const rank = (slots) => {
        const open = slots.find((s) => s.status === 'overdue' || s.status === 'pending');
        return (open || slots[0] || {}).day || 99;
      };
      const da = rank(sa);
      const db = rank(sb);
      if (da !== db) return da - db;
      return partLabelFromRow(a).localeCompare(partLabelFromRow(b), undefined, { numeric: true });
    });
    rows.forEach((row) => {
      const pk = partNoFromRow(row);
      const label = partLabelFromRow(row) || pk || 'Part';
      const info = (row._pcRowMeta && row._pcRowMeta.partInfo) || {};
      const slots = productionSlots(row, payload, days);
      const next = slots.find((s) => s.status === 'overdue' || s.status === 'pending') || slots[0];
      const planned = row[PLANNED_QTY] != null ? row[PLANNED_QTY] : row[BALANCE_PRODUCTION];
      const article = document.createElement('article');
      article.className = 'm-tool-row m-cal-card';
      if (next && next.status) article.dataset.tone = next.status;
      const top = document.createElement('div');
      top.className = 'm-tool-row__top';
      const id = document.createElement('div');
      id.className = 'm-tool-row__id';
      id.textContent = label;
      top.appendChild(id);
      if (next && next.status) {
        const chip = document.createElement('span');
        chip.className = `m-cal-pct m-cal-status--${next.status}`;
        chip.textContent = PC_LABEL[next.status] || next.status;
        top.appendChild(chip);
      }
      article.appendChild(top);
      if (!next) {
        const clear = document.createElement('p');
        clear.className = 'm-cal-clear';
        clear.textContent = 'Nothing due in this view';
        article.appendChild(clear);
      } else {
        const hint = next.status === 'overdue' ? 'still to produce' : next.status === 'completed' ? 'produced' : 'to produce';
        appendProdSlot(article, next, payload, pk, label, hint, true);
        const rest = slots.filter((s) => s !== next);
        const shown = rest.slice(0, 3);
        const extra = rest.slice(3);
        shown.forEach((slot) => appendProdSlot(article, slot, payload, pk, label, '', false));
        if (extra.length) {
          const moreDays = document.createElement('div');
          moreDays.className = 'm-cal-extra';
          moreDays.hidden = true;
          extra.forEach((slot) => appendProdSlot(moreDays, slot, payload, pk, label, '', false));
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
      month.textContent = `Month ${fmtNum(planned) || '—'} planned · ${fmtNum(row[PRODUCED_QTY]) || '—'} produced`;
      article.appendChild(month);
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'm-cal-details';
      moreBtn.setAttribute('aria-expanded', 'false');
      moreBtn.textContent = 'Part & RM';
      const moreWrap = document.createElement('div');
      moreWrap.className = 'm-tool-more-wrap';
      const more = document.createElement('dl');
      more.className = 'm-tool-more';
      [
        ['Lead time', info.leadTime || '—'],
        ['Operations', info.noOfOperations || '—'],
        ['Tools', info.tools || '—'],
        ['SPM', info.spm || '—'],
        ['Cavity', info.cavity || '—'],
        ['RM', info.rmName || '—'],
        ['RM available', fmtNum(info.rmAvailable) || '—'],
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
        moreBtn.textContent = open ? 'Hide details' : 'Part & RM';
      });
      article.appendChild(moreBtn);
      article.appendChild(moreWrap);
      list.appendChild(article);
    });
    list.scrollTop = scroll;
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
    renderGrid(root, payload, desktopFilter);
  }

  const ProductionCalendarPage = {
    init() {
      const root = document.getElementById('dispatch-calendar-root');
      const subtitle = document.getElementById('dispatch-calendar-subtitle');
      const refreshBtn = document.getElementById('dispatch-calendar-refresh');
      if (!root) return;

      bindLegendFilter(root);
      ensureStockTooltip(root);
      ensureDayTooltip(root);

      const weekSel = document.getElementById('dispatch-calendar-week');
      if (weekSel && weekSel.dataset.pcWeekBound !== '1') {
        weekSel.dataset.pcWeekBound = '1';
        weekSel.value = _weekFilter;
        weekSel.addEventListener('change', () => {
          if (!weekSel.value || weekSel.value === _weekFilter) return;
          _weekTouched = true;
          _weekFilter = weekSel.value;
          syncWeekSelect();
          paintWeekChips();
          if (_lastPayload) renderCalendar(root, _lastPayload);
        });
      }
      document.querySelectorAll('#section-production-calendar [data-cal-week]').forEach((btn) => {
        if (btn.dataset.calWeekBound === '1') return;
        btn.dataset.calWeekBound = '1';
        btn.addEventListener('click', () => {
          const mode = btn.getAttribute('data-cal-week') || 'full';
          _weekTouched = true;
          _weekFilter = mode;
          syncWeekSelect();
          paintWeekChips();
          if (_lastPayload) renderCalendar(root, _lastPayload);
        });
      });
      const searchEl = document.getElementById('dispatch-calendar-search');
      if (searchEl && searchEl.dataset.pcPhoneSearch !== '1') {
        searchEl.dataset.pcPhoneSearch = '1';
        searchEl.addEventListener('input', () => {
          if (!phoneTips() || !_lastPayload) return;
          const list = document.getElementById('calPhoneList');
          if (list && !list.hidden) renderPhoneList(list, _lastPayload);
        });
      }
      bindCalSheet();
      if (window.matchMedia && !window.__pcPhoneMq) {
        window.__pcPhoneMq = true;
        const mq = window.matchMedia('(max-width: 768px)');
        const onMq = () => {
          const host = document.getElementById('dispatch-calendar-root');
          if (host && document.getElementById('section-production-calendar') && _lastPayload) {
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
          const payload = await fetchPayload();
          _lastPayload = payload;
          updateProductionKpi(payload);
          syncLegendUi();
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
      bindPhoneChrome(load);
      _loadFn = load;
      load();
    },
    refresh() {
      if (typeof _loadFn === 'function') _loadFn();
    },
    unmount() {
      if (gridObserver) {
        gridObserver.disconnect();
        gridObserver = null;
      }
      _loadFn = null;
    },
  };

  window.ProductionCalendarPage = ProductionCalendarPage;
})();
