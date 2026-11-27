// Validate the public artifact, rather than importing any Agent V application code.
import assert from "node:assert/strict";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const publicFiles = new Set([
  "index.html", "favicon.svg", "theme-init.js", "social-preview.png",
  "screens/agent-v-status.png", "screens/t3-agent-v.png",
]);
const files = [];
function inspect(dir, prefix = "") {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name), rel = prefix + name, stat = lstatSync(path);
    assert(!stat.isSymbolicLink(), `Symlink in public output: ${rel}`);
    if (stat.isDirectory()) inspect(path, `${rel}/`);
    else {
      assert(publicFiles.has(rel) || /^assets\/[\w-]+\.(js|css)$/.test(rel), `Unexpected public file: ${rel}`);
      files.push(rel);
    }
  }
}
inspect(dist);
const html = readFileSync(join(dist, "index.html"), "utf8");
assert(!/github\.com\/vinaymadarkhandi\/Agent-V|vinaymadarkhandi\.github\.io/.test(html), "Private install or obsolete Pages link");
assert(html.includes("Source-code release upcoming"));
assert(!html.includes("<!-- @include"), "Unexpanded documentation partial");
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
for (const [, ref] of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
  if (ref.startsWith("#")) { assert(ids.has(ref.slice(1)), `Broken anchor: ${ref}`); continue; }
  if (/^(https?:|mailto:|data:)/.test(ref)) continue;
  assert(files.includes(ref.replace(/^\.?\//, "")), `Missing public asset: ${ref}`);
}
const feedbackAction = html.match(/<form[^>]+action="([^"]+)"[^>]+method="POST"/)?.[1];
assert(feedbackAction, "Missing native feedback POST form");
const feedbackUrl = new URL(feedbackAction);
assert.equal(feedbackUrl.origin, "https://formsubmit.co");
assert(feedbackUrl.pathname.length > 1, "Missing feedback recipient");
assert(/form-action https:\/\/formsubmit\.co/.test(html), "CSP blocks feedback");
assert(!/name="_captcha"/.test(html), "Keep FormSubmit's default CAPTCHA enabled");
assert(html.includes('name="_honey"'), "Missing feedback spam trap");
assert(html.includes('aria-describedby="feedback-privacy"'), "Missing feedback privacy notice");
const config = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
assert.equal(config.outputDirectory, "dist");
assert(!Object.hasOwn(config, "public"), "Unsupported Vercel configuration property: public");
assert(!config.functions && !config.rewrites, "This deployment should remain static");
if (process.env.SITE_URL) {
  const origin = new URL(process.env.SITE_URL).href;
  assert(html.includes(`rel="canonical" href="${origin}"`));
  assert(html.includes(`property="og:url" content="${origin}"`));
  assert(html.includes(`property="og:image" content="${origin}social-preview.png"`));
  assert(html.includes(`name="twitter:image" content="${origin}social-preview.png"`));
  assert(html.includes(`name="_url" value="${origin}"`), "Missing feedback origin for no-referrer submissions");
} else {
  assert(!html.includes('rel="canonical"'), "Do not invent an unconfirmed production URL");
  assert(!html.includes('property="og:url"'));
}
for (const file of files.filter(f => /\.(html|css|js|svg)$/.test(f))) {
  const content = readFileSync(join(dist, file), "utf8");
  assert(!/sourceMappingURL=|\/Users\/admin\b|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----|sk-ant-[A-Za-z0-9_-]{20,}/.test(content), `Private data or source map in ${file}`);
}
console.log(`Public artifact verified: ${files.length} files; local assets, anchors, metadata, feedback and static-only output pass.`);
