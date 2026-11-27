// Page-level enhancements: scroll reveals, current-section highlighting, closing the contents menu, copy buttons.
import { reducedMotion } from "./motion";

export function initReveal(): void {
  const els = document.querySelectorAll<HTMLElement>(".reveal");
  if (reducedMotion() || !("IntersectionObserver" in window)) {
    els.forEach((el) => el.classList.add("is-visible"));
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        e.target.classList.add("is-visible");
        io.unobserve(e.target);
      }
    }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.05 });
  els.forEach((el) => io.observe(el));
  // Anything printed or reached by an in-page link is revealed at once.
  window.addEventListener("beforeprint", () => els.forEach((el) => el.classList.add("is-visible")));
}

export function initNav(): void {
  const links = [...document.querySelectorAll<HTMLAnchorElement>(".site-nav a[href^='#']")];
  const byId = new Map(links.map((a) => [a.getAttribute("href")!.slice(1), a]));
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        links.forEach((a) => a.removeAttribute("aria-current"));
        byId.get(e.target.id)?.setAttribute("aria-current", "true");
      }
    }, { rootMargin: "-45% 0px -50% 0px" });
    document.querySelectorAll<HTMLElement>("main section[id]").forEach((s) => io.observe(s));
  }
  const menu = document.querySelector<HTMLDetailsElement>(".nav-menu");
  menu?.addEventListener("click", (ev) => {
    if ((ev.target as Element).closest("a")) menu.open = false;
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && menu?.open) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
    }
  });
}

export function initCopy(): void {
  document.querySelectorAll<HTMLElement>(".cmd").forEach((box) => {
    const pre = box.querySelector("pre");
    if (!pre) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "copy";
    btn.textContent = "Copy";
    btn.setAttribute("aria-label", `Copy command: ${pre.textContent ?? ""}`);
    btn.addEventListener("click", async () => {
      const text = pre.textContent ?? "";
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        const range = document.createRange();
        range.selectNodeContents(pre);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      btn.textContent = ok ? "Copied" : "Selected";
      window.setTimeout(() => (btn.textContent = "Copy"), 1600);
    });
    box.appendChild(btn);
  });
}
