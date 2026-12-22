/** Shared QR parse for login / Machine DPR / Weighing / Outward / Inward / Dispatch / LW — bin, machine, DC, return, lot, dispatch, badge, LW bin. */
(function (global) {
  const DC_BARE = /^DC\/\d+\/\d{2}-\d{2}\/\d+$/i;
  const INT_BARE = /^INT\/\d+\/\d{2}-\d{2}\/\d+$/i;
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
    if (INT_BARE.test(text)) {
      const parts = text.split("/");
      return `INT/${parts[1]}/${parts[2]}/${parts[3]}`;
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

    if (DC_BARE.test(text) || INT_BARE.test(text)) {
      return { kind: "dc", reportNo: normalizeDcReportNo(text) };
    }
    if (LN_BARE.test(text)) {
      return { kind: "lot", lotNo: normalizeLotNo(text) };
    }

    // Full URLs and root-relative paths only. A bare code must not be resolved
    // against the current page: typing "15013" on /machine/<token> is a search,
    // not a new machine address.
    if (/^[a-z][a-z0-9+.-]*:/i.test(text) || text.charAt(0) === "/") {
    try {
      const url = new URL(text, global.location.href);
      const path = url.pathname || "";
      const machine = path.match(/^\/machine\/([^/]+)\/?$/i);
      if (machine && machine[1]) {
        return { kind: "machine", token: decodeURIComponent(machine[1]) };
      }
      const lwbin = path.match(/^\/lwbin\/((?:ok|qa|pk|ip|cl|rw)-[0-9]+-[A-Za-z2-7]{10})\/?$/i);
      if (lwbin && lwbin[1]) {
        return { kind: "lwbin", code: lwbin[1] };
      }
      const badge = path.match(/^\/badge\/([0-9]+(?:-[A-Za-z2-7]{10})?)\/?$/i);
      if (badge && badge[1]) {
        return { kind: "badge", code: badge[1] };
      }
      const bin = path.match(/^\/bin\/([^/]+)\/?$/i);
      if (bin && bin[1]) {
        return { kind: "bin", token: decodeURIComponent(bin[1]) };
      }
      const ret = path.match(/^\/return\/(\d+)\/?$/i);
      if (ret && ret[1]) {
        return { kind: "return", qdId: Number(ret[1]) };
      }
      const sd = path.match(/^\/sd\/(\d+)\/?$/i);
      if (sd && sd[1]) {
        return { kind: "dispatch", sdId: Number(sd[1]) };
      }
      const cs = path.match(/^\/cs\/(\d+)\/?$/i);
      if (cs && cs[1]) {
        return { kind: "schedule", csId: Number(cs[1]) };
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
    }

    const pathOnly = text.match(/^\/?(machine|bin)\/([^/?#]+)\/?$/i);
    if (pathOnly) {
      return {
        kind: pathOnly[1].toLowerCase() === "machine" ? "machine" : "bin",
        token: decodeURIComponent(pathOnly[2]),
      };
    }
    const lwbinPath = text.match(/^\/?(?:lwbin\/)?((?:ok|qa|pk|ip|cl|rw)-[0-9]+-[A-Za-z2-7]{10})\/?$/i);
    if (lwbinPath && lwbinPath[1]) {
      return { kind: "lwbin", code: lwbinPath[1] };
    }
    const badgePath = text.match(/^\/?badge\/([0-9]+(?:-[A-Za-z2-7]{10})?)\/?$/i);
    if (badgePath && badgePath[1]) {
      return { kind: "badge", code: badgePath[1] };
    }
    const retPath = text.match(/^\/?return\/(\d+)\/?$/i);
    if (retPath && retPath[1]) {
      return { kind: "return", qdId: Number(retPath[1]) };
    }
    const sdPath = text.match(/^\/?sd\/(\d+)\/?$/i);
    if (sdPath && sdPath[1]) {
      return { kind: "dispatch", sdId: Number(sdPath[1]) };
    }
    const csPath = text.match(/^\/?cs\/(\d+)\/?$/i);
    if (csPath && csPath[1]) {
      return { kind: "schedule", csId: Number(csPath[1]) };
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

  /** Where a code is tracked: the one destination every scanner uses for a code it does not act on. */
  function destinationFor(parsed) {
    if (!parsed) return null;
    if (parsed.kind === "machine") {
      return `/machine/${encodeURIComponent(parsed.token)}`;
    }
    if (parsed.kind === "bin") {
      const token = encodeURIComponent(parsed.token);
      // Server resolves pending → weighing card, posted → lot page.
      return `/bin/${token}`;
    }
    if (parsed.kind === "dc") {
      return `/dc/${parsed.reportNo}`;
    }
    if (parsed.kind === "return") {
      return `/return/${parsed.qdId}`;
    }
    if (parsed.kind === "dispatch") {
      return `/sd/${parsed.sdId}`;
    }
    if (parsed.kind === "schedule") {
      return `/cs/${parsed.csId}`;
    }
    if (parsed.kind === "lot") {
      return `/lot/${parsed.lotNo}`;
    }
    if (parsed.kind === "lwbin") {
      return `/lwbin/${encodeURIComponent(parsed.code)}`;
    }
    if (parsed.kind === "badge") {
      return `/lw?badge=${encodeURIComponent(parsed.code)}`;
    }
    return null;
  }

  /** Codes each screen acts on in place. Anything else opens that item's tracking page. */
  const ACTS_ON = {
    mdpr: ["machine"],
    weighing: ["bin"],
    outward: ["lot", "bin", "dc"],
    inward: ["dc"],
    dispatch: ["lot", "return"],
    lw: ["badge", "lot", "return", "lwbin"],
  };

  /** One routing rule for every scanner and search box.
   *  → { action: "local" | "go" | "unknown", parsed, dest } */
  function route(raw, screen) {
    const parsed = parseShopFloorScan(raw);
    if (!parsed) return { action: "unknown", parsed: null, dest: null };
    if ((ACTS_ON[screen] || []).includes(parsed.kind)) return { action: "local", parsed, dest: null };
    return { action: "go", parsed, dest: destinationFor(parsed) };
  }

  /** Run the rule: `local(parsed, raw)` for the screen's own codes, navigate for the rest,
   *  `unknown(raw)` for text that is not a shop-floor code. Returns the action taken. */
  function follow(raw, screen, handlers) {
    const text = String(raw || "").trim();
    const hit = route(text, screen);
    const h = handlers || {};
    if (hit.action === "local") {
      if (h.local) h.local(hit.parsed, text);
    } else if (hit.action === "go" && hit.dest) {
      if (global.SFNav) global.SFNav.go(hit.dest);
      else global.location.assign(hit.dest);
    } else if (h.unknown) {
      h.unknown(text);
    }
    return hit.action;
  }

  /** Shop-floor search that is not tied to one screen. */
  function globalSearch(raw) {
    const q = String(raw || "").trim();
    const dest = q ? `/track?q=${encodeURIComponent(q)}` : "/track";
    if (global.SFUI && typeof global.SFUI.go === "function") global.SFUI.go(dest);
    else if (global.SFNav) global.SFNav.go(dest);
    else global.location.assign(dest);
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

  // —— One camera flow: app scanner → live camera → photo ——————————————————————
  const CAM_ID = "sf-cam";
  let camEl = null;
  let camPending = null;

  // The live-camera decoder (html5-qrcode, 367 KB) is only needed once a browser camera opens.
  // Pages no longer load it up front: its parse cost every page ~200 ms here and about a
  // second on a floor phone. The Android app scans natively and never loads it.
  const OWN_SCRIPT = document.currentScript;
  const QR_LIB_SRC = OWN_SCRIPT && OWN_SCRIPT.src
    ? OWN_SCRIPT.src.replace(/shop-floor-scan\.js[^/]*$/, "html5-qrcode.min.js?v=1")
    : "/static/js/html5-qrcode.min.js?v=1";
  // Scan-first floor pages warm the decoder; Home (data-camera-warm="off") loads it on first scan.
  const WARM_CAMERA = !(OWN_SCRIPT && OWN_SCRIPT.dataset.cameraWarm === "off");
  let qrLibLoading = null;

  function loadQrLib() {
    if (global.Html5Qrcode) return Promise.resolve();
    if (!qrLibLoading) {
      qrLibLoading = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = QR_LIB_SRC;
        s.onload = () => (global.Html5Qrcode ? resolve() : reject(new Error("Scanner did not load")));
        s.onerror = () => {
          qrLibLoading = null;
          s.remove();
          reject(new Error("Scanner did not load"));
        };
        document.head.appendChild(s);
      });
    }
    return qrLibLoading;
  }

  function liveCameraAllowed() {
    return !!(
      global.isSecureContext &&
      global.navigator.mediaDevices &&
      global.navigator.mediaDevices.getUserMedia
    );
  }

  // Where the browser camera will be used, fetch the decoder once the page is idle,
  // so the first scan does not wait for it.
  global.addEventListener("load", () => {
    if (!WARM_CAMERA || hasNativeScanner() || !liveCameraAllowed()) return;
    const warm = () => loadQrLib().catch(() => {});
    if (global.requestIdleCallback) global.requestIdleCallback(warm, { timeout: 5000 });
    else global.setTimeout(warm, 2000);
  });

  // The scanner styles itself, so it looks and works the same on every page that loads this
  // file (the four shop-floor screens, tracking, Home and the login page).
  const CAM_CSS = `
    .sf-cam{position:fixed;inset:0;z-index:4000;display:grid;place-items:center;padding:16px;
      background:rgba(12,10,8,.82);-webkit-tap-highlight-color:transparent}
    .sf-cam[hidden]{display:none}
    .sf-cam__card{width:min(420px,100%);padding:16px;border-radius:18px;background:#fff;color:#1c1914;
      box-shadow:0 18px 48px rgba(0,0,0,.35);font:500 16px/1.4 "Titillium Web","Segoe UI",system-ui,sans-serif}
    .sf-cam__reader{width:100%;aspect-ratio:1/1;border-radius:12px;overflow:hidden;background:#111}
    .sf-cam__reader[hidden]{display:none}
    .sf-cam__reader video{width:100%!important;height:100%!important;object-fit:cover}
    .sf-cam__hint{margin:12px 0;min-height:22px;text-align:center;font-size:16px}
    .sf-cam__hint.is-error{color:#b3261e;font-weight:600}
    .sf-cam__acts{display:grid;grid-template-columns:1fr 1fr;gap:8px}
    .sf-cam__btn{min-height:48px;padding:0 12px;border-radius:12px;border:1px solid rgba(28,25,20,.24);
      background:#fff;color:#1c1914;font:inherit;font-weight:700;cursor:pointer;touch-action:manipulation}
    .sf-cam__btn--primary{border-color:#1c1914;background:#1c1914;color:#fff}
    .sf-cam__btn:active{transform:scale(.98)}
    .sf-cam__btn:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}`;

  function buildCam() {
    const style = document.createElement("style");
    style.textContent = CAM_CSS;
    document.head.appendChild(style);
    const el = document.createElement("div");
    el.className = "sf-cam";
    el.hidden = true;
    el.innerHTML = `<div class="sf-cam__card" role="dialog" aria-modal="true" aria-label="Scan a QR code">
        <div class="sf-cam__reader" id="sf-cam-reader"></div>
        <p class="sf-cam__hint" aria-live="polite"></p>
        <div class="sf-cam__acts">
          <button type="button" class="sf-cam__btn" data-cam-photo>Use a photo</button>
          <button type="button" class="sf-cam__btn sf-cam__btn--primary" data-cam-close>Close</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    return el;
  }

  /** Photo of a QR, decoded by the server. Resolves "" when the picker is dismissed. */
  function pickPhoto() {
    return new Promise((resolve, reject) => {
      document.querySelectorAll("input[data-sf-cam-photo]").forEach((old) => old.remove());
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/*";
      input.setAttribute("capture", "environment");
      input.setAttribute("data-sf-cam-photo", "");
      input.hidden = true;
      document.body.appendChild(input);
      input.addEventListener("change", async () => {
        const file = input.files && input.files[0];
        input.remove();
        if (!file) {
          resolve("");
          return;
        }
        try {
          const text = await readPhoto(file);
          if (text) resolve(text);
          else reject(new Error("No QR in that photo. Move closer so the code fills the picture."));
        } catch (err) {
          reject(err);
        }
      });
      input.addEventListener("cancel", () => {
        input.remove();
        resolve("");
      });
      input.click();
    });
  }

  function liveScan(hint) {
    if (camPending) return camPending;
    camPending = new Promise((resolve) => {
      if (!camEl) camEl = buildCam();
      const hintEl = camEl.querySelector(".sf-cam__hint");
      const readerEl = camEl.querySelector(".sf-cam__reader");
      const baseHint = hint || "Hold the QR inside the frame";
      hintEl.textContent = "Starting camera…";
      hintEl.classList.remove("is-error");
      readerEl.hidden = false;
      camEl.hidden = false;
      let done = false;
      let reader = null;

      // `result` is the decoded text, or the promise of one from the photo picker.
      const finish = async (result) => {
        if (done) return;
        done = true;
        camEl.hidden = true;
        camPending = null;
        if (global.SFNav) global.SFNav.overlay.close(CAM_ID);
        if (reader) {
          try {
            if (reader.isScanning) await reader.stop();
          } catch (_) {
            /* ignore */
          }
          try {
            reader.clear();
          } catch (_) {
            /* ignore */
          }
        }
        resolve(result || "");
      };

      camEl.querySelector("[data-cam-close]").onclick = () => void finish("");
      // Open the picker inside the tap itself; browsers block it once the tap has passed.
      camEl.querySelector("[data-cam-photo]").onclick = () => void finish(pickPhoto());
      if (global.SFNav) global.SFNav.overlay.open(CAM_ID, () => void finish(""));

      (async () => {
        const capped = { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 } };
        const cameras = [
          { facingMode: "environment", ...capped },
          { facingMode: "environment" },
          { facingMode: "user" },
        ];
        const config = {
          fps: 12,
          disableFlip: true,
          qrbox: (w, h) => {
            const edge = Math.max(160, Math.floor(Math.min(w, h) * 0.7));
            return { width: edge, height: edge };
          },
        };
        let lastError = null;
        let libMissing = false;
        try {
          await loadQrLib();
        } catch (err) {
          lastError = err;
          libMissing = true;
        }
        if (done) return;
        try {
          if (libMissing) throw lastError;
          reader = new global.Html5Qrcode("sf-cam-reader", {
            formatsToSupport: [global.Html5QrcodeSupportedFormats.QR_CODE],
            useBarCodeDetectorIfSupported: true,
            verbose: false,
          });
        } catch (err) {
          lastError = err;
        }
        for (const video of reader ? cameras : []) {
          if (done) return;
          try {
            // html5-qrcode takes a one-key { facingMode } here and the full constraints as
            // videoConstraints. Passing all three keys as the first argument was rejected before
            // the camera was asked, and left the reader stuck, so every attempt failed.
            await reader.start(
              { facingMode: video.facingMode },
              { ...config, videoConstraints: video },
              (text) => text && void finish(text),
              () => {},
            );
            if (done) {
              try {
                await reader.stop();
              } catch (_) {
                /* ignore */
              }
              return;
            }
            hintEl.textContent = baseHint;
            return;
          } catch (err) {
            lastError = err;
            try {
              if (reader.isScanning) await reader.stop();
            } catch (_) {
              /* ignore */
            }
          }
        }
        if (done) return;
        // Stay open: the photo button needs a fresh tap to open the picker.
        // html5-qrcode rejects with a plain string ("Error getting userMedia, error = NotAllowedError: …").
        const denied = /NotAllowed|Permission/i.test(
          String((lastError && (lastError.name || lastError.message)) || lastError || ""),
        );
        readerEl.hidden = true;
        hintEl.classList.add("is-error");
        hintEl.textContent = libMissing
          ? "The scanner did not load. Use a photo of the QR, or type the code."
          : denied
            ? "Camera access is blocked. Use a photo of the QR, or type the code."
            : "No camera found. Use a photo of the QR, or type the code.";
      })();
    });
    return camPending;
  }

  /** Scan one code. Resolves its text, or "" when the user backs out. Rejects with a readable error. */
  function capture(opts) {
    if (hasNativeScanner()) return scanNative().then((text) => text || "");
    if (!liveCameraAllowed()) return pickPhoto();
    return liveScan(opts && opts.hint);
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

  function cookieValue(name) {
    try {
      const match = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
      return match ? decodeURIComponent(match[1]) : "";
    } catch (_) {
      return "";
    }
  }

  function clearCookie(name) {
    document.cookie = name + "=; path=/; max-age=0; SameSite=Lax";
  }

  function machineTokenOf(path) {
    const clean = normalizeMachinePath(path);
    if (!clean) return "";
    const rest = clean.slice("/machine/".length);
    try {
      return decodeURIComponent(rest);
    } catch (_) {
      return rest;
    }
  }

  /** A refused /machine/<token> must not stay as the DPR tab on Track, Weighing, Outward, or Inward. */
  let rejectedMachineToken = "";

  function dropRejectedMachinePath() {
    const missed = normalizeMachinePath(cookieValue("sf_machine_miss"));
    if (!missed) return;
    clearCookie("sf_machine_miss");
    rejectedMachineToken = machineTokenOf(missed);
    let stored = "";
    try {
      stored = sessionStorage.getItem("sfMachineDprPath") || "";
    } catch (_) {
      stored = "";
    }
    if (machineTokenOf(stored) === rejectedMachineToken) {
      try {
        sessionStorage.removeItem("sfMachineDprPath");
      } catch (_) {
        /* ignore */
      }
    }
    if (machineTokenOf(readMachinePathCookie()) === rejectedMachineToken) clearCookie("sf_machine_path");
  }

  function isRejectedMachinePath(path) {
    return !!rejectedMachineToken && machineTokenOf(path) === rejectedMachineToken;
  }

  function resolveMachineDprPath() {
    dropRejectedMachinePath();
    const fromServer = normalizeMachinePath(global.SF_MACHINE_DPR_PATH || "");
    if (fromServer && !isRejectedMachinePath(fromServer)) return rememberMachinePath(fromServer);
    let fromStorage = "";
    try {
      fromStorage = normalizeMachinePath(sessionStorage.getItem("sfMachineDprPath") || "");
    } catch (_) {
      fromStorage = "";
    }
    if (fromStorage && !isRejectedMachinePath(fromStorage)) return rememberMachinePath(fromStorage);
    const fromCookie = readMachinePathCookie();
    if (isRejectedMachinePath(fromCookie)) return "";
    return rememberMachinePath(fromCookie);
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
    tab.removeAttribute("href");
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
    route: route,
    follow: follow,
    globalSearch: globalSearch,
    capture: capture,
    normalizeDcReportNo: normalizeDcReportNo,
    normalizeLotNo: normalizeLotNo,
    readPhoto: readPhoto,
    hasNativeScanner: hasNativeScanner,
    scanNative: scanNative,
    rememberMachinePath: rememberMachinePath,
    resolveMachineDprPath: resolveMachineDprPath,
    wireMachineDprTab: wireMachineDprTab,
  };
})(window);
