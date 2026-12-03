// Theme: "system" follows prefers-color-scheme (palette.css); "light" or "dark" sets data-theme on <html>.
// Loaded in <head> so the stored choice applies before the first paint.
(function () {
  var root = document.documentElement;
  root.classList.remove("no-js");
  var KEY = "fleetmind-theme";
  function stored() { try { return localStorage.getItem(KEY) || "system"; } catch (e) { return "system"; } }
  function apply(choice) {
    if (choice === "light" || choice === "dark") root.setAttribute("data-theme", choice);
    else root.removeAttribute("data-theme");
    document.querySelectorAll(".theme-switch button").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.dataset.theme === choice));
    });
  }
  apply(stored());

  document.addEventListener("DOMContentLoaded", function () {
    apply(stored());
    document.querySelectorAll(".theme-switch button").forEach(function (b) {
      b.addEventListener("click", function () {
        try { localStorage.setItem(KEY, b.dataset.theme); } catch (e) {}
        apply(b.dataset.theme);
      });
    });

    document.querySelectorAll("[data-copy]").forEach(function (btn) {
      var src = document.getElementById(btn.dataset.copy);
      var status = document.getElementById(btn.dataset.copy + "-status");
      btn.addEventListener("click", function () {
        if (!navigator.clipboard) { status.textContent = "Copy is not available here. Select the text instead."; return; }
        navigator.clipboard.writeText(src.textContent.trim()).then(
          function () { status.textContent = "Copied to the clipboard."; },
          function () { status.textContent = "Could not copy. Select the text instead."; }
        );
      });
    });
  });
})();
