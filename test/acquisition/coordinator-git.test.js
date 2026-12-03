// The draft Git acquisition through the real coordinator (sync and connection check):
// requestRepository only during create(), op.repository per operation, a
// Git source selected from the engine acquisition on every platform, a
// second sync after a one-file change, documented failures passed through
// (code, retryable, retryAfterMs), secrets never in outputs, and the
// op.fetch ledger (plugin-reported throttling binds new jobs).
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { checkSourceConnection, syncSource } from '../../dist/sources/coordinator.js';
import { readLatestAttempts } from '../../dist/sources/attempts.js';
import { readSelection } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, inlineRegistry, makeSite, ROAD } from '../sources/helpers.js';
import { startEmulator, Repos } from './emulator.js';
import { gitPlugin, page } from './git-plugin.js';
import { removeDir, tempDir } from './helpers.js';

let emulator;
let root;
let road;
const dirs = [];
const TOKEN = 'ghp_COORDINATORTOKEN0123456789';
before(async () => {
  root = await tempDir('repos');
  road = await readFile(ROAD);
  emulator = await startEmulator({ repos: new Repos(root), private: { 'acme/private': TOKEN } });
  const files = { 'docs/index.md': page('home', 'Home', '/docs', 'Welcome.', 'images/road.jpg'), 'docs/guide/intro.md': page('intro', 'Intro', '/docs/intro'), 'docs/images/road.jpg': road, 'docs/notes.txt': 'not a page\n', 'other.md': page('other', 'Other', '/other') };
  await emulator.repos.create('acme/site', files);
  await emulator.repos.create('acme/private', files);
});
after(async () => {
  await emulator?.close();
  await Promise.all([root, ...dirs].map(removeDir));
});

async function siteWith(plugin, settings, { credentials, operator } = {}) {
  const dir = await tempDir('coord');
  dirs.push(dir);
  const registry = inlineRegistry(plugin);
  const site = makeSite({ dir, sources: [{ id: 'docs', plugin: plugin.descriptor.id, owns: ['/docs'], settings, ...(credentials ? { credentials } : {}), ...(operator ? { operator } : {}) }], registry });
  return { dir, site, registry };
}
const options = (registry, extra = {}) => ({ registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: null }), testSeams: { acquisition: emulator.seam }, acquisition: { idleMs: 5000 }, ...extra });
const SETTINGS = { repository: 'https://github.com/acme/site', branch: 'main', subfolder: 'docs' };

describe('a Git source through the engine acquisition', () => {
  test('sync selects a snapshot pinned to the commit; a one-file change selects a new snapshot with exactly that page changed; nothing new → unchanged', async () => {
    const plugin = gitPlugin();
    const { site, registry } = await siteWith(plugin, SETTINGS);
    const commit = await emulator.repos.head('acme/site');
    const first = await syncSource(site, 'docs', options(registry));
    assert.equal(first.status, 'selected', `${first.code}: ${first.message}`);
    assert.equal(first.revision, commit);
    assert.equal(first.binding, 'https://github.com/acme/site#docs');
    assert.deepEqual(first.items.map((i) => i.document).sort(), ['guide/intro.md', 'index.md']);
    assert.equal(first.acquisition.method, 'per-file');
    assert.equal(first.acquisition.commit, commit);
    const changed = await emulator.repos.commit('acme/site', { 'docs/guide/intro.md': page('intro', 'Intro', '/docs/intro', 'Changed text.') });
    const second = await syncSource(site, 'docs', options(registry));
    assert.equal(second.status, 'selected', `${second.code}: ${second.message}`);
    assert.equal(second.revision, changed);
    assert.equal(second.acquisition.downloaded, 1);
    const before = new Map(first.items.map((i) => [i.document, i.digest]));
    const diff = second.items.filter((i) => before.get(i.document) !== i.digest).map((i) => i.document);
    assert.deepEqual(diff, ['guide/intro.md']);
    const third = await syncSource(site, 'docs', options(registry));
    assert.equal(third.status, 'unchanged');
    assert.equal(third.acquisition.method, 'cache-commit');
  });

  test('connection check: resolve() only — ok with the commit, nothing acquired', async () => {
    const plugin = gitPlugin();
    const { dir, site, registry } = await siteWith(plugin, SETTINGS);
    const from = emulator.stats.hits.length;
    await mkdir(path.join(dir, 'checks'));
    const result = await checkSourceConnection(site, 'docs', { ...options(registry), scratchDir: path.join(dir, 'checks') });
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.equal(result.revision, await emulator.repos.head('acme/site'));
    assert.deepEqual(emulator.stats.hits.slice(from).map((h) => h.host), ['github.com'], 'one ls-refs request');
  });

  test('requestRepository: after create() → SOURCE_UNSUPPORTED; a second, different request → SOURCE_CONFIG_INVALID; invalid and unsupported requests', async () => {
    const late = gitPlugin({ hooks: { beforeScan: (_op, ctx) => ctx.requestRepository({ kind: 'git', repository: 'https://github.com/acme/site', ref: { kind: 'branch', name: 'main' }, subfolder: '' }) } });
    const a = await siteWith(late, SETTINGS);
    const r1 = await syncSource(a.site, 'docs', options(a.registry));
    assert.deepEqual([r1.code, r1.accepted], ['SOURCE_UNSUPPORTED', false]);
    assert.match(r1.message, /only during create/);
    const twice = gitPlugin({ hooks: { afterCreate: (ctx) => ctx.requestRepository({ kind: 'git', repository: 'https://github.com/acme/other', ref: { kind: 'branch', name: 'main' }, subfolder: '' }) } });
    const b = await siteWith(twice, SETTINGS);
    assert.equal((await syncSource(b.site, 'docs', options(b.registry))).code, 'SOURCE_CONFIG_INVALID');
    for (const [settings, code] of [
      [{ ...SETTINGS, repository: 'http://github.com/acme/site' }, 'SOURCE_CONFIG_INVALID'],
      [{ ...SETTINGS, branch: '../x' }, 'SOURCE_CONFIG_INVALID'],
      [{ ...SETTINGS, subfolder: '../x' }, 'SOURCE_CONFIG_INVALID'],
      [{ ...SETTINGS, repository: 'https://git.example.org/a/b' }, 'SOURCE_UNSUPPORTED'],
      [{ ...SETTINGS, repository: 'https://github.example.org/a/b', provider: 'github' }, 'SOURCE_UNSUPPORTED'],
      [{ ...SETTINGS, provider: 'gitlab' }, 'SOURCE_UNSUPPORTED'],
    ]) {
      const c = await siteWith(gitPlugin(), settings);
      const from = emulator.stats.hits.length;
      const r = await syncSource(c.site, 'docs', options(c.registry));
      assert.equal(r.code, code, `${JSON.stringify(settings)}: ${r.message}`);
      assert.equal(emulator.stats.hits.length, from, 'refused before any network activity');
    }
  });

  test('a missing subfolder is SOURCE_CONFIG_INVALID (never an empty snapshot); a missing branch keeps retryable: false', async () => {
    const a = await siteWith(gitPlugin(), { ...SETTINGS, subfolder: 'nope' });
    const r = await syncSource(a.site, 'docs', options(a.registry));
    assert.equal(r.code, 'SOURCE_CONFIG_INVALID');
    assert.equal(await readSelection(a.site, 'docs'), null);
    const b = await siteWith(gitPlugin(), { ...SETTINGS, branch: 'gone' });
    const rb = await syncSource(b.site, 'docs', options(b.registry));
    assert.equal(rb.code, 'SOURCE_UNAVAILABLE');
    const d = rb.diagnostics.find((x) => x.code === 'SOURCE_UNAVAILABLE');
    assert.equal(d.retryable, false);
    assert.match(d.message, /no branch "gone"/);
  });

  test('a private repository with a token: selected; the token appears in no result, diagnostic, attempt row or log', async () => {
    const logs = [];
    const { site, registry } = await siteWith(gitPlugin(), { ...SETTINGS, repository: 'https://github.com/acme/private' }, { credentials: { token: 'DOCS_GIT_TOKEN' } });
    const r = await syncSource(site, 'docs', options(registry, { env: { DOCS_GIT_TOKEN: TOKEN }, log: (level, m) => logs.push(m) }));
    assert.equal(r.status, 'selected', `${r.code}: ${r.message}`);
    const attempts = await readLatestAttempts(site.dbPath, site.id);
    const everything = JSON.stringify(r) + JSON.stringify([...attempts.values()]) + logs.join('\n');
    assert.ok(!everything.includes(TOKEN));
    assert.ok(!everything.includes(Buffer.from(`x-access-token:${TOKEN}`).toString('base64')));
  });

  test('a rate limit during the acquisition: SOURCE_RATE_LIMITED with retryAfterMs kept in the result; nothing selected', async () => {
    const ledger = new HostLedger({ dir: null });
    ledger.observe('github', 'anon', 429, { 'retry-after': '90' });
    const { site, registry } = await siteWith(gitPlugin(), SETTINGS);
    const r = await syncSource(site, 'docs', options(registry, { hostLedger: ledger }));
    assert.equal(r.code, 'SOURCE_RATE_LIMITED');
    assert.ok(r.retryAfterMs > 80_000 && r.retryAfterMs <= 90_000, String(r.retryAfterMs));
    assert.equal(r.diagnostics.find((d) => d.code === 'SOURCE_RATE_LIMITED').retryable, true);
    assert.equal(await readSelection(site, 'docs'), null);
  });
});

describe('op.fetch and the shared ledger through the coordinator (GAQ-11, GAQ-14)', () => {
  let server;
  let hits = 0;
  before(async () => {
    server = http.createServer((req, res) => {
      hits += 1;
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  // A Docs-like plugin: parses the provider's 403 reason itself and reports it for that response.
  function quotaPlugin() {
    const plugin = gitPlugin({ id: 'quota-fixture' });
    return {
      ...plugin,
      async create(_settings, ctx) {
        return {
          async checkConnection() {
            return { ok: true, target: 'x', revision: null, binding: 'quota', diagnostics: [] };
          },
          async beginScan(_scope, op) {
            const response = await op.fetch(`http://127.0.0.1:${server.address().port}/doc`, { headers: { authorization: `Bearer ${ctx.credentials.token}` } });
            const body = await response.json();
            if (response.status === 403 && body.error.errors[0].reason === 'rateLimitExceeded') {
              const effective = op.reportRateLimit(response, { retryAfterMs: 30_000 });
              if (effective.retryAfterMs !== 30_000) throw new Error(`unexpected effective wait ${effective.retryAfterMs}`);
              await op.fetch(`http://127.0.0.1:${server.address().port}/doc`, { headers: { authorization: `Bearer ${ctx.credentials.token}` } }); // throws SOURCE_RATE_LIMITED
            }
            throw new Error('unreachable');
          },
          async listItems() {},
          async readPage() {},
          async readMedia() {},
          async close() {},
        };
      },
      descriptor: { ...plugin.descriptor, id: 'quota-fixture', normalizationVersion: 'quota-fixture/1', configSchema: { type: 'object', properties: {}, required: [] }, capabilities: { ...plugin.descriptor.capabilities, readMode: 'observed-current' } },
    };
  }

  test('a plugin-reported block fails the job with SOURCE_RATE_LIMITED + retryAfterMs and binds a NEW job of another source with the same credentials', async () => {
    const ledger = new HostLedger({ dir: null });
    const plugin = quotaPlugin();
    const a = await siteWith(plugin, {}, { credentials: { token: 'DOCS_TOKEN' }, operator: { allowPrivateHosts: ['127.0.0.1'] } });
    const r = await syncSource(a.site, 'docs', options(a.registry, { hostLedger: ledger, env: { DOCS_TOKEN: 'same-credential-value' } }));
    assert.equal(r.code, 'SOURCE_RATE_LIMITED', r.message);
    assert.ok(r.retryAfterMs > 25_000 && r.retryAfterMs <= 30_000, String(r.retryAfterMs));
    assert.equal(hits, 1, 'the second fetch never reached the server');
    // Another site/source, the same credential value under the same setting: the same principal → still blocked.
    const b = await siteWith(plugin, {}, { credentials: { token: 'OTHER_ENV' }, operator: { allowPrivateHosts: ['127.0.0.1'] } });
    const r2 = await syncSource(b.site, 'docs', options(b.registry, { hostLedger: ledger, env: { OTHER_ENV: 'same-credential-value' } }));
    assert.equal(r2.code, 'SOURCE_RATE_LIMITED');
    assert.equal(hits, 1, 'the new job did not reach the server either');
  });
});
