/** Login page Scan button: the shared camera flow, then the shared routing rule.
 *  Nobody is signed in yet, so the server decides what each code opens after sign-in. */
(() => {
  const statusEl = document.getElementById("login-scan-status");
  const scanBtn = document.getElementById("login-scan-btn");
  if (!scanBtn || !window.ShopFloorScan) return;

  let navigating = false;

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("is-error", !!isError && !!msg);
  }

  scanBtn.addEventListener("click", async () => {
    if (navigating) return;
    setStatus("");
    let text = "";
    try {
      text = await window.ShopFloorScan.capture({ hint: "Hold a machine, bin, lot, DC or QA QR inside the frame" });
    } catch (err) {
      setStatus(err.message || "Could not scan.", true);
      return;
    }
    if (!text) return;
    const hit = window.ShopFloorScan.route(text, "login");
    if (!hit.dest) {
      setStatus("That is not a machine, bin, lot, DC or QA QR. Try again.", true);
      return;
    }
    navigating = true;
    setStatus("Opening\u2026");
    window.location.assign(hit.dest);
  });
})();
