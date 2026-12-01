/** Shared QR parse for login / Machine DPR / Weighing — bin and machine URLs. */
(function (global) {
  function parseShopFloorScan(raw) {
    const text = String(raw || "").trim();
    if (!text) return null;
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
    // Bare token (printed as UUID-ish): treat as bin card.
    if (!/\s/.test(text) && text.length >= 16) {
      return { kind: "bin", token: text };
    }
    return null;
  }

  function looksLikeShopFloorScan(raw) {
    return !!parseShopFloorScan(raw);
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

  global.ShopFloorScan = {
    parse: parseShopFloorScan,
    looksLike: looksLikeShopFloorScan,
    readPhoto: readPhoto,
    hasNativeScanner: hasNativeScanner,
    scanNative: scanNative,
  };
})(window);
