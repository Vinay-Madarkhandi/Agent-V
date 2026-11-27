import "./styles.css";
import { initTheme } from "./theme";
import { initReveal, initNav, initCopy } from "./page";
import { initHero } from "./hero";
import { initTimeline } from "./timeline";
import { initArchitecture, initDeployment, initInterfaces, initLoop } from "./diagram";
import { initWalkthrough } from "./walkthrough";
import { initMemory } from "./memory";
import { initProject } from "./project";
import { initSorter } from "./sorter";
import { initLab } from "./lab";
import { initGenericTabs } from "./tabs";
import { initInstall } from "./install";
import { initScreens } from "./screens";

const inits: [string, () => void][] = [
  ["theme", initTheme], ["nav", initNav], ["reveal", initReveal], ["copy", initCopy], ["hero", initHero],
  ["timeline", initTimeline], ["interfaces", initInterfaces], ["architecture", initArchitecture], ["walkthrough", initWalkthrough],
  ["memory", initMemory], ["project", initProject], ["sorter", initSorter], ["loop", initLoop],
  ["lab", initLab], ["tabs", initGenericTabs], ["install", initInstall], ["deployment", initDeployment],
  ["screens", initScreens],
];

// Each enhancement is independent: one failing leaves the others, and the static content, intact.
for (const [name, init] of inits) {
  try {
    init();
  } catch (err) {
    console.error(`[site] ${name} enhancement failed`, err);
  }
}
