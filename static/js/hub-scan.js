/** Home screen Scan button: the shared camera flow, then the shared routing rule. */
(() => {
  const btn = document.getElementById("m-hub-scan");
  if (!btn || !window.ShopFloorScan) return;

  let navigating = false;

  function closeSections() {
    delete document.body.dataset.drawer;
    const sb = document.querySelector(".ti-sidebar");
    sb?.classList.remove("mobile-open");
    if (window.matchMedia("(max-width: 768px)").matches) sb?.setAttribute("inert", "");
    document.querySelector(".ti-mobile-overlay")?.classList.remove("open");
    document.getElementById("m-tabbar-more")?.setAttribute("aria-expanded", "false");
  }

  function say(msg) {
    if (window.PhoneUI && typeof window.PhoneUI.toast === "function") window.PhoneUI.toast(msg);
    else window.alert(msg);
  }

  btn.addEventListener("click", async () => {
    closeSections();
    if (navigating) return;
    let text = "";
    try {
      text = await window.ShopFloorScan.capture({ hint: "Hold a machine, bin, lot, DC or QA QR inside the frame" });
    } catch (err) {
      say(err.message || "Could not scan.");
      return;
    }
    if (!text) return;
    // Home is not a work screen, so every code opens where it is tracked (a machine opens its DPR).
    const hit = window.ShopFloorScan.route(text, "home");
    if (!hit.dest) {
      say("That is not a machine, bin, lot, DC or QA QR.");
      return;
    }
    navigating = true;
    window.location.assign(hit.dest);
  });
})();
