// Test helpers of the git-markdown connector (on the draft Git
// acquisition API). TEST-ONLY.
//
// The connector is a plugin PACKAGE: it imports `foliwake/plugin-helpers`
// through package exports, exactly like a community plugin. The tests
// therefore install a copy of plugins/git-markdown as a real package
// (<tmp>/node_modules/@foliwake/git-markdown, plus node_modules/foliwake →
// this repository) and import it from there, or load it through the
// engine's registry (foliwake.plugins.json) — never through a test entry.
//
// Unit tests drive a session with `createTestRepository` (foliwake/plugin-
// testing: the engine's own request checker and RepositoryAccess semantics
// over an in-memory tree); integration tests use the engine acquisition
// against the forge emulator (test/acquisition/emulator.js).
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as engineValidate from '../../../dist/sources/plugin-testing.js';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const PLUGIN_SOURCE = path.join(REPO, 'plugins', 'git-markdown');
export const PACKAGE_NAME = '@foliwake/git-markdown';
export { engineValidate };

/**
 * Installs the connector package into `dir` (node_modules/@foliwake/git-markdown,
 * a copy) with node_modules/foliwake → this repository, and writes a
 * foliwake.plugins.json naming it. Returns { packageDir, registryFile }.
 */
export async function installPlugin(dir) {
  const modules = path.join(dir, 'node_modules');
  const packageDir = path.join(modules, ...PACKAGE_NAME.split('/'));
  await mkdir(path.dirname(packageDir), { recursive: true });
  await cp(PLUGIN_SOURCE, packageDir, { recursive: true });
  await symlink(REPO, path.join(modules, 'foliwake'), 'dir').catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // The connector's one package dependency (Google code of driveImages, loaded only when configured).
  const googleDocs = path.join(modules, '@foliwake', 'google-docs');
  await symlink(path.join(REPO, 'plugins', 'google-docs'), googleDocs, 'dir').catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const registryFile = path.join(dir, 'foliwake.plugins.json');
  await writeFile(registryFile, JSON.stringify({ version: 1, plugins: [{ package: PACKAGE_NAME }] }, null, 2));
  return { packageDir, registryFile };
}

// One installed copy per test process, imported as a package.
const installRoot = await mkdtemp(path.join(os.tmpdir(), 'foliwake-gm-install-'));
process.on('exit', () => rmSync(installRoot, { recursive: true, force: true }));
export const installed = await installPlugin(installRoot);
const entry = await import(pathToFileURL(path.join(installed.packageDir, 'dist', 'index.js')).href);
export const { createPlugin, descriptor } = entry;
const settingsFile = path.join(installed.packageDir, 'dist', 'lib', 'settings.js');
export const settingsModule = await import(pathToFileURL(settingsFile).href);

export async function tempDir(label = 'gm') {
  return mkdtemp(path.join(os.tmpdir(), `foliwake-gm-${label}-`));
}
export const removeDir = (dir) => (dir ? rm(dir, { recursive: true, force: true }) : undefined);

// Self-made, decodable PNG images (signature, IHDR, IDAT, IEND).
export function makePng(width, height, pixel) {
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
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) raw.set(pixel(x, y), y * (width * 3 + 1) + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
export const PNG = makePng(4, 4, (x, y) => [x * 60, y * 60, 128]);
// Bytes covering many values (NUL, CR, LF, …): binary-exactness checks.
export const BINARY = makePng(64, 64, (x, y) => [(x * 7 + y * 13) % 256, (x * y) % 256, ((x ^ y) * 4) % 256]);
export const LFS = 'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n';

/** A Foliwake Markdown page (`path` defaults to /<id>). */
export const page = (id, title, body = '', { path: pagePath = `/${id}`, extra = '' } = {}) => `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\n${extra}---\n\n# ${title}\n\n${body}\n`;

export function logger() {
  const lines = [];
  return { lines, info: (m) => lines.push(`info ${m}`), warn: (m) => lines.push(`warn ${m}`) };
}

/** An OperationContext; op.fetch is a spy that fails the test if the connector ever calls it. */
export function makeOp(overrides = {}) {
  const fetchCalls = [];
  return {
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    limits: { maxItems: 1000, maxPageBytes: 1 << 20, maxMediaBytes: 10 << 20, maxRequests: 1000 },
    scratchDir: path.join(os.tmpdir(), 'git-markdown-never-writes-here'),
    fetch: async (url) => {
      fetchCalls.push(url);
      throw new Error('git-markdown must not use op.fetch');
    },
    logger: logger(),
    fetchCalls,
    ...overrides,
  };
}

export function ok(result, what) {
  assert.equal(result.ok, true, `${what}: ${result.ok ? '' : result.problem}`);
  return result.value;
}

/**
 * Opens a session over an in-memory repository (createTestRepository): the
 * engine side is the engine's own request checker and access semantics.
 * `engine: false` → a context without requestRepository (an old engine).
 * `access(op, repo)` may replace op.repository (fault injection).
 */
export async function open(tree, settings, options = {}) {
  const { credentials = {}, engine = true, failures, maxBlobBytes, access, context = {}, pluginOptions } = options;
  const plugin = createPlugin(pluginOptions);
  assert.deepEqual(plugin.validateConfig(settings), { ok: true });
  const repo = engineValidate.createTestRepository({ tree, credentials, ...(failures ? { failures } : {}), ...(maxBlobBytes ? { maxBlobBytes } : {}) });
  const log = logger();
  const requests = [];
  const ctx = {
    sourceId: 'help',
    credentials,
    logger: log,
    ...context,
    ...(engine
      ? {
          requestRepository: (request) => {
            requests.push(structuredClone(request));
            repo.requestRepository(request);
          },
        }
      : {}),
  };
  const raw = await plugin.create(settings, ctx);
  repo.endCreate();
  const bind = (op) => {
    if (!engine || 'repository' in op) return op;
    const base = repo.repositoryFor({ signal: op.signal });
    return { ...op, repository: access ? access(base, op) : base };
  };
  const session = {
    checkConnection: (op) => raw.checkConnection(bind(op)),
    beginScan: (scope, op) => raw.beginScan(scope, bind(op)),
    listItems: (scanId, cursor, op) => raw.listItems(scanId, cursor, bind(op)),
    readPage: (request, op) => raw.readPage(request, bind(op)),
    readMedia: (request, op) => raw.readMedia(request, bind(op)),
    close: () => raw.close(),
  };
  return { session, raw, repo, ctx, log, requests };
}

/** beginScan + every listItems batch, all validated by the engine's validators. */
export async function scanAll(session, { scope = { kind: 'all' }, op = makeOp(), listOp = null } = {}) {
  const handle = ok(engineValidate.validateScanHandle(await session.beginScan(scope, op)), 'beginScan');
  const items = [];
  const batches = [];
  let cursor = null;
  for (let i = 0; i < 10_000; i += 1) {
    const raw = await session.listItems(handle.scanId, cursor, listOp ?? makeOp());
    const batch = ok(engineValidate.validateItemBatch(raw), 'listItems');
    batches.push(batch);
    items.push(...batch.items);
    if (batch.complete) break;
    cursor = batch.next;
  }
  return { handle, items, batches };
}

export async function readPage(session, handle, item, pageId = item.nativeId, op = makeOp()) {
  const raw = await session.readPage({ scanId: handle.scanId, nativeId: item.nativeId, pageId, expectedRevision: item.revision }, op);
  return ok(engineValidate.validatePageResult(raw, { nativeId: item.nativeId, pageId }), `readPage ${item.nativeId}`);
}

export async function readMedia(session, handle, nativeId, mediaHandle, op = makeOp()) {
  const raw = await session.readMedia({ scanId: handle.scanId, nativeId, handle: mediaHandle }, op);
  return ok(engineValidate.validateMediaResult(raw), `readMedia ${mediaHandle}`);
}

/** Recursively serializes any value (bytes as latin1) for "a secret never appears" checks. */
export function dump(value) {
  return JSON.stringify(value, (_key, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v instanceof Error ? { name: v.name, message: v.message, stack: v.stack, ...v } : v));
}
