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

  global.ShopFloorScan = {
    parse: parseShopFloorScan,
    looksLike: looksLikeShopFloorScan,
  };
})(window);
