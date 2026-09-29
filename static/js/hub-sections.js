/* Section mount/unmount. Overview is registered by sections/overview.js. */
window.HubSectionRegistry = window.HubSectionRegistry || {};

window.HubSectionRegistry.dpr = {
  async mount() {
    const table = document.getElementById('dpr-table');
    const host = document.getElementById('dpr-table-container');
    if (window.TiExcelDisplay) {
      if (table) TiExcelDisplay.apply(table, { variant: 'original' });
      if (host) TiExcelDisplay.applyHost(host);
    }
    if (window.DprPage && typeof DprPage.init === 'function') await DprPage.init();
  },
  unmount() {
    if (window.DprPage && typeof DprPage.unmount === 'function') DprPage.unmount();
  },
};

window.HubSectionRegistry['dispatch-calendar'] = {
  mount() {
    if (window.DispatchCalendarPage && typeof DispatchCalendarPage.init === 'function') {
      DispatchCalendarPage.init();
    }
  },
  unmount() {
    if (window.DispatchCalendarPage && typeof DispatchCalendarPage.unmount === 'function') {
      DispatchCalendarPage.unmount();
    }
  },
};

window.HubSectionRegistry['production-calendar'] = {
  mount() {
    if (window.ProductionCalendarPage && typeof ProductionCalendarPage.init === 'function') {
      ProductionCalendarPage.init();
    }
  },
  unmount() {
    if (window.ProductionCalendarPage && typeof ProductionCalendarPage.unmount === 'function') {
      ProductionCalendarPage.unmount();
    }
  },
};
