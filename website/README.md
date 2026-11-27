# Agent V website

The public, fully static site for Agent V: a single-page interactive technical article (what Agent V is, how the
architecture evolved, one core with three interfaces, the Master Supervisor architecture, a task walkthrough, memory, context/harness/loop
engineering, project orchestration, learning, evaluation, security, installation and daily use, deployment, status
and limitations, open source).

- **Stack:** Vite + plain TypeScript + CSS + hand-built inline SVG. No UI framework, animation library, icon font,
  web fonts, CDN, analytics, cookies, backend or model calls.
- **Dependencies:** `vite` and `typescript` only (dev, exact-pinned, installed with `--min-release-age=7`).
- **Brand:** colours, mark and usage rules come from `../brand/README.md`. `public/favicon.svg` and
  `public/social-preview.png` are copies of `../brand/favicon.svg` and `../brand/social-preview.png`; update them
  together.
- **Content source of truth:** `../docs/ARCHITECTURE.md`, `MEMORY.md`, `LEARNING.md`, `SECURITY.md`, `DEPLOYMENT.md`,
  `../install.sh`, `../src/runtime/main.ts` and `../src/`. Examples on the site are synthetic.

## Develop

```bash
npm ci
npm run dev        # http://127.0.0.1:5173
npm run typecheck  # tsc --noEmit
```

## Build and preview

```bash
npm run build      # type-checks, then writes website/dist/ (relative asset paths, base "./", no source maps)
npm run preview    # serves dist/ on 127.0.0.1
```

## Deploy

`dist/` is self-contained and works from any static host or sub-path. From the repository root, the optional
Docker Compose service serves it read-only on `http://127.0.0.1:8080`. It is documentation only and not part of the
Agent V runtime:

```bash
npm --prefix website ci && npm --prefix website run build
docker compose up -d
docker compose down
```

The site runs under a strict Content-Security-Policy (`script-src 'self'`): there are no inline scripts or inline
event handlers. `public/theme-init.js` applies the saved theme before first paint.

## Layout

| Path | Purpose |
|---|---|
| `index.html` | Page skeleton and meta (Open Graph, Twitter card); sections are included from `src/partials/*.html` at build time (`vite.config.ts`). |
| `src/partials/` | One HTML file per section. All essential content is static HTML, readable without JavaScript. |
| `src/styles.css` | Design tokens (light and dark), layout, diagram styles, reduced-motion rules. |
| `src/*.ts` | Progressive enhancements: theme toggle, timeline tabs, clickable diagrams (interfaces, architecture, deployment, learning loop), task stepper, install stepper, memory tabs, project simulation, signal sorter, mutation lab, screenshots, scroll reveals, copy buttons. |
| `public/` | Favicon, social preview image, the theme initialisation script and `screens/`, copied as-is. |

## Screenshots

The "See it" area in the install section shows `public/screens/t3-agent-v.png` and
`public/screens/agent-v-status.png`. They must be real captures from an isolated zero-quota demo installation, with no
private paths, names or task material visible. A missing file is shown as a neutral "Screenshot pending" box
(`src/screens.ts`). When adding a file, set the `width` and `height` attributes in `src/partials/install.html` to its
pixel size.

## Conventions

- **Progressive enhancement.** Without JavaScript every scenario, step, component description and table is visible
  as static content. Scripts only rearrange it into interactive views.
- **Motion explains behaviour** (packets on real edges, state transitions) and uses only `transform` and `opacity`.
  Looping animations run only while visible and have a pause button; with `prefers-reduced-motion: reduce` nothing
  moves and all information stays visible.
- **Accessibility.** Landmarks, skip link, visible focus, keyboard-operable diagrams and steppers (toggle buttons and
  tabs with arrow-key navigation), `aria-live` step descriptions, `<title>`/`<desc>` on every diagram, WCAG AA contrast
  in both themes.
- **Claims.** Keep implemented mechanism, scripted validation and live effectiveness separate. The Status section's
  wording is fixed; do not add numbers, productivity claims, private details or evaluation material. The repository
  link is a placeholder (`data-repo-url`) until release.
