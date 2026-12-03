// Shared job budgets and the fail-closed Git capability. The download budget, the disk budget and the
// free-space floor were exercised end to end only by the removed Linux-only
// Git transport tests; these cases cover the same engine paths with an
// ordinary plugin (op.fetch, op.scanDir) on every platform. A plugin written
// for the removed transport finds `requestEgress` / `op.egress` absent and
// fails closed with SOURCE_UNSUPPORTED (contract §4.1 MUST 4).
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { checkSourceConnection, syncSource } from '../../dist/sources/coordinator.js';
import { readSelection, sourceDir } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, inlineRegistry, makeSite, removeDir, tempDir } from './helpers.js';

const BODY_BYTES = 300_000;
let server;
let port;
let served = 0;
const dirs = [];
before(async () => {
  server = http.createServer((req, res) => {
    served += 1;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BODY_BYTES });
    res.end(Buffer.alloc(BODY_BYTES, 7));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await Promise.all(dirs.map(removeDir));
});

/**
 * One-page plugin; `scan(op)` runs inside beginScan (download, disk use).
 * `seen` records the session context keys and whether an operation had `egress`.
 */
function budgetPlugin({ id = 'budget-fixture', scan = async () => {}, seen = {} } = {}) {
  const descriptor = {
    id,
    displayName: 'Budget fixture',
    packageVersion: '1.0.0',
    apiVersion: 1,
    normalizationVersion: `${id}/1`,
    configSchema: { type: 'object', properties: {}, required: [] },
    credentialSchema: [],
    capabilities: { readMode: 'observed-current', media: false, originKinds: ['file'], preservesLayout: true },
    help: { summary: 'fixture', links: [], supported: [], unsupported: [] },
  };
  return {
    descriptor,
    validateConfig: () => ({ ok: true }),
    async create(_settings, ctx) {
      seen.contextKeys = Object.keys(ctx).sort();
      return {
        async checkConnection(op) {
          seen.opEgress = 'egress' in op;
          return { ok: true, target: 'fixture', revision: null, binding: 'fixture:budget', diagnostics: [] };
        },
        async beginScan(_scope, op) {
          seen.opEgress = 'egress' in op;
          await scan(op);
          return { scanId: 'scan', consistency: 'observed-current', revision: null, binding: 'fixture:budget' };
        },
        async listItems() {
          return { items: [{ nativeId: 'a', revision: null, title: 'A' }], next: null, complete: true };
        },
        async readPage(request) {
          const markdown = new TextEncoder().encode(`---\nid: ${request.pageId}\npath: /budget/a\ntitle: A\n---\n\n# A\n\nText.\n`);
          return { kind: 'ready', nativeId: request.nativeId, pageId: request.pageId, revision: null, normalizationVersion: descriptor.normalizationVersion, fetchedAt: new Date().toISOString(), document: 'a.md', markdown, locations: { kind: 'identity', file: 'a.md' }, media: [], diagnostics: [] };
        },
        async readMedia() {
          throw Object.assign(new Error('no media'), { code: 'SOURCE_UNSUPPORTED' });
        },
        async close() {},
      };
    },
  };
}

async function siteWith(plugin, operator = {}) {
  const dir = await tempDir('budgets');
  dirs.push(dir);
  const registry = inlineRegistry(plugin);
  const site = makeSite({ dir, sources: [{ id: 'docs', plugin: plugin.descriptor.id, owns: ['/budget'], settings: {}, operator: { allowPrivateHosts: ['127.0.0.1'], ...operator } }], registry });
  return { dir, site, registry };
}
const sync = (site, registry, extra = {}) => syncSource(site, 'docs', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, ...extra });
const jobFolders = async (site) => (await readdir(sourceDir(site, 'docs'))).filter((n) => n.startsWith('tmp-'));

describe('job budgets (operator-only) without the Git transport', () => {
  test('control: the same plugin downloads and writes within its budgets and is selected', async () => {
    const plugin = budgetPlugin({
      scan: async (op) => {
        const response = await op.fetch(`http://127.0.0.1:${port}/blob`);
        assert.equal((await response.arrayBuffer()).byteLength, BODY_BYTES);
        await writeFile(path.join(op.scanDir, 'blob.bin'), Buffer.alloc(BODY_BYTES, 1));
      },
    });
    const { site, registry } = await siteWith(plugin, { maxDownloadBytes: 10 * BODY_BYTES, maxDiskBytes: 10 * BODY_BYTES });
    const result = await sync(site, registry);
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.deepEqual(await jobFolders(site), []);
  });

  test('the download budget (operator.maxDownloadBytes) stops the job during an op.fetch transfer', async () => {
    const before = served;
    const plugin = budgetPlugin({ scan: async (op) => void (await (await op.fetch(`http://127.0.0.1:${port}/blob`)).arrayBuffer()) });
    const { site, registry } = await siteWith(plugin, { maxDownloadBytes: 100_000 });
    const result = await sync(site, registry);
    assert.equal(result.code, 'SOURCE_LIMIT_EXCEEDED', result.message);
    assert.match(result.message, /download limit of 100000 bytes/);
    assert.equal(result.accepted, false);
    assert.equal(served, before + 1);
    assert.equal(await readSelection(site, 'docs'), null);
    assert.deepEqual(await jobFolders(site), []);
  });

  test('the disk budget (operator.maxDiskBytes, scanDir + scratchDir) stops the job after the operation that exceeded it', async () => {
    const plugin = budgetPlugin({ scan: async (op) => writeFile(path.join(op.scanDir, 'blob.bin'), Buffer.alloc(2 * 1024 * 1024, 1)) });
    const { site, registry } = await siteWith(plugin, { maxDiskBytes: 1_000_000 });
    const result = await sync(site, registry);
    assert.equal(result.code, 'SOURCE_LIMIT_EXCEEDED', result.message);
    assert.match(result.message, /disk limit of 1000000 bytes/);
    assert.equal(await readSelection(site, 'docs'), null);
    assert.deepEqual(await jobFolders(site), []);
  });

  test('the free-space floor refuses to start a job (no plugin operation runs)', async () => {
    let scanned = false;
    const plugin = budgetPlugin({ scan: async () => void (scanned = true) });
    const { site, registry } = await siteWith(plugin);
    const result = await sync(site, registry, { minFreeBytes: Number.MAX_SAFE_INTEGER });
    assert.equal(result.code, 'SOURCE_LIMIT_EXCEEDED', result.message);
    assert.match(result.message, /below the floor of \d+ bytes; the job does not start/);
    assert.equal(scanned, false);
    assert.deepEqual(await jobFolders(site), []);
  });
});

describe('the removed Git transport fails closed', () => {
  // requestRepository is the draft Git acquisition, openItemCache the item cache.
  test('the session context and the operation context carry no egress capability (requestRepository is the draft Git acquisition)', async () => {
    const seen = {};
    const plugin = budgetPlugin({ seen });
    const { site, registry } = await siteWith(plugin);
    const result = await sync(site, registry);
    assert.equal(result.status, 'selected', `${result.code}: ${result.message}`);
    assert.deepEqual(seen.contextKeys, ['credentials', 'logger', 'openItemCache', 'registerSecret', 'requestRepository', 'sourceId']);
    assert.equal(seen.opEgress, false);
  });

  // A plugin written for the removed transport (its MUST 4: typeof ctx.requestEgress !== 'function').
  const oldGitPlugin = () => {
    const base = budgetPlugin({ id: 'old-git' });
    return {
      ...base,
      async create(settings, ctx) {
        if (typeof ctx.requestEgress !== 'function') throw Object.assign(new Error('Git sources are not available in this build (the engine has no Git transport).'), { code: 'SOURCE_UNSUPPORTED' });
        ctx.requestEgress({ kind: 'git', repository: 'https://git.example/org/repo.git' });
        return base.create(settings, ctx);
      },
    };
  };

  test('sync: SOURCE_UNSUPPORTED (rejected), nothing selected, no job folder left', async () => {
    const { site, registry } = await siteWith(oldGitPlugin());
    const result = await sync(site, registry);
    assert.equal(result.code, 'SOURCE_UNSUPPORTED', result.message);
    assert.equal(result.status, 'rejected');
    assert.equal(result.accepted, false);
    assert.match(result.message, /Git sources are not available in this build/);
    assert.equal(await readSelection(site, 'docs'), null);
    assert.deepEqual(await jobFolders(site), []);
  });

  test('connection check: not ok with SOURCE_UNSUPPORTED, never a success; the check folder is removed', async () => {
    const { dir, site, registry } = await siteWith(oldGitPlugin());
    const scratchDir = path.join(dir, 'checks');
    await mkdir(scratchDir);
    const result = await checkSourceConnection(site, 'docs', { registry, scratchDir });
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'SOURCE_UNSUPPORTED');
    assert.match(result.diagnostics[0].message, /Git sources are not available in this build/);
    assert.deepEqual(await readdir(scratchDir), []);
  });
});
