// Writes the static mockup pages next to style.css. No dependencies:
//   node docs/mockups-clean/src/build.mjs
// Each module in pages/ exports a list of { file, group, name, purpose, html }.
// index.html is built from that list, so every screen is on it.

import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { indexPage } from './index.mjs';

const out = new URL('../', import.meta.url);
const pagesDir = new URL('./pages/', import.meta.url);
let failed = false;
const fail = (msg) => { failed = true; console.error(`error: ${msg}`); };

const pages = [];
for (const f of readdirSync(pagesDir).filter((n) => n.endsWith('.mjs')).sort()) {
  try {
    pages.push(...(await import(new URL(f, pagesDir))).default);
  } catch (e) {
    fail(`${f}: ${e.message}`);
  }
}
pages.push({ file: 'index.html', html: indexPage(pages) });

// Self-check: unique files, one h1 per page, every local link lands on a page that exists.
const files = new Set();
for (const p of pages) {
  if (files.has(p.file)) fail(`${p.file}: defined twice`);
  files.add(p.file);
}
const missing = new Map();
for (const p of pages) {
  const h1 = p.html.match(/<h1[\s>]/g)?.length ?? 0;
  if (h1 !== 1) fail(`${p.file}: ${h1} h1 elements, expected 1`);
  for (const [, href] of p.html.matchAll(/(?:href|src)="([^"#?]+\.html)[^"]*"/g)) {
    if (!href.startsWith('../') && !files.has(href)) missing.set(href, (missing.get(href) ?? new Set()).add(p.file));
  }
  if (p.file !== 'index.html' && !(p.group && p.name && p.purpose)) fail(`${p.file}: needs group, name and purpose for the index`);
}
for (const [href, from] of missing) fail(`link to missing page ${href} (from ${from.size} pages, first: ${[...from][0]})`);

for (const f of readdirSync(out)) if (f.endsWith('.html')) rmSync(new URL(f, out));
for (const p of pages) writeFileSync(new URL(p.file, out), p.html);
console.log(`${pages.length} pages written to ${fileURLToPath(out)}`);
if (failed) process.exit(1);
