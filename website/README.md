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
npm run build      # type-checks, then writes website/dist/ (root asset paths, base "/", no source maps)
npm run preview    # serves dist/ on 127.0.0.1
```

## Deploy

`dist/` is self-contained and served at the origin root (`/`) on Vercel. From the repository root, the optional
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
  wording is fixed; do not add numbers, productivity claims, private details or evaluation material. The repository remains private; do not add public clone, release or issue-tracker links before source access is announced.

## Vercel deployment from the existing private repository

Import `Vinay-Madarkhandi/Agent-V`; do not create a new repository. Select only this repository when authorizing
Vercel's GitHub integration. The public website is separate from public source distribution.

| Setting | Value |
|---|---|
| Framework preset | Vite |
| Root directory | `website` |
| Include source files outside Root Directory | Off |
| Install command | `npm ci --ignore-scripts --no-audit --no-fund` |
| Build command | `npm run build && npm run verify:build` |
| Output directory | `dist` (relative to `website`) |
| Node.js | 24.x |
| Production branch | `main` |
| Environment variables | `SITE_URL` only, after confirming the production URL |

`website/vercel.json` supplies the build settings and security headers. Do not add the unsupported `public` property to `vercel.json`. Manage deployment access and visibility
through Vercel project settings. The output is static HTML, CSS, website JavaScript, inline SVG, and sanitized images;
there are no functions, runtime credentials, Agent V source imports or runtime-state mounts. Vercel receives
private repository access to build it, but only `website/dist` should be served publicly. Do not change the output
directory to the repository root, `website`, or `.`. Do not add model keys or runtime credentials to this project.
Leave GitHub Pages unconfigured; its existing manual workflow is not used.

1. In Vercel, choose **Add New → Project**, connect GitHub, and import the existing private repository.
2. Apply the settings above and deploy. For a publicly accessible site, check Deployment Protection settings;
   keep previews protected if desired and allow public access to the production website.
3. Confirm the production domain in **Settings → Domains**. Set `SITE_URL` to its HTTPS origin
   (for example, `https://your-confirmed-project.vercel.app/`) in **Settings → Environment Variables**, Production.
   Redeploy so the canonical URL and Open Graph/Twitter image URLs use that confirmed origin. Before this value
   is configured, URL-specific metadata is deliberately omitted rather than pointing to GitHub Pages or a guess.
4. Check the live homepage, assets, diagrams, animations, keyboard controls, and narrow-screen layout. Inspect
   the page source for canonical/social URLs and the response headers for the configured security policy.
5. Submit one test review yourself, check the activation email (including spam), and confirm the FormSubmit link.
   Send another test review and confirm delivery. This activation is required; no FormSubmit account is needed.

### Feedback

The native HTML form posts directly to FormSubmit and works without JavaScript. Default CAPTCHA stays enabled,
and a honeypot adds spam protection. The optional email is for replies. There are no file uploads or public
reviews. FormSubmit processes submissions and forwards them to the maintainer; its privacy policy is linked
beside the submit button. The recipient email is public in the form action. After activation, FormSubmit can
provide an opaque endpoint if the maintainer later wants to hide that address.

Local validation never submits the form or sends email. Validate artifacts with:

```bash
npm run build && npm run verify:build
# Once the real production origin is confirmed:
SITE_URL=https://your-confirmed-project.vercel.app/ npm run build
SITE_URL=https://your-confirmed-project.vercel.app/ npm run verify:build
```

The deployment URL is not confirmed by a local build. End-to-end email delivery requires activation and a real
submission from the deployed site. No live engineering or autonomous-learning effectiveness is claimed.
