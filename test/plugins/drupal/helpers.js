// Test helpers of the drupal connector (step 1). TEST-ONLY.
//
// The connector is a plugin PACKAGE: the tests install a copy of
// plugins/drupal as a real package (<tmp>/node_modules/@foliwake/drupal, plus
// node_modules/foliwake → this repository) and import it from there, or load
// it through the engine's registry (foliwake.plugins.json).
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as engineValidate from '../../../dist/sources/plugin-testing.js';
import { FakeDrupal } from './fake-drupal.js';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const PLUGIN_SOURCE = path.join(REPO, 'plugins', 'drupal');
export const PACKAGE_NAME = '@foliwake/drupal';
export const ROAD = readFileSync(path.join(REPO, 'content', 'images', 'road.jpg'));
export { engineValidate, FakeDrupal };

/** Installs the connector package into `dir`; returns { packageDir, registryFile }. */
export async function installPlugin(dir) {
  const modules = path.join(dir, 'node_modules');
  const packageDir = path.join(modules, ...PACKAGE_NAME.split('/'));
  await mkdir(path.dirname(packageDir), { recursive: true });
  await cp(PLUGIN_SOURCE, packageDir, { recursive: true });
  await symlink(REPO, path.join(modules, 'foliwake'), 'dir').catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // The plugin's runtime dependencies (parse5) as a deployment install would provide them: the
  // repository's own copy, pinned to the same exact version by its lockfile (root devDependency).
  const { dependencies = {} } = JSON.parse(readFileSync(path.join(PLUGIN_SOURCE, 'package.json'), 'utf8'));
  for (const name of Object.keys(dependencies)) {
    await symlink(path.join(REPO, 'node_modules', ...name.split('/')), path.join(modules, ...name.split('/')), 'dir').catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const registryFile = path.join(dir, 'foliwake.plugins.json');
  await writeFile(registryFile, JSON.stringify({ version: 1, plugins: [{ package: PACKAGE_NAME }] }, null, 2));
  return { packageDir, registryFile };
}

const installRoot = await mkdtemp(path.join(os.tmpdir(), 'foliwake-drupal-install-'));
process.on('exit', () => rmSync(installRoot, { recursive: true, force: true }));
export const installed = await installPlugin(installRoot);
const entry = await import(pathToFileURL(path.join(installed.packageDir, 'dist', 'index.js')).href);
export const { createPlugin, descriptor } = entry;
export const convertModule = await import(pathToFileURL(path.join(installed.packageDir, 'dist', 'lib', 'temporary-markdown', 'convert.js')).href);
export const htmlModule = await import(pathToFileURL(path.join(installed.packageDir, 'dist', 'lib', 'temporary-markdown', 'html.js')).href);
export const settingsModule = await import(pathToFileURL(path.join(installed.packageDir, 'dist', 'lib', 'settings.js')).href);

export const tempDir = (label = 'drupal') => mkdtemp(path.join(os.tmpdir(), `foliwake-drupal-${label}-`));
export const removeDir = (dir) => (dir ? rm(dir, { recursive: true, force: true }) : undefined);

// A small decodable PNG.
/** A decodable PNG; `level` 0 stores the pixels uncompressed (the size then depends only on the dimensions). */
export function makePng(width, height, pixel, level = 6) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) raw.set(pixel(x, y), y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))]);
}
export const PNG = makePng(8, 8, (x, y) => [x * 30, y * 30, 120]);

export function logger() {
  const lines = [];
  return { lines, info: (m) => lines.push(`info ${m}`), warn: (m) => lines.push(`warn ${m}`) };
}

/** An OperationContext over `fetch` (the fake Drupal's by default). */
export function makeOp(fetch, overrides = {}) {
  return {
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    limits: { maxItems: 1000, maxPageBytes: 1 << 20, maxMediaBytes: 10 << 20, maxRequests: 1000 },
    scratchDir: path.join(os.tmpdir(), 'drupal-never-writes-here'),
    fetch,
    logger: logger(),
    ...overrides,
  };
}

export function ok(result, what) {
  assert.equal(result.ok, true, `${what}: ${result.ok ? '' : result.problem}`);
  return result.value;
}

export const SETTINGS = Object.freeze({ baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }, { langcode: 'es' }] });

/** A session over `drupal` (a FakeDrupal) with `settings`. */
export async function open(drupal, settings = SETTINGS, { credentials = {}, registerSecret = true } = {}) {
  const plugin = createPlugin();
  assert.deepEqual(plugin.validateConfig(settings), { ok: true });
  const secrets = [];
  const log = logger();
  const session = await plugin.create(settings, { sourceId: 'articles', credentials, logger: log, ...(registerSecret ? { registerSecret: (v) => secrets.push(v) } : {}) });
  return { session, secrets, log, op: (overrides) => makeOp(drupal.fetch, overrides) };
}

/** beginScan + every listItems batch, validated by the engine's validators. */
export async function scanAll(session, op, scope = { kind: 'all' }) {
  const handle = ok(engineValidate.validateScanHandle(await session.beginScan(scope, op())), 'beginScan');
  const items = [];
  let cursor = null;
  let batches = 0;
  for (let i = 0; i < 1000; i += 1) {
    const batch = ok(engineValidate.validateItemBatch(await session.listItems(handle.scanId, cursor, op())), 'listItems');
    batches += 1;
    items.push(...batch.items);
    if (batch.complete) break;
    cursor = batch.next;
  }
  return { handle, items, batches };
}

export async function readPage(session, op, handle, item, pageId = 'page-1') {
  const raw = await session.readPage({ scanId: handle.scanId, nativeId: item.nativeId, pageId, expectedRevision: item.revision }, op());
  return ok(engineValidate.validatePageResult(raw, { nativeId: item.nativeId, pageId }), `readPage ${item.nativeId}`);
}

export async function readMedia(session, op, handle, nativeId, mediaHandle) {
  const raw = await session.readMedia({ scanId: handle.scanId, nativeId, handle: mediaHandle }, op());
  return ok(engineValidate.validateMediaResult(raw), `readMedia ${mediaHandle}`);
}

export const text = (bytes) => Buffer.from(bytes).toString('utf8');

/**
 * A small two-language site: an article with an image media item in en and
 * es, and an en-only article without image that links to the first one.
 */
export function smallSite(drupal = new FakeDrupal()) {
  const fileEn = drupal.addFile({ filename: 'road.jpg', bytes: ROAD });
  const fileEs = drupal.addFile({ filename: 'road.jpg', bytes: ROAD });
  const media = drupal.addMedia({ en: { file: fileEn, alt: 'A road' }, es: { file: fileEs, alt: 'Una carretera' } });
  const first = drupal.addArticle({
    media,
    translations: {
      en: { title: 'Grow herbs', alias: '/articles/grow-herbs', body: '<p>Herbs are <strong>easy</strong> to grow.</p>\n<h2>Basil</h2>\n<p>Basil likes sun.</p>' },
      es: { title: 'Cultiva hierbas', alias: '/articles/cultiva-hierbas', body: '<p>Las hierbas son <em>fáciles</em>.</p>' },
    },
  });
  const second = drupal.addArticle({
    translations: { en: { title: 'Carrots', alias: '/articles/carrots', body: `<p>See <a href="/node/${drupal.nodes.get(first).nid}">the herbs</a>.</p>` } },
  });
  return { drupal, media, fileEn, fileEs, first, second };
}
