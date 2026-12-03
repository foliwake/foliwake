// Shared helpers for content tests (Worker A).
import '../isolate-ledger.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromHtml } from 'hast-util-from-html';
import { buildSite } from '../../dist/content/index.js';

export const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/content');

export function fixtureCwd(name) {
  return path.join(FIXTURES, name);
}

export function build(name, options = {}) {
  return buildSite({ cwd: fixtureCwd(name), ...options });
}

export function page(site, source) {
  const found = site.pages.find((p) => p.source === source);
  if (!found) throw new Error(`No page ${source}; have ${site.pages.map((p) => p.source).join(', ')}`);
  return found;
}

/** Parsed DOM without positions and whitespace-only text nodes (§4.4 comparison rule). */
export function dom(html) {
  const strip = (node) => {
    if (node.type === 'text') return { type: 'text', value: node.value };
    const children = (node.children ?? [])
      .filter((child) => !(child.type === 'text' && /^\s*$/.test(child.value)))
      .filter((child) => child.type !== 'comment')
      .map(strip);
    if (node.type === 'element') return { type: 'element', tagName: node.tagName, properties: { ...node.properties }, children };
    return { type: node.type, children };
  };
  return strip(fromHtml(html, { fragment: true }));
}

/** `file:line:col CODE` keys for compact assertions. */
export function keys(diagnostics) {
  return diagnostics.map((d) => `${d.file}:${d.line}:${d.column} ${d.code}`);
}

export function codes(diagnostics) {
  return diagnostics.map((d) => d.code);
}

/** Walks a hast tree (from `dom`) calling `fn(node, parent)` for every element. */
export function walkElements(node, fn, parent = null) {
  if (node.type === 'element') fn(node, parent);
  for (const child of node.children ?? []) walkElements(child, fn, node.type === 'element' ? node : parent);
}
