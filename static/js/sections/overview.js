/* Overview section lifecycle. Markup stays in hub_overview.html.
   This is the only copy of the overview loader: the section partial has no inline script. */
(function () {
  let alive = false;
  let monthSel = null;
  let monthHandler = null;

  function unmount() {
    alive = false;
    if (typeof HubCharts !== 'undefined' && HubCharts.cancelOverview) HubCharts.cancelOverview();
    if (monthSel && monthHandler) monthSel.removeEventListener('change', monthHandler);
    monthSel = null;
    monthHandler = null;
  }

  // ── Formatting ──
  function formatCrores(qty) {
    const n = Number(qty) || 0;
    const cr = n / 10_000_000;
    if (!Number.isFinite(cr)) return '0';
    if (Math.abs(cr) >= 100) return cr.toFixed(1);
    if (Math.abs(cr) >= 10) return cr.toFixed(2);
    if (Math.abs(cr) >= 1) return cr.toFixed(2);
    return cr.toFixed(3);
  }

  function formatTons(kg) {
    const t = (Number(kg) || 0) / 1000;
    if (!Number.isFinite(t)) return '0';
    if (Math.abs(t) >= 100) return t.toFixed(1);
    if (Math.abs(t) >= 10) return t.toFixed(2);
    return t.toFixed(2);
  }

  function formatAsOnDate(isoDate) {
    const d = isoDate ? new Date(isoDate + 'T12:00:00') : new Date();
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yy = String(d.getFullYear()).slice(-2);
    return `As on ${dd}-${mm}-${yy}`;
  }

  function setOverviewText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function setBar(id, pct, hueScale) {
    const bar = document.getElementById(id);
    if (!bar) return;
    bar.style.width = Math.min(100, Math.max(0, pct)) + '%';
    bar.style.setProperty('--monitor-hue', Math.round((Math.min(100, hueScale) / 100) * 120));
  }

  const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  /** Financial-year months Apr→Mar (same order as Yearly Production). */
  function buildFyMonthOptions(refDate) {
    const d = refDate || new Date();
    const calMonth = d.getMonth() + 1;
    const calYear = d.getFullYear();
    const fyStart = calMonth >= 4 ? calYear : calYear - 1;
    const order = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3];
    return order.map((mn) => {
      const yr = mn >= 4 ? fyStart : fyStart + 1;
      return {
        value: `${yr}-${String(mn).padStart(2, '0')}`,
        label: `${MONTH_SHORT[mn - 1]} ${yr}`,
        month: mn,
        year: yr,
      };
    });
  }

  function parsePeriodValue(value) {
    const m = String(value || '').match(/^(\d{4})-(\d{2})$/);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    if (!year || month < 1 || month > 12) return null;
    return { year, month };
  }

  function getOverviewKpiPeriod() {
    const sel = document.getElementById('overview-kpi-month');
    const parsed = parsePeriodValue(sel && sel.value);
    if (parsed) return parsed;
    const now = new Date();
    return { month: now.getMonth() + 1, year: now.getFullYear() };
  }

  function overviewNav(section, opts = {}) {
    const p = getOverviewKpiPeriod();
    Hub.navigate(section, { ...opts, month: p.month, year: p.year });
  }

  function syncOverviewNavHref(el, section, opts = {}) {
    if (!el) return;
    const p = getOverviewKpiPeriod();
    let url = `/app?section=${encodeURIComponent(section)}`;
    if (section === 'reports' && opts.reportId) {
      url += '&report=' + encodeURIComponent(opts.reportId);
    }
    if (opts.rowFilter) url += '&rowFilter=' + encodeURIComponent(opts.rowFilter);
    url += '&month=' + p.month + '&year=' + p.year;
    el.href = url;
  }

  function initOverviewMonthFilter() {
    const sel = document.getElementById('overview-kpi-month');
    if (!sel) return null;
    const now = new Date();
    const options = buildFyMonthOptions(now);
    const currentValue = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    sel.innerHTML = options.map((o) => {
      const selected = o.value === currentValue ? ' selected' : '';
      return `<option value="${o.value}"${selected}>${o.label}</option>`;
    }).join('');
    if (![...sel.options].some((o) => o.value === currentValue)) {
      sel.value = options[0] ? options[0].value : '';
    }
    return sel;
  }

  function bindNavOnce(id, handler) {
    const el = document.getElementById(id);
    if (el && typeof Hub.navigate === 'function' && !el.dataset.boundNav) {
      el.dataset.boundNav = '1';
      el.addEventListener('click', handler);
    }
  }

  function applyYtdKpis(summary) {
    const ytd = summary.ytd_kpi || {};
    const ytdDistinct = ytd.distinct || {};
    const ytdReports = ytdDistinct.reports || {};
    setOverviewText('ytd-as-on-label', formatAsOnDate(ytd.periodEnd));
    setOverviewText('ytd-scheduled', formatCrores(ytd.scheduled));
    setOverviewText('ytd-planned', formatCrores(ytd.planned));
    setOverviewText('ytd-produced', formatCrores(ytd.produced));
    setOverviewText('ytd-dispatched', formatCrores(ytd.dispatched));
    setOverviewText('ytd-rm-inward', formatTons(ytd.rmInwardKg));
    setOverviewText('ytd-tool-breakdown', Hub.utils.formatIndian(ytd.toolBreakdown || 0));
    setOverviewText('ytd-distinct-comp', Hub.utils.formatIndian(ytdDistinct.components || 0));
    setOverviewText('ytd-distinct-tool', Hub.utils.formatIndian(ytdDistinct.tools || 0));
    setOverviewText('ytd-distinct-cust', Hub.utils.formatIndian(ytdDistinct.customers || 0));
    setOverviewText('ytd-distinct-rm', Hub.utils.formatIndian(ytdDistinct.rawMaterials || 0));

    [
      ['ytd-tool-breakdown-link', ytd.toolBreakdownReportId || '88a9ed8d-8131-44cb-8fef-fc2782449986'],
      ['ytd-distinct-comp-link', ytdReports.components || '5749a7ed-e4be-4b41-a73b-78bd416f46b2'],
      ['ytd-distinct-tool-link', ytdReports.tools || 'ed95ec7b-1c11-4e58-8adb-524421ea224c'],
      ['ytd-distinct-cust-link', ytdReports.customers || '3b289936-891a-4770-b669-b8b724672431'],
      ['ytd-distinct-rm-link', ytdReports.rawMaterials || '51a29798-a36d-4933-bbfe-05e4097ba83d'],
    ].forEach(([id, reportId]) => {
      bindNavOnce(id, (e) => {
        e.preventDefault();
        Hub.navigate('reports', { reportId });
      });
    });
  }

  function applyMonthlyKpis(summary) {
    const dispatchKpi = summary.dispatch_kpi || {};
    const dispatchScheduled = Number(dispatchKpi.scheduled) || 0;
    const bomDeliveryKpi = summary.bom_delivery_kpi || {};
    const bomScheduled = Number(bomDeliveryKpi.scheduled) || 0;
    const bomDelivered = Number(bomDeliveryKpi.delivered) || 0;
    const bomReportId = bomDeliveryKpi.reportId || '44f78950-7e3e-46f2-a278-ba88e0c7d8c9';
    const bomPivotReportId = bomDeliveryKpi.pivotReportId || '97e39414-c6d7-4392-aa6f-1972c41cfc1e';
    const productionKpi = summary.production_kpi || {};
    const pcPlanned = Number(productionKpi.planned) || 0;
    const pcProduced = Number(productionKpi.produced) || 0;
    const totalPendingQty = Number(
      productionKpi.balance != null ? productionKpi.balance : summary.total_pending_qty
    ) || 0;
    const partsTotal = Number(summary.parts_total) || 0;
    const partsCompleted = Number(summary.parts_completed) || 0;
    const partsPending = Number(summary.parts_pending) || 0;
    const dispatchQtyMtd = Number(summary.dispatch_qty_mtd) || 0;
    const dispatchInvoiceCountMtd = Number(summary.dispatch_invoice_count_mtd) || 0;
    const periodMonth = Number(summary.month) || (new Date().getMonth() + 1);
    const periodYear = Number(summary.year) || new Date().getFullYear();
    const periodLabel = `${MONTH_SHORT[periodMonth - 1]} ${periodYear}`;
    const isCurrent =
      periodMonth === (new Date().getMonth() + 1) &&
      periodYear === new Date().getFullYear();

    setOverviewText('mon-total-so', Hub.utils.formatIndian(pcPlanned));
    setOverviewText('mon-produced-qty', Hub.utils.formatIndian(pcProduced));
    setOverviewText('mon-pending-qty', Hub.utils.formatIndian(totalPendingQty));

    // Prefer Yearly Production ValidActual / Excess when present.
    const actualProduced = productionKpi.validActual != null
      ? Number(productionKpi.validActual) || 0
      : (pcPlanned - totalPendingQty);
    const excessProduction = productionKpi.excess != null
      ? Number(productionKpi.excess) || 0
      : (pcProduced - actualProduced);
    setOverviewText('mon-actual-produced-qty', Hub.utils.formatIndian(actualProduced));
    setOverviewText('mon-excess-produced-qty', Hub.utils.formatIndian(excessProduction));
    setOverviewText('mon-actual-produced-pct', pcPlanned > 0
      ? Math.round((actualProduced / pcPlanned) * 100) + '%'
      : '–');
    setOverviewText('mon-excess-produced-pct', pcPlanned > 0
      ? Math.round((excessProduction / pcPlanned) * 100) + '%'
      : '–');

    const qtyPctRaw = pcPlanned > 0 ? ((pcPlanned - totalPendingQty) / pcPlanned) * 100 : 0;
    const qtyPct = Math.round(Number.isFinite(qtyPctRaw) ? qtyPctRaw : 0);
    setBar('mon-qty-bar', qtyPct, qtyPct);

    setOverviewText('mon-parts-total', Hub.utils.formatIndian(partsTotal));
    setOverviewText('mon-parts-completed', Hub.utils.formatIndian(partsCompleted));
    setOverviewText('mon-parts-pending', Hub.utils.formatIndian(partsPending));

    bindNavOnce('mon-parts-pending-link', (e) => {
      e.preventDefault();
      overviewNav('inventory', { rowFilter: 'pending' });
    });
    bindNavOnce('mon-qty-pending-link', (e) => {
      e.preventDefault();
      overviewNav('inventory', { rowFilter: 'pending' });
    });
    bindNavOnce('mon-excess-produced-link', (e) => {
      e.preventDefault();
      overviewNav('inventory', { rowFilter: 'excess' });
    });
    bindNavOnce('mon-dispatch-balance-link', (e) => {
      e.preventDefault();
      overviewNav('dispatch-calendar', { rowFilter: 'balance' });
    });
    bindNavOnce('mon-bom-balance-link', (e) => {
      e.preventDefault();
      overviewNav('reports', { reportId: bomReportId, rowFilter: 'balance' });
    });
    bindNavOnce('mon-bom-scheduled-link', (e) => {
      e.preventDefault();
      overviewNav('reports', { reportId: bomPivotReportId });
    });

    syncOverviewNavHref(document.getElementById('mon-parts-pending-link'), 'inventory', { rowFilter: 'pending' });
    syncOverviewNavHref(document.getElementById('mon-qty-pending-link'), 'inventory', { rowFilter: 'pending' });
    syncOverviewNavHref(document.getElementById('mon-excess-produced-link'), 'inventory', { rowFilter: 'excess' });
    syncOverviewNavHref(document.getElementById('mon-dispatch-balance-link'), 'dispatch-calendar', { rowFilter: 'balance' });
    syncOverviewNavHref(document.getElementById('mon-bom-balance-link'), 'reports', { reportId: bomReportId, rowFilter: 'balance' });
    syncOverviewNavHref(document.getElementById('mon-bom-scheduled-link'), 'reports', { reportId: bomPivotReportId });

    const partsPct = partsTotal > 0 ? Math.round((partsCompleted / partsTotal) * 100) : 0;
    setOverviewText('mon-parts-pct', partsPct + '%');
    setBar('mon-parts-bar', partsPct, partsPct);

    const dispatchBalance = Math.max(dispatchScheduled - dispatchQtyMtd, 0);
    setOverviewText('mon-dispatch-scheduled', Hub.utils.formatIndian(dispatchScheduled));
    setOverviewText('mon-dispatch-qty', Hub.utils.formatIndian(dispatchQtyMtd));
    setOverviewText('mon-dispatch-balance', Hub.utils.formatIndian(dispatchBalance));
    const dispatchPct = dispatchScheduled > 0 ? Math.round((dispatchQtyMtd / dispatchScheduled) * 100) : 0;
    setOverviewText('mon-dispatch-pct', dispatchPct + '%');
    setBar('mon-dispatch-bar', dispatchPct, dispatchPct);
    const dispatchTitle = document.querySelector('#mon-dispatch-pct')?.closest('.ti-monitor')?.querySelector('.ti-monitor-title');
    if (dispatchTitle) {
      dispatchTitle.textContent = isCurrent ? 'Dispatch (MTD)' : `Dispatch (${periodLabel})`;
    }
    const dispatchFootnote = document.getElementById('mon-dispatch-footnote');
    if (dispatchFootnote) {
      if (dispatchInvoiceCountMtd > 0) {
        dispatchFootnote.textContent = `${Hub.utils.formatIndian(dispatchInvoiceCountMtd)} completed invoices (${isCurrent ? 'MTD' : periodLabel})`;
      } else {
        dispatchFootnote.textContent = isCurrent
          ? 'Month-to-date dispatch vs total scheduled quantity'
          : `${periodLabel} dispatch vs total scheduled quantity`;
      }
    }

    const bomBalance = Math.max(bomScheduled - bomDelivered, 0);
    setOverviewText('mon-bom-scheduled', Hub.utils.formatIndian(bomScheduled));
    setOverviewText('mon-bom-delivered', Hub.utils.formatIndian(bomDelivered));
    setOverviewText('mon-bom-balance', Hub.utils.formatIndian(bomBalance));
    const bomPct = bomScheduled > 0 ? Math.round((bomDelivered / bomScheduled) * 100) : 0;
    setOverviewText('mon-bom-pct', bomPct + '%');
    setBar('mon-bom-bar', bomPct, bomPct);
    const bomFootnote = document.getElementById('mon-bom-footnote');
    if (bomFootnote) {
      bomFootnote.textContent = isCurrent
        ? 'Current month BOM schedule vs delivered quantity'
        : `${periodLabel} BOM schedule vs delivered quantity`;
    }
  }

  async function loadMonthlyKpis(month, year) {
    const summary = await Hub.api.getReportSummary(month, year, false);
    if (!alive) return summary;
    applyMonthlyKpis(summary);
    // Precise Yearly Production hybrid dispatch — do not block UI.
    Hub.api.getReportSummary(month, year, true)
      .then((precise) => { if (alive) applyMonthlyKpis(precise); })
      .catch((err) => console.error('Precise KPI upgrade error:', err));
    return summary;
  }

  function loadToolHealth() {
    return Hub.api.get('/api/pm/status?mode=all')
      .then((pmData) => {
        if (!alive || !Array.isArray(pmData)) return;
        const critical = pmData.filter(d => d.pmPercentage >= 100).length;
        const warning = pmData.filter(d => d.pmPercentage >= 80 && d.pmPercentage < 100).length;
        const safe = pmData.filter(d => d.pmPercentage < 80).length;
        setOverviewText('kpi-tool-health', `${safe}/${pmData.length}`);
        setOverviewText('kpi-tool-sub', `${critical} critical, ${warning} warning`);
        setOverviewText('kpi-pm-status', `${safe} / ${warning} / ${critical}`);
        setOverviewText('kpi-pm-sub', 'Safe / Warning / Critical');

        const urgentPanel = document.getElementById('urgent-panel');
        const urgentItems = document.getElementById('urgent-items');
        const criticalTools = pmData.filter(d => d.pmPercentage >= 100);
        if (criticalTools.length > 0 && urgentPanel && urgentItems) {
          urgentPanel.style.display = '';
          urgentItems.innerHTML = criticalTools.slice(0, 8).map(t =>
            `<div class="ti-urgent-item"><div class="ti-urgent-dot"></div><div>Tool <b>${t.toolNo}</b> at <b>${t.pmPercentage}%</b> — maintenance overdue (${Hub.utils.formatIndian(t.totalLifeStrokes)}/${Hub.utils.formatIndian(t.nextStroke)} strokes)</div></div>`
          ).join('');
        }
      })
      .catch((e) => { console.error('Tool health error:', e); });
  }

  function loadShortfalls() {
    // The table block is commented out in hub_overview.html; fetch only when it is on the page.
    if (!document.getElementById('pending-grid-container')) return Promise.resolve();
    return Hub.api.getTopShortfalls(20)
      .then((sf) => {
        if (!alive || !Array.isArray(sf) || !sf.length) return;
        const gridContainer = document.getElementById('pending-grid-container');
        if (!gridContainer) return;
        gridContainer.style.display = 'block';

        const titleDiv = document.createElement('div');
        titleDiv.className = 'ti-flex-between ti-mb-16';
        titleDiv.innerHTML = '<div><h3 style="font-size:16px;font-weight:700;color:var(--ti-text-bright)">Top Pending Components</h3><p style="font-size:12px;color:var(--ti-text-dim)">By Balance Production Quantity</p></div>';
        gridContainer.appendChild(titleDiv);

        const tableDiv = document.createElement('div');
        gridContainer.appendChild(tableDiv);

        DataGrid.render(tableDiv, {
          columns: [
            { key: 'part_no', label: 'Part Number', className: 'val-bold' },
            { key: 'part_name', label: 'Part Name' },
            { key: 'required_qty', label: 'Req Qty', align: 'right', format: v => Hub.utils.formatIndian(v) },
            { key: 'pending_qty', label: 'Pending', align: 'right',
              format: v => Hub.utils.formatIndian(Math.max(v || 0, 0)),
              className: (v) => (v > 0 ? 'val-neg' : '') },
            { key: 'excess_qty', label: 'Excess', align: 'right',
              format: v => Hub.utils.formatIndian(Math.max(v || 0, 0)),
              className: (v) => (v > 0 ? 'val-pos' : '') },
          ],
          rows: sf,
          options: { search: true, countLabel: 'components' },
        });
      })
      .catch((e) => { console.error('Shortfalls error:', e); });
  }

  async function mount() {
    unmount();
    alive = true;

    // ── Monitor cards + tool health + shortfalls + charts in parallel ──
    monthSel = initOverviewMonthFilter();
    const initialPeriod = parsePeriodValue(monthSel && monthSel.value) || {
      month: new Date().getMonth() + 1,
      year: new Date().getFullYear(),
    };

    const summaryPromise = Hub.api.getReportSummary(initialPeriod.month, initialPeriod.year, false)
      .then((summary) => {
        if (!alive) return summary;
        try { applyYtdKpis(summary); } catch (ytdErr) { console.error('YTD KPI load error:', ytdErr); }
        applyMonthlyKpis(summary);
        Hub.api.getReportSummary(initialPeriod.month, initialPeriod.year, true)
          .then((precise) => {
            if (!alive) return;
            try { applyYtdKpis(precise); } catch (_) { /* keep fast YTD */ }
            applyMonthlyKpis(precise);
          })
          .catch((err) => console.error('Precise KPI upgrade error:', err));
        if (monthSel && !monthHandler) {
          const sel = monthSel;
          monthHandler = async () => {
            const period = parsePeriodValue(sel.value);
            if (!period) return;
            sel.disabled = true;
            try {
              await loadMonthlyKpis(period.month, period.year);
            } catch (err) {
              console.error('Monthly KPI reload error:', err);
            } finally {
              sel.disabled = false;
            }
          };
          sel.addEventListener('change', monthHandler);
        }
        return summary;
      })
      .catch((e) => { console.error('Monitor load error:', e); });

    const chartsPromise = (typeof HubCharts !== 'undefined')
      ? HubCharts.loadOverview()
      : Promise.resolve();

    await Promise.all([summaryPromise, loadToolHealth(), loadShortfalls(), chartsPromise]);
  }

  window.HubSectionRegistry = window.HubSectionRegistry || {};
  window.HubSectionRegistry.overview = { mount, unmount };
})();
