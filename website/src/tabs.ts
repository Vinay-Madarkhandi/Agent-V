// Progressive tabs: without JavaScript every [data-panel] is visible with its own heading; with it, a tablist is
// generated from the panels' data-label attributes (roving tabindex, arrow keys, Home/End).

let uid = 0;

export interface TabsApi { select(index: number, focus?: boolean): void; readonly index: number }

export function makeTabs(
  container: HTMLElement,
  panels: HTMLElement[],
  opts: { label: string; vertical?: boolean; listClass?: string; onChange?: (i: number) => void; insertBefore?: Element; render?: (btn: HTMLButtonElement, panel: HTMLElement, i: number) => void },
): TabsApi {
  const list = document.createElement("div");
  list.className = opts.listClass ?? "tablist";
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", opts.label);
  if (opts.vertical) list.setAttribute("aria-orientation", "vertical");
  const base = `tabs-${++uid}`;
  const buttons = panels.map((panel, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = `${base}-tab-${i}`;
    btn.className = "chip-btn";
    btn.setAttribute("role", "tab");
    if (!panel.id) panel.id = `${base}-panel-${i}`;
    btn.setAttribute("aria-controls", panel.id);
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", btn.id);
    panel.tabIndex = 0;
    if (opts.render) opts.render(btn, panel, i);
    else btn.textContent = panel.dataset.label ?? `Tab ${i + 1}`;
    btn.addEventListener("click", () => api.select(i, false));
    btn.addEventListener("keydown", (ev) => {
      const next = opts.vertical ? ["ArrowDown", "ArrowRight"] : ["ArrowRight", "ArrowDown"];
      const prev = opts.vertical ? ["ArrowUp", "ArrowLeft"] : ["ArrowLeft", "ArrowUp"];
      let j = -1;
      if (next.includes(ev.key)) j = (i + 1) % panels.length;
      else if (prev.includes(ev.key)) j = (i - 1 + panels.length) % panels.length;
      else if (ev.key === "Home") j = 0;
      else if (ev.key === "End") j = panels.length - 1;
      if (j >= 0) {
        ev.preventDefault();
        api.select(j, true);
      }
    });
    list.appendChild(btn);
    return btn;
  });
  container.insertBefore(list, opts.insertBefore ?? panels[0] ?? null);

  let index = 0;
  const api: TabsApi = {
    get index() {
      return index;
    },
    select(i: number, focus = false) {
      index = i;
      buttons.forEach((b, k) => {
        const on = k === i;
        b.setAttribute("aria-selected", String(on));
        b.tabIndex = on ? 0 : -1;
        b.classList.toggle("is-past", k < i);
        if (on && focus) b.focus();
      });
      panels.forEach((p, k) => (p.hidden = k !== i));
      opts.onChange?.(i);
    },
  };
  api.select(0);
  return api;
}

export function initGenericTabs(): void {
  document.querySelectorAll<HTMLElement>("[data-tabs]").forEach((c) => {
    if (c.hasAttribute("data-mem-tabs")) return; // wired by memory.ts with a change handler
    const panels = [...c.querySelectorAll<HTMLElement>(":scope > [data-panel]")];
    if (panels.length) makeTabs(c, panels, { label: c.dataset.tabsLabel ?? "Sections" });
  });
}
