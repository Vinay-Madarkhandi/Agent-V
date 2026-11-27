// Applies the saved or system colour theme before first paint and marks the page as scripted.
// A separate file (not inline) so the site works under a strict Content-Security-Policy (script-src 'self').
(function () {
  var d = document.documentElement;
  d.classList.remove("no-js");
  d.classList.add("js");
  try {
    var t = localStorage.getItem("agent-v-theme");
    if (t === "light" || t === "dark") d.setAttribute("data-theme", t);
  } catch (e) { /* storage unavailable: follow the system theme */ }
})();
