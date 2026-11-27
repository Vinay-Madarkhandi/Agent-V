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

export default defineConfig({
  base: "./",
  plugins: [includePartials()],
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
