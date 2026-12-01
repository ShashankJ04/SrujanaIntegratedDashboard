(() => {
  const btn = document.getElementById("m-hub-scan");
  const panel = document.getElementById("hub-cam-panel");
  const readerEl = document.getElementById("hub-reader");
  const statusEl = document.getElementById("hub-scan-status");
  const photo = document.getElementById("hub-scan-photo");
  const closeBtn = document.getElementById("hub-cam-close");
  if (!btn || !panel || !readerEl || !photo) return;

  let scanner = null;
  let scanSession = 0;
  let navigating = false;

  function closeSections() {
    delete document.body.dataset.drawer;
    const sb = document.querySelector(".ti-sidebar");
    sb?.classList.remove("mobile-open");
    if (window.matchMedia("(max-width: 768px)").matches) sb?.setAttribute("inert", "");
    document.querySelector(".ti-mobile-overlay")?.classList.remove("open");
    document.getElementById("m-tabbar-more")?.setAttribute("aria-expanded", "false");
  }

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg || "Hold a machine or bin QR in the frame";
    statusEl.classList.toggle("is-error", !!isError && !!msg);
  }

  function openDestination(raw) {
    if (navigating) return;
    const parsed = window.ShopFloorScan && window.ShopFloorScan.parse(raw);
    if (!parsed) {
      setStatus("That QR is not a machine or bin card. Try again.", true);
      return;
    }
    navigating = true;
    const dest =
      parsed.kind === "machine"
        ? `/machine/${encodeURIComponent(parsed.token)}`
        : `/weighing?card=${encodeURIComponent(parsed.token)}`;
    window.location.assign(dest);
  }

  function liveCameraAllowed() {
    return !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function qrScanner() {
    if (!scanner) {
      scanner = new window.Html5Qrcode("hub-reader", {
        formatsToSupport: [window.Html5QrcodeSupportedFormats.QR_CODE],
        useBarCodeDetectorIfSupported: true,
        verbose: false,
      });
    }
    return scanner;
  }

  async function stopScan() {
    scanSession += 1;
    panel.hidden = true;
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

  async function startScan() {
    closeSections();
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
      photo.click();
      return;
    }
    panel.hidden = false;
    setStatus("Starting camera…");
    scanSession += 1;
    const session = scanSession;
    if (scanner) {
      try {
        if (scanner.isScanning) await scanner.stop();
        scanner.clear();
      } catch (err) {
        console.warn(err);
      }
      scanner = null;
    }
    const onHit = (text) => {
      if (!text || session !== scanSession) return;
      void stopScan();
      openDestination(text);
    };
    const cameras = [
      { facingMode: "environment" },
      { facingMode: "user" },
    ];
    let lastError = null;
    for (const videoConstraints of cameras) {
      if (session !== scanSession) return;
      try {
        await qrScanner().start(
          videoConstraints,
          { fps: 12, qrbox: { width: 220, height: 220 } },
          onHit,
          () => {}
        );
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
    panel.hidden = true;
    setStatus(lastError && /NotAllowed|Permission/i.test(String(lastError.name || lastError.message || lastError))
      ? "Camera access was blocked. Choose a photo of the QR."
      : "No camera was found. Choose a photo of the QR.", true);
    photo.click();
  }

  async function scanPhoto(file) {
    closeSections();
    if (!file) return;
    panel.hidden = false;
    setStatus("Reading the photo…");
    if (!window.ShopFloorScan || !window.ShopFloorScan.readPhoto) {
      setStatus("The QR reader did not load. Refresh the page and try again.", true);
      return;
    }
    try {
      const text = await window.ShopFloorScan.readPhoto(file);
      if (!text) {
        setStatus("No QR in that photo. Try again.", true);
        return;
      }
      openDestination(text);
    } catch (err) {
      setStatus(err.message || "Could not read that photo.", true);
    }
  }

  btn.addEventListener("click", () => {
    void startScan();
  });
  closeBtn?.addEventListener("click", () => {
    void stopScan();
    setStatus("");
  });
  photo.addEventListener("change", async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    try {
      await scanPhoto(file);
    } finally {
      ev.target.value = "";
    }
  });
})();
