// Learning signals: each row of the static table becomes a button; choosing one files it into its bin with a
// short movement from the button to the bin (transform only) and explains why.
import { reducedMotion } from "./motion";

const BIN_LABEL: Record<string, string> = { candidate: "Candidate", withheld: "Withheld", association: "Association only" };
const TAG: Record<string, string> = { candidate: "tag tag--accent", withheld: "tag tag--fail", association: "tag tag--neutral" };

export function initSorter(): void {
  const root = document.querySelector<HTMLElement>("[data-sorter]");
  const table = root?.querySelector<HTMLTableElement>("[data-sorter-table]");
  const list = root?.querySelector<HTMLUListElement>("[data-sorter-list]");
  const verdict = root?.querySelector<HTMLElement>("[data-sorter-verdict]");
  if (!root || !table || !list || !verdict) return;
  const bins = new Map([...root.querySelectorAll<HTMLElement>(".bin[data-bin]")].map((b) => [b.dataset.bin!, b.querySelector("ul")!]));
  const rows = [...table.querySelectorAll<HTMLTableRowElement>("tbody tr")];
  const buttons: HTMLButtonElement[] = [];

  rows.forEach((row, idx) => {
    const [obs, , why] = [...row.cells];
    const bin = row.dataset.bin ?? "withheld";
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "signal-btn";
    btn.setAttribute("aria-pressed", "false");
    const label = document.createElement("span");
    label.innerHTML = obs?.innerHTML ?? "";
    const tag = document.createElement("span");
    tag.className = TAG[bin] ?? "tag";
    tag.textContent = BIN_LABEL[bin] ?? bin;
    btn.append(label, tag);
    btn.addEventListener("click", () => choose(idx, btn, bin, obs?.textContent ?? "", why?.innerHTML ?? ""));
    li.appendChild(btn);
    list.appendChild(li);
    buttons.push(btn);
  });

  const filed = new Set<number>();
  function choose(idx: number, btn: HTMLButtonElement, bin: string, obsText: string, whyHtml: string): void {
    buttons.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
    btn.classList.add("is-sorted");
    verdict!.innerHTML = `<p><span class="${TAG[bin]}">${BIN_LABEL[bin]}</span></p><p style="margin-top:8px">${whyHtml}</p>`;
    if (filed.has(idx)) return;
    filed.add(idx);
    const target = bins.get(bin);
    if (!target) return;
    const chip = document.createElement("li");
    chip.textContent = obsText.length > 72 ? `${obsText.slice(0, 70)}…` : obsText;
    target.appendChild(chip);
    if (reducedMotion()) return;
    const a = btn.getBoundingClientRect();
    const b = chip.getBoundingClientRect();
    chip.animate(
      [{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(0.96)`, opacity: 0.2 }, { transform: "none", opacity: 1 }],
      { duration: 520, easing: "cubic-bezier(.2,.7,.2,1)" },
    );
  }

  const all = document.createElement("button");
  all.type = "button";
  all.className = "btn";
  all.textContent = "Sort all observations";
  all.style.marginTop = "12px";
  all.addEventListener("click", () => {
    rows.forEach((row, idx) => {
      if (filed.has(idx)) return;
      filed.add(idx);
      buttons[idx]?.classList.add("is-sorted");
      const chip = document.createElement("li");
      const t = row.cells[0]?.textContent ?? "";
      chip.textContent = t.length > 72 ? `${t.slice(0, 70)}…` : t;
      bins.get(row.dataset.bin ?? "")?.appendChild(chip);
    });
    verdict.innerHTML = "<p>All observations sorted. Only engineer decisions and engineer-confirmed observations become candidates, and candidates still bind nothing until accepted.</p>";
  });
  list.after(all);
}
