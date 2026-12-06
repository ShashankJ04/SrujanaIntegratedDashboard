(() => {
  const camPanel = document.getElementById("login-cam-panel");
  const readerEl = document.getElementById("login-reader");
  const statusEl = document.getElementById("login-scan-status");
  const photoInput = document.getElementById("login-scan-photo");
  const scanBtn = document.getElementById("login-scan-btn");
  const closeBtn = document.getElementById("login-cam-close");
  // Live camera needs a secure context; on HTTP the Scan button uses photo fallback.
  if (!camPanel || !readerEl || !scanBtn || !photoInput) return;

  let scanner = null;
  let scanSession = 0;
  let liveStream = null;
  let barcodeReader = null;
  let navigating = false;

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isError && !!msg);
  }

  function destinationFromScan(raw) {
    if (window.ShopFloorScan && window.ShopFloorScan.parse) {
      const parsed = window.ShopFloorScan.parse(raw);
      const path = window.ShopFloorScan.destinationFor(parsed);
      if (path) return `${window.location.origin}${path}`;
    }
    const text = String(raw || "").trim();
    if (!text) return null;
    try {
      const url = new URL(text, window.location.href);
      const path = url.pathname || "";
      const machine = path.match(/^\/machine\/([^/]+)\/?$/i);
      if (machine && machine[1]) {
        return `${window.location.origin}/machine/${decodeURIComponent(machine[1])}`;
      }
      const bin = path.match(/^\/bin\/([^/]+)\/?$/i);
      if (bin && bin[1]) {
        return `${window.location.origin}/bin/${decodeURIComponent(bin[1])}`;
      }
      const dc = path.match(/^\/dc\/(.+?)\/?$/i);
      if (dc && dc[1]) {
        return `${window.location.origin}/inward?dc=${encodeURIComponent(decodeURIComponent(dc[1]))}`;
      }
    } catch (err) {
      /* not a URL — try path-only below */
    }
    const pathOnly = text.match(/^\/?(machine|bin)\/([^/?#]+)\/?$/i);
    if (pathOnly) {
      return `${window.location.origin}/${pathOnly[1].toLowerCase()}/${decodeURIComponent(pathOnly[2])}`;
    }
    if (/^DC\/\d+\/\d{2}-\d{2}\/\d+$/i.test(text)) {
      return `${window.location.origin}/inward?dc=${encodeURIComponent(text)}`;
    }
    return null;
  }

  function openDestination(raw) {
    if (navigating) return;
    const dest = destinationFromScan(raw);
    if (!dest) {
      setStatus("That QR is not a machine, bin, or DC. Try again.", true);
      return;
    }
    navigating = true;
    setStatus("Opening…");
    window.location.assign(dest);
  }

  function qrScanner() {
    if (!scanner) {
      scanner = new window.Html5Qrcode("login-reader", {
        formatsToSupport: [window.Html5QrcodeSupportedFormats.QR_CODE],
        useBarCodeDetectorIfSupported: true,
        verbose: false,
      });
    }
    return scanner;
  }

  function stopLiveStream() {
    if (!liveStream) return;
    liveStream.getTracks().forEach((track) => track.stop());
    liveStream = null;
    const video = readerEl.querySelector("video");
    if (video) {
      video.srcObject = null;
      video.remove();
    }
  }

  async function stopScan(opts = {}) {
    scanSession += 1;
    if (!opts.keepPanel) camPanel.hidden = true;
    stopLiveStream();
    if (!scanner) return;
    try {
      if (scanner.isScanning) await scanner.stop();
    } catch (err) {
      console.warn(err);
    }
    try {
      scanner.clear();
    } catch (err) {
      console.warn(err);
    }
  }

  function cameraDenied(err) {
    const text = String((err && (err.name || err.message)) || err || "");
    return /NotAllowed|Permission/i.test(text);
  }

  function liveCameraAllowed() {
    return !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  async function openCamera(attempts) {
    let lastError = null;
    for (const video of attempts) {
      try {
        return await navigator.mediaDevices.getUserMedia({ video, audio: false });
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("No camera");
  }

  function nativeReader() {
    if (!("BarcodeDetector" in window)) return null;
    if (barcodeReader) return barcodeReader;
    try {
      barcodeReader = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch (err) {
      return null;
    }
    return barcodeReader;
  }

  async function startNativeScan(session) {
    const reader = nativeReader();
    if (!reader) return false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    readerEl.replaceChildren(video);
    const stream = await openCamera([
      { facingMode: { ideal: "environment" }, width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 } },
      { facingMode: "environment" },
      { facingMode: "user" },
    ]);
    if (session !== scanSession) {
      stream.getTracks().forEach((track) => track.stop());
      return true;
    }
    liveStream = stream;
    video.srcObject = stream;
    await video.play();
    setStatus("");
    const loop = async () => {
      if (session !== scanSession) return;
      try {
        if (video.readyState >= 2 && video.videoWidth) {
          const codes = await reader.detect(video);
          const raw = codes[0] && codes[0].rawValue;
          if (raw && session === scanSession) {
            void stopScan();
            openDestination(raw);
            return;
          }
        }
      } catch (err) {
        if (session !== scanSession) return;
        console.warn(err);
        stopLiveStream();
        startLibraryScan(session);
        return;
      }
      if (session === scanSession) setTimeout(loop, 100);
    };
    loop();
    return true;
  }

  async function startLibraryScan(session) {
    if (session !== scanSession) return;
    if (!window.Html5Qrcode) {
      camPanel.hidden = true;
      setStatus("The QR reader did not load. Refresh the page and try Scan again.", true);
      return;
    }
    const scanConfig = (facingMode, capSize) => ({
      fps: 12,
      disableFlip: true,
      qrbox: (width, height) => {
        const edge = Math.max(160, Math.floor(Math.min(width, height) * 0.7));
        return { width: edge, height: edge };
      },
      videoConstraints: capSize
        ? { facingMode, width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 } }
        : { facingMode },
    });
    const onHit = (text) => {
      if (!text || session !== scanSession) return;
      void stopScan();
      openDestination(text);
    };
    const cameras = [scanConfig("environment", true), scanConfig("environment", false), scanConfig("user", false)];
    let lastError = null;
    for (const config of cameras) {
      if (session !== scanSession) return;
      try {
        await qrScanner().start(config.videoConstraints, config, onHit, () => {});
        if (session !== scanSession) {
          await stopScan();
          return;
        }
        setStatus("");
        return;
      } catch (err) {
        lastError = err;
        try {
          if (scanner && scanner.isScanning) await scanner.stop();
        } catch (stopErr) {
          console.warn(stopErr);
        }
      }
    }
    if (session !== scanSession) return;
    camPanel.hidden = true;
    setStatus(
      cameraDenied(lastError)
        ? "Camera access was blocked. Allow it in the browser, or choose a photo of the QR."
        : "No camera was found. Choose a photo of the QR instead.",
      true
    );
  }

  async function startScan() {
    if (window.ShopFloorScan && window.ShopFloorScan.hasNativeScanner()) {
      try {
        const text = await window.ShopFloorScan.scanNative();
        if (text) openDestination(text);
      } catch (err) {
        setStatus(err.message || "Could not scan.", true);
      }
      return;
    }
    if (!liveCameraAllowed()) {
      photoInput.click();
      return;
    }
    // Show the fixed-size overlay first so the sheet does not grow when video attaches.
    camPanel.hidden = false;
    setStatus("Starting camera…");
    await stopScan({ keepPanel: true });
    const session = scanSession;
    camPanel.hidden = false;
    readerEl.replaceChildren();
    setStatus("Allow camera access to scan the QR.");
    if (nativeReader()) {
      try {
        if (await startNativeScan(session)) return;
      } catch (err) {
        if (session !== scanSession) return;
        stopLiveStream();
        if (cameraDenied(err)) {
          camPanel.hidden = true;
          setStatus("Camera access was blocked. Allow it in the browser, or choose a photo of the QR.", true);
          return;
        }
      }
    }
    await startLibraryScan(session);
  }

  async function scanPhoto(file) {
    if (!file) return;
    setStatus("Reading the photo…");
    await stopScan();
    if (!window.ShopFloorScan || !window.ShopFloorScan.readPhoto) {
      setStatus("The QR reader did not load. Refresh the page and try again.", true);
      return;
    }
    try {
      const text = await window.ShopFloorScan.readPhoto(file);
      if (!text) {
        setStatus("No QR in that photo. Move closer so the code is in the picture, then try again.", true);
        return;
      }
      setStatus("");
      openDestination(text);
    } catch (err) {
      setStatus(err.message || "Could not read that photo.", true);
    }
  }

  scanBtn.addEventListener("click", () => {
    void startScan();
  });
  closeBtn.addEventListener("click", () => {
    void stopScan();
    setStatus("");
  });
  photoInput.addEventListener("change", async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    try {
      await scanPhoto(file);
    } finally {
      ev.target.value = "";
    }
  });
})();
