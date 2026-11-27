// Engineering journey: the ordered list of stages becomes a vertical rail of tabs plus one visible stage.
import { makeTabs } from "./tabs";

export function initTimeline(): void {
  const root = document.querySelector<HTMLElement>("[data-timeline]");
  const list = root?.querySelector<HTMLOListElement>("ol.timeline");
  if (!root || !list) return;
  const panels = [...list.querySelectorAll<HTMLElement>(":scope > li[data-panel]")];
  if (!panels.length) return;

  const nav = document.createElement("div");
  nav.className = "tl-nav";
  const prev = document.createElement("button");
  const next = document.createElement("button");
  prev.type = next.type = "button";
  prev.className = next.className = "btn";
  prev.textContent = "Previous stage";
  next.textContent = "Next stage";
  nav.append(prev, next);

  const wrap = document.createElement("div");
  root.appendChild(wrap);
  wrap.appendChild(list);
  wrap.appendChild(nav);

  const tabs = makeTabs(root, panels, {
    label: "Stages of the engineering journey",
    vertical: true,
    listClass: "tl-rail",
    insertBefore: wrap,
    render: (btn, panel, i) => {
      btn.className = "";
      const dot = document.createElement("span");
      dot.className = "dot";
      dot.setAttribute("aria-hidden", "true");
      dot.textContent = String(i + 1);
      const text = document.createElement("span");
      text.textContent = panel.dataset.label ?? "";
      btn.append(dot, text);
    },
    onChange: (i) => {
      prev.disabled = i === 0;
      next.disabled = i === panels.length - 1;
      const rail = root.querySelector<HTMLElement>(".tl-rail");
      const btn = rail?.querySelectorAll<HTMLElement>("button")[i];
      if (rail && btn && rail.scrollWidth > rail.clientWidth) rail.scrollTo({ left: btn.offsetLeft - 16, behavior: "smooth" });
    },
  });
  prev.addEventListener("click", () => tabs.select(Math.max(0, tabs.index - 1)));
  next.addEventListener("click", () => tabs.select(Math.min(panels.length - 1, tabs.index + 1)));
}
