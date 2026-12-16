// Shared harness of the Drupal editor engine tests: a configured site
// on the local SeaweedFS (fresh foliwake-test-* bucket), a Drupal-like
// connector (test/drupal-editor/fixtures/drupal-like-plugin) whose upstream
// file the tests write, a fake Drupal freshness endpoint answering from a
// separate model (so a test can let the sync read other content than Drupal
// reports: A→B→A), and the integration service started in-process.
import '../isolate-ledger.js';
import { codePrepareThroughCore, releaseCodeThroughCore, syncThroughCore } from '../helpers/core-sync.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCommand } from '../../dist/cli/commands.js';
import { contentReleaseId, newSiteReleaseId } from '../../dist/publish/records.js';
import { signAssertion } from '../../dist/integration/assertion.js';
import { createSiteEngine } from '../../dist/integration/engine.js';
import { parseIntegrationConfig, startIntegration } from '../../dist/integration/index.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { createS3Store } from '../../dist/store/index.js';
import { commitCode } from '../publish/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
export const ROAD = path.join(REPO, 'content', 'images', 'road.jpg');
export const OTHER_JPG = path.join(REPO, 'test', 'fixtures', 'content', 'f10', 'outside', 'key.jpg');

export const storeReachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
export const skipReason = process.env.FOLIWAKE_SKIP_STORE === '1' || !storeReachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

export const SERVICE_TOKEN = 'flow-test-service-token-0123456789abcdef0123';
export const FRESH_TOKEN = 'flow-test-freshness-token';
export const FIXTURE_TOKEN = 'flow-test-fixture-token';
export const EXTRA_TOKEN = 'flow-test-extra-source-token';
export const REVIEW_USER = 'reviewer';
export const REVIEW_PASS = 'flow-test-review-password';
const ENV = { FLOW_SVC: SERVICE_TOKEN, FLOW_FRESH: FRESH_TOKEN, FLOW_REV_USER: REVIEW_USER, FLOW_REV_PASS: REVIEW_PASS };

export const A = { uuid: 'aaaaaaaa-0000-4000-8000-000000000001', lang: 'en' };
export const B = { uuid: 'bbbbbbbb-0000-4000-8000-000000000002', lang: 'en' };
export const C = { uuid: 'cccccccc-0000-4000-8000-000000000003', lang: 'en' };
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = new Set(['preview-ready', 'succeeded', 'failed', 'precommit-rejected']);
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));

/**
 * `extraSources`: further sources of the site besides `drupal` (preview-preserve: Google-Docs-like
 * and Git-Markdown-like fixture sources), e.g. `[{ id: 'gdocs', owns: ['/company'] }]`. Each is the
 * community fixture-pages plugin reading `<project>/upstream-<id>/pages.json` (write it with
 * `h.writeExtra(id, items, revision)`); token in FLOW_EXTRA_TOKEN.
 */
/**
 * Benchmark options (tools/perf/speed-bench.mjs; defaults keep the tests' setup): `endpoint` of the
 * store (e.g. a counting/latency proxy), `settleDelayMs` (default 20), `cache` = { url, tokenEnv }
 * (a purge endpoint and the environment variable holding its token; default: no cache).
 */
/** W5: Update preview runs scoped (the fixture connector is admitted through the TEST-ONLY seam) unless FOLIWAKE_TEST_SCOPED=0. */
export const SCOPED_DEFAULT = process.env.FOLIWAKE_TEST_SCOPED !== '0';

/** `localSource`: a further `local-markdown` source entry of the site (its folder: `settings.root`). */
export async function createHarness({
  extraSources = [],
  localSource = null,
  endpoint,
  settleDelayMs = 20,
  cache = null,
  scoped = SCOPED_DEFAULT,
  evidence = true,
  productionLog = false,
} = {}) {
  // `productionLog`: the service logs through its production default (the integration log category) instead of nowhere.
  // `evidence: false`: the worker's media evidence is withheld from the engine, so every media reference is downloaded
  // (tests of what the binding does with bytes the sync actually read). `h.syncs` records each engine sync request.
  const h = { crashNextPublish: false, beforePublisher: null, beforeSync: null, publisherCalls: 0, scoped, evidence, syncs: [] };
  const project = await makeProject({ ids: ['a'], ...(endpoint ? { endpoint } : {}) });
  h.project = project;
  // Connector package: the Drupal-like fixture as a real package (+ node_modules/foliwake → repo).
  const modules = path.join(project.root, 'node_modules');
  await mkdir(path.join(modules, '@fixture'), { recursive: true });
  await cp(path.join(HERE, 'fixtures', 'drupal-like-plugin'), path.join(modules, '@fixture', 'foliwake-drupal-like'), { recursive: true });
  await symlink(REPO, path.join(modules, 'foliwake'), 'dir');
  const registry = path.join(project.root, 'foliwake.plugins.json');
  const packages = [{ package: '@fixture/foliwake-drupal-like' }];
  if (extraSources.length > 0) {
    await cp(path.join(REPO, 'test', 'sources', 'fixtures', 'community-plugin'), path.join(modules, '@fixture', 'foliwake-fixture-pages'), { recursive: true });
    packages.push({ package: '@fixture/foliwake-fixture-pages' });
    process.env.FLOW_EXTRA_TOKEN = EXTRA_TOKEN;
    h.writeExtra = async (id, items, revision) => {
      const dir = path.join(project.root, `upstream-${id}`);
      await mkdir(dir, { recursive: true });
      await cp(ROAD, path.join(dir, 'road.jpg'));
      await cp(OTHER_JPG, path.join(dir, 'other.jpg'));
      await writeFile(path.join(dir, 'pages.json'), JSON.stringify({ revision, token: EXTRA_TOKEN, items }, null, 2));
    };
    for (const extra of extraSources) await h.writeExtra(extra.id, [], 'r0');
  }
  await writeFile(registry, JSON.stringify({ version: 1, plugins: packages }));
  process.env.FOLIWAKE_PLUGINS = registry;
  process.env.FLOW_FIXTURE_TOKEN = FIXTURE_TOKEN;

  // ---- Drupal model (what the freshness endpoint reports) and the connector's upstream file
  const upstreamDir = path.join(project.root, 'upstream');
  await mkdir(upstreamDir, { recursive: true });
  await cp(ROAD, path.join(upstreamDir, 'road.jpg'));
  await cp(OTHER_JPG, path.join(upstreamDir, 'other.jpg'));
  h.otherSha = sha(await readFile(OTHER_JPG));
  h.stateFile = path.join(upstreamDir, 'state.json');
  h.upstreamDir = upstreamDir;
  const roadSha = sha(await readFile(ROAD));
  h.roadSha = roadSha;
  /** uuid → article model */
  h.drupal = new Map([
    [A.uuid, { uuid: A.uuid, nid: 11, vid: 1, changed: 1000, format: 'basic_html', alias: '/articles/a', title: 'Article A v1', body: 'Body A one.', linkTo: null, image: { file: 'f0000000-0000-4000-8000-0000000000aa', bytes: 'road.jpg', alt: 'Road', sha256: roadSha }, draft: false, eligible: true }],
    [B.uuid, { uuid: B.uuid, nid: 12, vid: 1, changed: 1000, format: 'basic_html', alias: '/articles/b', title: 'Article B v1', body: 'Body B one.', linkTo: A.uuid, image: null, draft: false, eligible: true }],
  ]);
  const published = () => [...h.drupal.values()].filter((a) => a.eligible);

  /** Writes the connector's upstream file from the model; `override(uuid)` returns fields the SYNC sees instead. */
  // `h.connectorView(uuid)`: fields the connector sees instead, persistently (e.g. a permission change of the plugin
  // account hiding a field, W5 reproductions); `h.listRevision`: the list carries a revision like plugins/drupal's.
  h.connectorView = null;
  h.listRevision = false;
  h.writeConnector = async (override = h.connectorView ?? (() => ({}))) => {
    const articles = published().map((a) => ({ uuid: a.uuid, nid: a.nid, vid: a.vid, changed: a.changed, format: a.format, alias: a.alias, title: a.title, body: a.body, linkTo: a.linkTo, image: a.image ? { file: a.image.file, bytes: a.image.bytes, alt: a.image.alt } : null, embeds: (a.embeds ?? []).map((e) => ({ file: e.file, bytes: e.bytes, alt: e.alt })), ...override(a.uuid) }));
    await writeFile(h.stateFile, JSON.stringify({ token: FIXTURE_TOKEN, list: true, articles, ...(h.connectorNoObserved ? { noObserved: true } : {}), ...(h.listRevision ? { listRevision: true } : {}) }, null, 2));
  };
  await h.writeConnector();

  // Contract §3 inputs; v2 (raw-value hashes) unless `h.fresh.v1` (an older Drupal module).
  h.inputsOf = (a) => {
    const v1 = {
      node: { nid: a.nid, vid: a.vid, langcode: 'en', status: true, alias: a.alias },
      links: a.linkTo ? [{ uuid: a.linkTo, nid: h.drupal.get(a.linkTo).nid, alias: h.drupal.get(a.linkTo).alias }] : [],
      media: [
        ...(a.image ? [{ uuid: a.image.file, role: 'lead', alt: a.image.alt, file_uri: `public://${a.image.bytes}`, mime: 'image/jpeg', sha256: a.image.sha256 }] : []),
        ...(a.embeds ?? []).map((e) => ({ uuid: e.file, role: 'embedded', alt: e.alt, file_uri: `public://${e.bytes}`, mime: 'image/jpeg', sha256: e.sha256 })),
      ],
    };
    if (h.fresh.v1) return v1;
    return {
      v: 2,
      node: { ...v1.node, changed: a.changed, title_sha256: sha(Buffer.from(a.title, 'utf8')), body_sha256: sha(Buffer.from(a.body, 'utf8')), body_format: a.format },
      links: v1.links,
      media: v1.media.map((m) => ({ ...m, file_uuid: m.uuid, alt_raw: m.alt })),
    };
  };
  h.articleProof = (uuid) => {
    const a = h.drupal.get(uuid);
    if (!a || !a.eligible) return { protocol: 'foliwake-freshness/1', uuid, langcode: 'en', nid: a?.nid ?? null, eligible: false, default_revision: null, latest_revision: null, pending_draft: false, digest: null, observed_at: new Date().toISOString() };
    const inputs = h.inputsOf(a);
    return { protocol: 'foliwake-freshness/1', uuid, langcode: 'en', nid: a.nid, eligible: true, default_revision: a.vid, latest_revision: a.draft ? a.vid + 1 : a.vid, pending_draft: a.draft, digest: `sha256:${sha(canonical({ title: a.title, body: a.body, inputs }))}`, inputs, observed_at: new Date().toISOString() };
  };
  h.listProof = () => {
    const members = published()
      .sort((x, y) => y.nid - x.nid)
      .map((a) => ({
        uuid: a.uuid,
        nid: a.nid,
        vid: a.vid,
        alias: a.alias,
        title: a.title,
        summary_sha256: sha(a.body.split('\n')[0]),
        lead_media_sha256: a.image ? a.image.sha256 : null,
        ...(h.fresh.v1 ? {} : { changed: a.changed, title_sha256: sha(Buffer.from(a.title, 'utf8')), body_sha256: sha(Buffer.from(a.body, 'utf8')), body_format: a.format, lead_file_uuid: a.image ? a.image.file : null, lead_alt_raw: a.image ? a.image.alt : null }),
      }));
    return { protocol: 'foliwake-freshness/1', kind: 'list', ...(h.fresh.v1 ? {} : { v: 2 }), langcode: 'en', members, digest: `sha256:${sha(canonical(members))}`, observed_at: new Date().toISOString() };
  };

  /**
   * A save WITHOUT a new revision ("Create new revision" unchecked): the vid stays, `changed` moves
   * (unless `sameSecond`); model and connector move together.
   */
  h.saveInPlace = async (uuid, fields, { sameSecond = false } = {}) => {
    const a = h.drupal.get(uuid);
    Object.assign(a, fields);
    if (!sameSecond) a.changed += 1;
    await h.writeConnector();
  };

  /** A save in Drupal: model and connector move together (vid + 1). */
  h.save = async (uuid, fields) => {
    const a = h.drupal.get(uuid);
    Object.assign(a, fields);
    a.vid += 1;
    a.changed += 1;
    a.draft = false;
    await h.writeConnector();
  };

  // ---- fake freshness endpoint
  // `hang`: requests are held unanswered (a blocked or busy Drupal) until release() or close.
  const held = [];
  h.fresh = { down: false, hang: false, requests: 0, onRequest: null, afterAnswer: null, listDown: false, v1: false, held };
  // `onRequest` may return a promise: the answer waits for it (a test changing the upstream mid-command).
  const freshServer = http.createServer(async (req, res) => {
    if (h.fresh.down) return req.socket.destroy();
    if (h.fresh.hang) {
      held.push(res);
      return;
    }
    h.fresh.requests += 1;
    if (req.headers.authorization !== `Bearer ${FRESH_TOKEN}`) return res.writeHead(401).end();
    const list = /^\/foliwake\/v1\/freshness\/list\/([a-z-]+)$/.exec(req.url);
    const article = /^\/foliwake\/v1\/freshness\/([0-9a-f-]{36})\/([a-z-]+)$/.exec(req.url);
    if (list) {
      if (h.fresh.listDown) return res.writeHead(404).end();
      await h.fresh.onRequest?.('list:en');
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(h.listProof()));
      h.fresh.afterAnswer?.('list:en');
      return;
    }
    if (!article) return res.writeHead(400).end();
    await h.fresh.onRequest?.(article[1]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(h.articleProof(article[1])));
    h.fresh.afterAnswer?.(article[1]);
  });
  await new Promise((r) => freshServer.listen(0, '127.0.0.1', r));
  h.freshOrigin = `http://127.0.0.1:${freshServer.address().port}`;

  // Defined before the rest of the setup: when a later step fails (for example a store that refuses
  // writes because it has no free volume), the servers started so far are closed and the test bucket
  // is removed, so the test file fails at once instead of hanging on open handles.
  h.close = async () => {
    await h.service?.close();
    for (const res of held.splice(0)) res.destroy();
    freshServer.closeAllConnections?.();
    await new Promise((r) => freshServer.close(r));
    delete process.env.FOLIWAKE_PLUGINS;
    delete process.env.FLOW_FIXTURE_TOKEN;
    delete process.env.FLOW_EXTRA_TOKEN;
    await deleteTestBucket(project.site('a').store);
    await project.cleanup();
  };
  try {
    // ---- site with the connector source
    const raw = JSON.parse(await readFile(project.file, 'utf8'));
    const extras = extraSources.map((e) => ({ id: e.id, plugin: 'fixture-pages', owns: e.owns, settings: { file: `./upstream-${e.id}/pages.json` }, credentials: { token: 'FLOW_EXTRA_TOKEN' } }));
    if (cache) raw.cache = { url: cache.url };
    const connector = {
      id: 'drupal',
      plugin: 'drupal-like',
      owns: ['/articles'],
      settings: { file: './upstream/state.json' },
      credentials: { token: 'FLOW_FIXTURE_TOKEN' },
    };
    const sources = [connector, ...extras, ...(localSource ? [localSource] : [])];
    const purge = cache ? { cache: { purgeTokenEnv: cache.tokenEnv } } : {};
    raw.sites = raw.sites.map(({ contentRoot: _c, ...s }) => ({ ...s, ...purge, sources }));
    await writeFile(project.file, JSON.stringify(raw, null, 2));
    const loaded = await loadProjectConfig({ file: project.file, env: { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: String(settleDelayMs) } });
    h.site = loaded.sites.get('a');
    assert.ok(h.site.store.bucket.startsWith('foliwake-test-'));
    h.store = createS3Store(h.site.store);
    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(await codePrepareThroughCore({ configFile: project.file, site: 'a' }).then((r) => r.code), 0);
    } finally {
      console.log = log;
    }
    const config = parseIntegrationConfig(
      {
        version: 1,
        server: { port: 0 },
        connections: [
          {
            id: 'ultra',
            site: 'a',
            sourceId: 'drupal',
            languages: ['en'],
            serviceTokenEnv: 'FLOW_SVC',
            freshness: { baseUrl: h.freshOrigin, tokenEnv: 'FLOW_FRESH', allowPrivateHosts: ['127.0.0.1'], timeoutMs: 2000 },
            review: { basicUserEnv: 'FLOW_REV_USER', basicPasswordEnv: 'FLOW_REV_PASS' },
            drupalOrigin: 'http://drupal.example.test',
            precommitTimeoutMs: 5000,
          },
        ],
      },
      'flow.json',
    );
    h.service = await startIntegration({
      config,
      project: loaded,
      env: { ...process.env, ...ENV },
      port: 0,
      worker: { leaseMs: 1500, pollMs: 100, refreshTimeoutMs: 10_000 },
      ...(productionLog ? {} : { log: () => {} }),
      engineFor: async (s) => {
        const real = await createSiteEngine(s, scoped ? { scopedPlugins: ['drupal-like'] } : undefined);
        return {
          ...real,
          async sync(sourceId, request = {}) {
            const effective = h.evidence ? request : { ...request, mediaEvidence: undefined };
            // `h.beforeSync`: runs once, after the worker built its request (P1, the list proofs, the evidence) and before the engine sync.
            const hook = h.beforeSync;
            h.beforeSync = null;
            if (hook) await hook();
            const out = await real.sync(sourceId, effective);
            h.syncs.push({ request: { scope: effective.scope ?? null, evidence: effective.mediaEvidence?.length ?? 0 }, outcome: out });
            // Opt-in evidence of which sync mode the existing tests ran (W5 handoff): one line per sync.
            if (process.env.FOLIWAKE_TEST_SCOPE_LOG) await appendFile(process.env.FOLIWAKE_TEST_SCOPE_LOG, `${JSON.stringify({ test: process.argv[1] ? path.basename(process.argv[1]) : null, mode: out.scope?.mode ?? 'unscoped', fallback: out.scope?.fallback?.code ?? null, accepted: out.accepted, retained: out.scope?.retained.length ?? 0 })}\n`);
            return out;
          },
          async publish(request) {
            // `beforePublisher`: runs after the worker's publish-start checks and before the publisher
            // reads live (another path changing live in that window is caught only by the precommit check).
            const hook = h.beforePublisher;
            h.beforePublisher = null;
            if (hook) await hook();
            h.publisherCalls += 1;
            const out = await real.publish(request);
            if (h.crashNextPublish) {
              h.crashNextPublish = false;
              return new Promise(() => {}); // the process "dies" after the commit, before recording it
            }
            return out;
          },
        };
      },
    });

    // ---- API helpers
    const iat = () => Math.floor(Date.now() / 1000);
    h.iat = iat;
    h.actor = (kind, pages, related = [], { token = SERVICE_TOKEN, at = iat(), uid = '7' } = {}) => ({ uid, name: 'Editor Seven', iat: at, assertion: signAssertion(token, 'ultra', kind, uid, pages, at, related) });
    h.api = async (method, route, body, { token = SERVICE_TOKEN } = {}) => {
      const res = await fetch(`${h.service.origin}/integration/v1/connections/ultra${route}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null, text };
    };
    let seq = 0;
    h.key = (label) => `${label}-${Date.now()}-${(seq += 1)}`;
    h.waitCommand = async (commandId, timeoutMs = 60_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const { json } = await h.api('GET', `/commands/${commandId}`);
        if (TERMINAL.has(json.state)) return json;
        if (Date.now() > deadline) throw new Error(`command ${commandId} still ${json.state}/${json.stage}`);
        await sleep(100);
      }
    };
    h.update = async (pages) => {
      const posted = await h.api('POST', '/commands', { kind: 'update-preview', idempotencyKey: h.key('upd'), actor: h.actor('update-preview', pages), pages });
      assert.equal(posted.status, 202, posted.text);
      return h.waitCommand(posted.json.commandId);
    };
    h.postConfirm = (targetId, pages, related = [], idempotencyKey = h.key('conf')) => h.api('POST', `/reviews/${targetId}/confirm`, { idempotencyKey, actor: h.actor('confirm', pages, related), ...(related.length ? { related } : {}) });
    /** Confirm and wait for the confirm-review command: { status, json, cmd, record }. */
    h.confirm = async (targetId, pages, related = []) => {
      const posted = await h.postConfirm(targetId, pages, related);
      if (posted.status !== 202 && posted.status !== 200) return { status: posted.status, json: posted.json, cmd: null, record: null };
      const cmd = await h.waitCommand(posted.json.commandId);
      return { status: posted.status, json: posted.json, cmd, record: cmd.reviewRecord };
    };
    h.postPublish = (recordId, pages, related = []) =>
      h.api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: h.key('pub'), actor: h.actor('publish-reviewed', pages, related), pages: [...pages, ...related.map((pageId) => ({ pageId }))], reviewRecord: recordId });
    h.publish = async (recordId, pages, related = []) => {
      const posted = await h.postPublish(recordId, pages, related);
      assert.ok(posted.status === 202 || posted.status === 200, posted.text);
      return h.waitCommand(posted.json.commandId);
    };
    h.reviewed = async (pages) => {
      const upd = await h.update(pages);
      assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
      const conf = await h.confirm(upd.reviewTarget.targetId, pages);
      assert.equal(conf.status, 202, JSON.stringify(conf.json));
      assert.equal(conf.cmd.state, 'succeeded', JSON.stringify(conf.cmd.error));
      return { target: upd.reviewTarget, record: conf.record };
    };
    h.liveBytes = async () => (await h.store.get('refs/live.json')).body;
    h.liveEntries = async () => {
      const ref = JSON.parse((await h.store.get('refs/live.json')).body.toString('utf8'));
      const sr = JSON.parse((await h.store.get(`site-releases/${ref.site_release}.json`)).body.toString('utf8'));
      return { ref, entries: JSON.parse((await h.store.get(`content-releases/${sr.content_release}.json`)).body.toString('utf8')).entries };
    };
    /** `release rollback <siteRelease> --latest-live` through core (another path changing live, outside the integration); its exit status. */
    h.cliRollback = async (siteRelease) => {
      const runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
      const core = createOperatorCaller(runtime);
      try {
        const { live } = await core.sites.status({ site: 'a' });
        const accepted = await core.channels.rollback({ site: 'a', to: siteRelease, expect: { live: live.site_release } });
        return (await core.operations.wait({ site: 'a', id: accepted.id, until: 'commit', timeoutMs: 120_000 })).state === 'succeeded' ? 0 : 1;
      } finally {
        await closeCore(runtime);
      }
    };
    /**
     * Another publisher (another host, another state database) commits a live release made from the
     * current one: `mutate(entries)` edits the content entries (e.g. only metadata.description).
     * Returns the new live ref.
     */
    h.writeLive = async (mutate) => {
      const refObj = await h.store.get('refs/live.json');
      const ref = JSON.parse(refObj.body.toString('utf8'));
      const sr = JSON.parse((await h.store.get(`site-releases/${ref.site_release}.json`)).body.toString('utf8'));
      const cr = JSON.parse((await h.store.get(`content-releases/${sr.content_release}.json`)).body.toString('utf8'));
      mutate(cr.entries);
      const crid = contentReleaseId(cr);
      await h.store.putCreateOnly(`content-releases/${crid}.json`, Buffer.from(JSON.stringify(cr)), 'application/json');
      const srid = newSiteReleaseId();
      await h.store.putCreateOnly(`site-releases/${srid}.json`, Buffer.from(JSON.stringify({ ...sr, content_release: crid, parent: ref.site_release })), 'application/json');
      const next = { ...ref, site_release: srid, generation: ref.generation + 1 };
      const put = await h.store.putIfMatch('refs/live.json', Buffer.from(JSON.stringify(next)), refObj.token, 'application/json');
      assert.ok(put.status === 'ok', JSON.stringify(put));
      // A release written this way has no provenance record of this state database, which blocks
      // every later operation of the site: `restore()` puts the previous reference back.
      return {
        ref: next,
        restore: async () => {
          const current = await h.store.get('refs/live.json');
          const back = await h.store.putIfMatch('refs/live.json', refObj.body, current.token, 'application/json');
          assert.ok(back.status === 'ok', JSON.stringify(back));
        },
      };
    };

    /** `code prepare` + `code release` of a new code commit through core (live code changes, content does not). */
    h.cliPromoteNewCode = async (label) => {
      const codeRoot = path.join(project.root, 'a-frontend');
      const css = path.join(codeRoot, 'styles', 'styles.css');
      await writeFile(css, `${await readFile(css, 'utf8')}\n/* ${label} */\n`);
      commitCode(codeRoot, label);
      const { prepared, released } = await releaseCodeThroughCore({ configFile: project.file, site: 'a' });
      assert.equal(released?.state, 'succeeded', JSON.stringify({ prepared, released }));
      return prepared.result.codeRelease;
    };

    /** The CLI `publish <pageId…> --expect <previewRelease>` (another path publishing a reviewed preview). */
    h.cliPublish = async (pageIds, previewRelease) => {
      const log = console.log;
      console.log = () => {};
      try {
        return await runCommand({ name: 'publish', args: pageIds, options: { config: project.file, site: 'a', json: true, expect: previewRelease } });
      } finally {
        console.log = log;
      }
    };
    /** Any CLI command of the site (JSON output parsed), `sync` through core: e.g. `h.cli('sync', ['gdocs'])`, `h.cli('preview', [])`. */
    h.cli = async (name, args = [], extra = {}) => {
      if (name === 'sync') return syncThroughCore({ configFile: project.file, site: 'a', source: args[0] });
      const lines = [];
      const log = console.log;
      console.log = (...values) => lines.push(values.join(' '));
      try {
        const code = await runCommand({ name, args, options: { config: project.file, site: 'a', json: true, ...extra } });
        return { code, json: lines.length ? JSON.parse(lines.join('\n')) : null };
      } finally {
        console.log = log;
      }
    };
    h.previewBlob = async (hex) => (await h.store.get(`preview/blobs/sha256/${hex}`)).body;
    h.reviewGet = (p, auth = true) => fetch(`${h.service.origin}${p}`, { headers: auth ? { authorization: `Basic ${Buffer.from(`${REVIEW_USER}:${REVIEW_PASS}`).toString('base64')}` } : {} });
    h.selection = async () => JSON.parse(await readFile(path.join(h.site.stateDir, 'sources', 'drupal', 'selected.json'), 'utf8')).snapshot;

  } catch (error) {
    await h.close().catch(() => {}); // best effort; the setup error is the one to report
    throw error;
  }
  return h;
}
