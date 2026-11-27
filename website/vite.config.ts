import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const partialsDir = resolve(import.meta.dirname, "src/partials");

/** Inlines `<!-- @include name.html -->` from src/partials at build and dev time (static HTML, no runtime). */
function includePartials(): Plugin {
  const expand = (html: string, depth = 0): string =>
    html.replace(/<!--\s*@include\s+([\w.-]+\.html)\s*-->/g, (_m, name: string) => {
      if (depth > 4) throw new Error(`include depth exceeded at ${name}`);
      return expand(readFileSync(resolve(partialsDir, name), "utf8"), depth + 1);
    });
  return {
    name: "include-partials",
    transformIndexHtml: { order: "pre", handler: (html) => expand(html) },
    configureServer(server) {
      server.watcher.add(partialsDir);
      server.watcher.on("change", (file) => {
        if (file.startsWith(partialsDir)) server.ws.send({ type: "full-reload" });
      });
    },
  };
}

/** Emit absolute sharing URLs only after the owner confirms the production origin. */
function siteMetadata(): Plugin {
  return {
    name: "site-metadata",
    transformIndexHtml(html) {
      const value = process.env.SITE_URL;
      if (!value) return html;
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        throw new Error("SITE_URL must be an HTTPS origin with no credentials, path, query or fragment");
      }
      const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
      const origin = escape(url.href);
      // FormSubmit can identify the form even with our no-referrer policy.
      html = html.replace("<!-- @feedback-url -->", `<input type="hidden" name="_url" value="${origin}" />`);
      return { html, tags: [
        { tag: "link", attrs: { rel: "canonical", href: origin }, injectTo: "head" },
        { tag: "meta", attrs: { property: "og:url", content: origin }, injectTo: "head" },
        { tag: "meta", attrs: { property: "og:image", content: `${origin}social-preview.png` }, injectTo: "head" },
        { tag: "meta", attrs: { name: "twitter:image", content: `${origin}social-preview.png` }, injectTo: "head" },
      ] };
    },
  };
}

export default defineConfig({
  base: "/",
  plugins: [includePartials(), siteMetadata()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
});
