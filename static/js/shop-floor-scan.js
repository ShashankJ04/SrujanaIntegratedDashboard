/** Shared QR parse for login / Machine DPR / Weighing / Outward / Inward — bin, machine, DC, return, lot. */
(function (global) {
  const DC_BARE = /^DC\/\d+\/\d{2}-\d{2}\/\d+$/i;
  const LN_BARE = /^LN\/\d+\/\d{2}-\d{2}\/\d+$/i;

  function normalizeDcReportNo(raw) {
    let text = String(raw || "").trim();
    if (!text) return "";
    try {
      text = decodeURIComponent(text);
    } catch (err) {
      /* keep raw */
    }
    text = text.replace(/^\/+|\/+$/g, "");
    if (DC_BARE.test(text)) {
      const parts = text.split("/");
      return `DC/${parts[1]}/${parts[2]}/${parts[3]}`;
    }
    return text;
  }

  function normalizeLotNo(raw) {
    let text = String(raw || "").trim();
    if (!text) return "";
    try {
      text = decodeURIComponent(text);
    } catch (err) {
      /* keep raw */
    }
    text = text.replace(/^\/+|\/+$/g, "");
    if (LN_BARE.test(text)) {
      const parts = text.split("/");
      return `LN/${parts[1]}/${parts[2]}/${parts[3]}`;
    }
    return text;
  }

  function parseShopFloorScan(raw) {
    const text = String(raw || "").trim();
    if (!text) return null;

    if (DC_BARE.test(text)) {
      return { kind: "dc", reportNo: normalizeDcReportNo(text) };
    }
    if (LN_BARE.test(text)) {
      return { kind: "lot", lotNo: normalizeLotNo(text) };
    }

    try {
      const url = new URL(text, global.location.href);
      const path = url.pathname || "";
      const machine = path.match(/^\/machine\/([^/]+)\/?$/i);
      if (machine && machine[1]) {
        return { kind: "machine", token: decodeURIComponent(machine[1]) };
      }
      const bin = path.match(/^\/bin\/([^/]+)\/?$/i);
      if (bin && bin[1]) {
        return { kind: "bin", token: decodeURIComponent(bin[1]) };
      }
      const ret = path.match(/^\/return\/(\d+)\/?$/i);
      if (ret && ret[1]) {
        return { kind: "return", qdId: Number(ret[1]) };
      }
      const lotPath = path.match(/^\/lot\/(.+?)\/?$/i);
      if (lotPath && lotPath[1]) {
        const lotNo = normalizeLotNo(lotPath[1]);
        if (lotNo) return { kind: "lot", lotNo };
      }
      const inwardDc = path.match(/^\/inward\/?$/i);
      if (inwardDc && url.searchParams.get("dc")) {
        const reportNo = normalizeDcReportNo(url.searchParams.get("dc"));
        if (reportNo) return { kind: "dc", reportNo };
      }
      const dc = path.match(/^\/dc\/(.+?)\/?$/i);
      if (dc && dc[1]) {
        const reportNo = normalizeDcReportNo(dc[1]);
        if (reportNo) return { kind: "dc", reportNo };
      }
    } catch (err) {
      /* not a URL — try path-only below */
    }

    const pathOnly = text.match(/^\/?(machine|bin)\/([^/?#]+)\/?$/i);
    if (pathOnly) {
      return {
        kind: pathOnly[1].toLowerCase() === "machine" ? "machine" : "bin",
        token: decodeURIComponent(pathOnly[2]),
      };
    }
    const retPath = text.match(/^\/?return\/(\d+)\/?$/i);
    if (retPath && retPath[1]) {
      return { kind: "return", qdId: Number(retPath[1]) };
    }
    const lotBarePath = text.match(/^\/?lot\/(.+?)\/?$/i);
    if (lotBarePath && lotBarePath[1]) {
      const lotNo = normalizeLotNo(lotBarePath[1]);
      if (lotNo) return { kind: "lot", lotNo };
    }
    const dcPath = text.match(/^\/?dc\/(.+?)\/?$/i);
    if (dcPath && dcPath[1]) {
      const reportNo = normalizeDcReportNo(dcPath[1]);
      if (reportNo) return { kind: "dc", reportNo };
    }

    // Bare token (printed as UUID-ish): treat as bin card.
    if (!/\s/.test(text) && text.length >= 16 && !text.includes("/")) {
      return { kind: "bin", token: text };
    }
    return null;
  }

  function looksLikeShopFloorScan(raw) {
    return !!parseShopFloorScan(raw);
  }

  function destinationFor(parsed) {
    if (!parsed) return null;
    if (parsed.kind === "machine") {
      return `/machine/${encodeURIComponent(parsed.token)}`;
    }
    if (parsed.kind === "bin") {
      return `/weighing?card=${encodeURIComponent(parsed.token)}`;
    }
    if (parsed.kind === "dc") {
      return `/dc/${parsed.reportNo}`;
    }
    if (parsed.kind === "return") {
      return `/return/${parsed.qdId}`;
    }
    if (parsed.kind === "lot") {
      return `/lot/${parsed.lotNo}`;
    }
    return null;
  }

  async function readPhoto(file) {
    const body = new FormData();
    body.append("photo", file);
    const res = await fetch("/api/dpr/bin/scan", {
      method: "POST",
      body,
      credentials: "same-origin",
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch (err) {
      payload = null;
    }
    if (!res.ok) {
      const msg = payload && payload.error ? String(payload.error) : "Could not read that photo.";
      throw new Error(msg);
    }
    return (payload && payload.text) || "";
  }

  function hasNativeScanner() {
    return !!(global.OpsHubAndroid && typeof global.OpsHubAndroid.scan === "function");
  }

  function scanNative() {
    return new Promise((resolve, reject) => {
      if (!hasNativeScanner()) {
        reject(new Error("No app camera"));
        return;
      }
      global.__opsHubScanResult = (text) => {
        global.__opsHubScanResult = null;
        resolve(text || "");
      };
      try {
        global.OpsHubAndroid.scan();
      } catch (err) {
        global.__opsHubScanResult = null;
        reject(err);
      }
    });
  }

  function readMachinePathCookie() {
    try {
      const match = document.cookie.match(/(?:^|;\s*)sf_machine_path=([^;]*)/);
      return match ? decodeURIComponent(match[1]) : "";
    } catch (_) {
      return "";
    }
  }

  function normalizeMachinePath(raw) {
    const path = String(raw || "").trim();
    if (!path.startsWith("/machine/")) return "";
    if (path.includes("://") || path.startsWith("//") || path.includes("\\")) return "";
    const rest = path.slice("/machine/".length);
    if (!rest || rest.split("/").includes("..")) return "";
    return path;
  }

  function rememberMachinePath(path) {
    const clean = normalizeMachinePath(path);
    if (!clean) return "";
    try {
      sessionStorage.setItem("sfMachineDprPath", clean);
    } catch (_) {
      /* private mode */
    }
    try {
      document.cookie =
        `sf_machine_path=${encodeURIComponent(clean)}; path=/; max-age=${30 * 24 * 60 * 60}; SameSite=Lax`;
    } catch (_) {
      /* ignore */
    }
    return clean;
  }

  function resolveMachineDprPath() {
    const fromServer = normalizeMachinePath(global.SF_MACHINE_DPR_PATH || "");
    if (fromServer) return rememberMachinePath(fromServer);
    let fromStorage = "";
    try {
      fromStorage = normalizeMachinePath(sessionStorage.getItem("sfMachineDprPath") || "");
    } catch (_) {
      fromStorage = "";
    }
    if (fromStorage) return rememberMachinePath(fromStorage);
    return rememberMachinePath(readMachinePathCookie());
  }

  /** Enable #sf-tab-dpr from cookie / session / first machine QR (Weighing + Outward + Inward). */
  let dprTabWiring = null;
  function wireMachineDprTab() {
    if (dprTabWiring) return dprTabWiring;
    dprTabWiring = wireMachineDprTabOnce();
    return dprTabWiring;
  }

  function wireMachineDprTabOnce() {
    const tab = document.getElementById("sf-tab-dpr");
    if (!tab) return Promise.resolve();
    const disable = (title) => {
      tab.removeAttribute("href");
      tab.classList.add("sf-tab--disabled");
      tab.setAttribute("aria-disabled", "true");
      tab.title = title;
    };
    const applyPath = (path) => {
      tab.href = path;
      tab.hidden = false;
      tab.classList.remove("sf-tab--disabled");
      tab.removeAttribute("aria-disabled");
      tab.removeAttribute("title");
    };
    const path = resolveMachineDprPath();
    if (path) {
      applyPath(path);
      return Promise.resolve();
    }
    return fetch("/api/dpr/machine-pages", { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const first = data && Array.isArray(data.pages) ? data.pages[0] : null;
        const tok = first && first.qrToken ? String(first.qrToken) : "";
        if (!tok) {
          disable("Scan a machine QR to open Machine DPR");
          return;
        }
        applyPath(rememberMachinePath(`/machine/${encodeURIComponent(tok)}`));
      })
      .catch(() => disable("Scan a machine QR to open Machine DPR"));
  }

  global.ShopFloorScan = {
    parse: parseShopFloorScan,
    looksLike: looksLikeShopFloorScan,
    destinationFor: destinationFor,
    normalizeDcReportNo: normalizeDcReportNo,
    readPhoto: readPhoto,
    hasNativeScanner: hasNativeScanner,
    scanNative: scanNative,
    rememberMachinePath: rememberMachinePath,
    resolveMachineDprPath: resolveMachineDprPath,
    wireMachineDprTab: wireMachineDprTab,
  };
})(window);
