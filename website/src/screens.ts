// "See it" screenshots. A screenshot is shown once its file has loaded; if the file is missing, the figure keeps a
// neutral "Screenshot pending" box. Uses load/error listeners rather than inline handlers (CSP: script-src 'self').
export function initScreens(): void {
  document.querySelectorAll<HTMLElement>("[data-screen]").forEach((fig) => {
    const img = fig.querySelector("img");
    if (!img) return;
    const loaded = (): void => void fig.classList.add("is-loaded");
    const missing = (): void => void fig.classList.add("is-missing");
    if (img.complete && img.currentSrc) {
      if (img.naturalWidth > 0) loaded();
      else missing();
      return;
    }
    img.addEventListener("load", loaded, { once: true });
    img.addEventListener("error", missing, { once: true });
  });
}
