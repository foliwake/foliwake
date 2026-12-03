// Helpers for the content-source tests.
import '../isolate-ledger.js';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveSources } from '../../dist/sources/config.js';
import { loadRegistry } from '../../dist/sources/registry.js';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURES = path.join(REPO, 'test', 'sources', 'fixtures');
export const ROAD = path.join(REPO, 'content', 'images', 'road.jpg');

export const COMMUNITY_PACKAGE = '@fixture/foliwake-fixture-pages';
export const FAILING_PACKAGE = 'foliwake-fixture-failing';

export async function tempDir(label = 'sources') {
  return mkdtemp(path.join(os.tmpdir(), `foliwake-${label}-`));
}

/**
 * A deployment directory with the fixture plugins installed as real packages
 * (node_modules/<name>, plus node_modules/foliwake → this repository so the
 * fixtures resolve `foliwake/plugin-helpers` through package exports) and a
 * foliwake.plugins.json naming them. Returns the registry file.
 */
export async function installPlugins(dir, { packages = [COMMUNITY_PACKAGE, FAILING_PACKAGE], registry } = {}) {
  const modules = path.join(dir, 'node_modules');
  await mkdir(modules, { recursive: true });
  const sources = { [COMMUNITY_PACKAGE]: 'community-plugin', [FAILING_PACKAGE]: 'failing-plugin' };
  for (const name of Object.keys(sources)) {
    const target = path.join(modules, ...name.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(FIXTURES, sources[name]), target, { recursive: true });
  }
  await symlink(REPO, path.join(modules, 'foliwake'), 'dir').catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const file = path.join(dir, 'foliwake.plugins.json');
  await writeFile(file, JSON.stringify(registry ?? { version: 1, plugins: packages.map((name) => ({ package: name })) }, null, 2));
  return file;
}

/** The registry of a deployment file (cached per file by the engine). */
export function registryOf(file) {
  return loadRegistry({ env: { FOLIWAKE_PLUGINS: file } });
}

/** A SourceSite (what sync and the content root need) over raw `sources` entries. */
export function makeSite({ dir, sources, registry, id = 'test' }) {
  const resolved = resolveSources(sources, { configDir: dir, registry });
  if (!resolved.ok) throw new Error(resolved.problems.map((p) => `${p.code}: ${p.message}`).join('\n'));
  const stateDir = path.join(dir, 'state');
  return { id, stateDir, dbPath: path.join(stateDir, 'publisher.sqlite'), sources: resolved.sources, lockWaitMs: 2000 };
}

/** Foliwake Markdown for one page; `image` is a reference written as `![alt](image)`. */
export function pageText({ id, pagePath, title = 'Page', body = 'Text.', image = null, extraFrontMatter = '' }) {
  return `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\n${extraFrontMatter}---\n\n# ${title}\n\n${body}\n${image ? `\n![${title}](${image})\n` : ''}`;
}

export async function writePage(root, file, page) {
  const absolute = path.join(root, ...file.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, pageText(page));
}

/** A Markdown folder with `pages` ({ file, id, pagePath, title, body, image }) and the demo image at `images/road.jpg`. */
export async function makeFolder(root, pages, { imageAt = 'images/road.jpg' } = {}) {
  await mkdir(path.join(root, path.dirname(imageAt)), { recursive: true });
  await cp(ROAD, path.join(root, imageAt));
  for (const { file, ...page } of pages) await writePage(root, file, page);
  return root;
}

/** Upstream data of the community fixture plugin, with the demo image as `road.jpg`. */
export async function writeFixturePages(dir, data) {
  await mkdir(dir, { recursive: true });
  await cp(ROAD, path.join(dir, 'road.jpg'));
  const file = path.join(dir, 'pages.json');
  await writeFile(file, JSON.stringify(data, null, 2));
  return file;
}

/** Every file below `dir` → bytes (for byte-identity checks), or {} when it is missing. */
export async function treeBytes(dir, prefix = []) {
  const out = {};
  let entries;
  try {
    entries = await readdir(path.join(dir, ...prefix), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const name = [...prefix, entry.name];
    if (entry.isDirectory()) Object.assign(out, await treeBytes(dir, name));
    else out[name.join('/')] = (await readFile(path.join(dir, ...name))).toString('base64');
  }
  return out;
}

export async function bytesOrNull(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export const removeDir = (dir) => rm(dir, { recursive: true, force: true });

/**
 * A published-pages reader (what the CLI reads from a bucket) over a fixed
 * list: `[{ page_id, path, channel = 'live', generation = 1, current = true }]`.
 * The heads are synthesized per channel (site release `sr_<channel>_<generation>`).
 */
export function pagesReader(pages = []) {
  return async () => {
    const out = { heads: { live: null, preview: null }, pages: [] };
    for (const p of pages) {
      const channel = p.channel ?? 'live';
      const generation = p.generation ?? 1;
      const head = out.heads[channel];
      if (!head || head.generation < generation) out.heads[channel] = { channel, site_release: `sr_${channel}_${generation}`, generation };
      out.pages.push({ page_id: p.page_id, path: p.path, channel, generation, current: p.current ?? true });
    }
    return out;
  };
}

/** Nothing published (a fresh bucket). */
export const NO_PUBLISHED = pagesReader([]);

/** Gives a state database publisher history (as a real publisher would have), so it counts as the site's own. */
export async function markPublisherHistory(dbPath) {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS operations (operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, intent TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, message TEXT)');
  db.prepare("INSERT OR IGNORE INTO operations VALUES ('op_test', 'publish', 'done', '{}', 't', 't', NULL)").run();
  db.close();
}

/** A registry with exactly these inline plugins (no package loading). */
export function inlineRegistry(...plugins) {
  const map = new Map(plugins.map((plugin) => [plugin.descriptor.id, { id: plugin.descriptor.id, package: null, packageVersion: plugin.descriptor.packageVersion, apiVersion: 1, normalizationVersion: plugin.descriptor.normalizationVersion, bundled: false, descriptor: plugin.descriptor, plugin }]));
  return { file: null, apiVersion: 1, plugins: map, planned: [], disabled: [], unavailable: [], problems: [], get: (id) => map.get(id) ?? null, plannedEntry: () => null, disabledEntry: () => null, stateOf: (id) => (map.has(id) ? 'installed' : 'unregistered'), unavailableReason: (id) => (map.has(id) ? null : `plugin "${id}" is not registered`) };
}
