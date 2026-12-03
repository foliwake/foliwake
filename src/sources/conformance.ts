// Reusable conformance kit for content-source plugins (`foliwake/conformance`).
// A plugin author runs it with node:test:
//
//   import { loadPluginPackage, runConformance } from 'foliwake/conformance';
//   const plugin = await loadPluginPackage(new URL('..', import.meta.url).pathname);
//   runConformance({ plugin, fixtures: { setup, invalidSettings } });
//
// The kit drives the plugin only through the engine (configuration
// resolution, the coordinator, the snapshot store), exactly as a deployment
// would. It needs no bucket and checks that a sync writes nothing outside the
// site's private state. Fixture hooks enable the optional cases.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';

import { AcquisitionSession } from './acquisition/acquire.js';
import { HostLedger } from './acquisition/ledger.js';
import { checkRepositoryRequest } from './acquisition/request.js';
import { resolvePluginSource } from './config.js';
import { needsLedger, readIdentityFile } from './identity.js';
import type { FetchInit, OperationContext, PluginDescriptor, SessionContext } from './plugin-api.js';
import { SecretSet } from './secrets.js';
import { frontMatterId } from './plugin-helpers.js';
import { loadPackageDir } from './registry.js';
import { readManifest, sourceDir } from './snapshots.js';
import { validateConnectionResult, validateItemBatch, validateMediaResult, validatePageResult, validateScanHandle } from './validate.js';

import { asSession, baseOperationContext, conformanceKit, fixtureSeam, tree, withFixtureFetch } from './conformance-kit.js';
import { configurationChecks, gitFailsClosedCheck, gitSyncCheck, selectionChecks } from './conformance-checks.js';
import { availabilityChecks, changeCheck, identityChecks } from './conformance-cases.js';

/** A plugin as the kit runs it (loadPluginPackage(), or a registry entry). */
export interface ConformancePlugin {
  id: string;
  packageVersion: string;
  normalizationVersion: string;
  descriptor: PluginDescriptor;
  /** The plugin's functions; results are validated by the engine. */
  plugin: {
    descriptor: PluginDescriptor;
    validateConfig(settings: Readonly<Record<string, unknown>>): unknown;
    create(settings: Readonly<Record<string, unknown>>, ctx: SessionContext): Promise<unknown>;
  };
}

/** A source entry as written in a site configuration (`plugin` is filled in). */
export interface FixtureSource {
  id: string;
  owns: string[];
  settings: Record<string, unknown>;
  credentials?: Record<string, string>;
  /**
   * The source's operator-only fields, exactly as in a site configuration
   * (e.g. a fixture server on a private address).
   */
  operator?: { allowPrivateHosts?: string[]; httpsPorts?: number[] };
}

/** One prepared upstream for a test. */
export interface Fixture {
  source: FixtureSource;
  /** Environment for the credential references ({} when none). */
  env?: Record<string, string>;
  /** A credential value that must never appear in any output, log or stored record. */
  secret?: string;
  /** Renames/moves one item upstream without changing its identity. */
  rename?: () => Promise<void>;
  /**
   * Makes one referenced media item unreadable. May resolve to the native id
   * of the page that references it: the kit then requires the failure
   * diagnostic to name exactly that page.
   */
  breakMedia?: () => Promise<void | string>;
  /** Changes the upstream content (called by the kit right after beginScan, i.e. during a fetch). */
  change?: () => Promise<void>;
  /** Makes the upstream unreachable or unauthorized (sync must fail, never select an empty snapshot). */
  makeUnavailable?: () => Promise<void>;
  /**
   * Removes every item while the upstream stays reachable (a complete, empty
   * answer). It must keep the configured location (e.g. a Git `subfolder`
   * with only a placeholder file): a missing location is a configuration
   * error (SOURCE_CONFIG_INVALID), not an empty answer.
   */
  makeEmpty?: () => Promise<void>;
}

export interface Fixtures {
  /** Creates a fresh upstream in `dir` with at least two items (one with an image unless the plugin has no media). */
  setup(dir: string): Promise<Fixture>;
  /** Settings the engine's schema check or the plugin's validateConfig must refuse. */
  invalidSettings?: Array<{ settings: Record<string, unknown>; why: string }>;
  /** The fixture lists its items in more than one batch (cursor pagination is exercised). */
  paginated?: boolean;
  /**
   * TEST-ONLY seam: replaces `op.fetch` in every operation the kit
   * drives, for remote connectors whose fixtures answer fixed endpoints. Only
   * the kit reads it (it wraps the plugin's session); no engine code path or
   * configuration can set it, and production syncs always use the approved fetch.
   */
  fetch?: (url: string, init?: FetchInit) => Promise<Response>;
  /**
   * DRAFT, TEST-ONLY seam for Git connectors: the kit drives the plugin
   * through the REAL engine acquisition (requestRepository, op.repository)
   * against the fixture's local forge emulator. `connect` maps the fixed
   * provider host names (github.com, api.github.com, codeload.github.com,
   * raw.githubusercontent.com, gitlab.com or a self-managed GitLab host) to the
   * emulator's loopback address and port; `ca` is the emulator's CA (PEM).
   * Only the kit reads it; no setting, CLI flag or runtime configuration can.
   * Runs on macOS and Linux (no platform skip).
   */
  repository?: { connect: Readonly<Record<string, { address: string; port: number }>>; ca?: string };
  /**
   * Site block definitions (`{ name: definition }`, the `blocks` of a `foliwake-blocks/1` pack) the
   * kit's syncs check `authoring: blocks-v2` pages against, as a site's live code would supply
   * them. Without it such pages are BLOCKS_PACK_MISSING.
   */
  blocks?: Readonly<Record<string, unknown>>;
}

/**
 * Loads a plugin package directory as the deployment registry would
 * (package.json entry, descriptor validation, apiVersion 1). Throws with the
 * registry's problem text when it would be unavailable.
 */
export async function loadPluginPackage(dir: string): Promise<ConformancePlugin> {
  const loaded = await loadPackageDir(path.resolve(dir));
  if (!loaded.ok) throw new Error(`${dir}: ${loaded.problem}`);
  return loaded.plugin;
}

/** Registers the conformance tests (node:test) for `plugin` with `fixtures`. */
export function runConformance({ plugin, fixtures }: { plugin: ConformancePlugin; fixtures: Fixtures }): void {
  runKit(fixtures.fetch ? withFixtureFetch(plugin, fixtures.fetch) : plugin, fixtures);
}

function runKit(plugin: ConformancePlugin, fixtures: Fixtures): void {
  const kit = conformanceKit(plugin, fixtures);
  const { registry, hasMedia, prepare } = kit;

  describe(`content-source plugin conformance: ${plugin.id}`, () => {
    configurationChecks(kit);

    test('session: outputs validate, pagination completes without duplicates, pages carry the engine page id, logs are redacted, close is idempotent', async () => {
      const { fixture, source, cleanup } = await prepare();
      const resolved = resolvePluginSource(source, registry);
      assert.ok(resolved.ok);
      const credentials = Object.fromEntries(Object.entries(source.credentials).map(([field, variable]) => [field, fixture.env?.[variable] ?? '']));
      // registerSecret and log redaction with the engine's semantics (SecretSet).
      const secrets = new SecretSet(Object.values(credentials));
      const sessionLogs: string[] = [];
      const logger = { info: (m: string) => void sessionLogs.push(secrets.redactText(String(m))), warn: (m: string) => void sessionLogs.push(secrets.redactText(String(m))) };
      // Git connectors (Fixtures.repository): the engine's request checker and acquisition, as in a sync.
      let requested: ReturnType<typeof checkRepositoryRequest> | null = null;
      let creating = true;
      const requestRepository = (request: unknown): void => {
        if (!creating) throw Object.assign(new Error('requestRepository: only during create()'), { code: 'SOURCE_UNSUPPORTED' });
        requested = checkRepositoryRequest(request, { credentialNames: plugin.descriptor.credentialSchema.map((f) => f.name), credentials, httpsPorts: source.httpsPorts ?? [] });
      };
      const created = await plugin.plugin.create(resolved.settings, { sourceId: source.id, credentials, logger, registerSecret: (value: string) => secrets.register(value), ...(fixtures.repository ? { requestRepository } : {}) });
      creating = false;
      const session = asSession(created);
      const checkedRequest = requested as ReturnType<typeof checkRepositoryRequest> | null;
      const acquisition = fixtures.repository && checkedRequest
        ? new AcquisitionSession({ stateDir: path.join(source.configDir, 'state', 'direct-session'), sourceId: source.id, request: checkedRequest, token: checkedRequest.auth ? (credentials[checkedRequest.auth.credential] ?? null) : null, secrets, ledger: new HostLedger({ dir: null }), budget: { requests: 0, downloaded: 0 }, limits: { maxRequests: 10_000, maxPageBytes: 1024 * 1024, maxMediaBytes: 20 * 1024 * 1024 }, policy: { allowHosts: [] }, httpsPorts: source.httpsPorts ?? [], seam: fixtures.repository })
        : null;
      const repositoryFor = acquisition ? (op: { signal: AbortSignal; deadline: number }) => acquisition.access(op) : undefined;
      // With Fixtures.fetch: one kit seam for the whole direct session (its responses can be reported).
      const seam = fixtures.fetch ? fixtureSeam(fixtures.fetch, Object.values(credentials)) : null;
      const operationContext = (fetch?: Fixtures['fetch'], log?: OperationContext['logger']): OperationContext => ({ ...baseOperationContext(fetch, log, repositoryFor), ...(seam ? seam : {}) });
      try {
        const check = validateConnectionResult(await session.checkConnection(operationContext(fixtures.fetch, logger)));
        assert.ok(check.ok, check.ok ? '' : check.problem);
        assert.equal(check.value.ok, true, JSON.stringify(check.value.diagnostics));
        const handle = validateScanHandle(await session.beginScan({ kind: 'all' }, operationContext(fixtures.fetch, logger)));
        assert.ok(handle.ok, handle.ok ? '' : handle.problem);
        const ids: string[] = [];
        // C-5b: readPage gets the revision the item was listed with (the contract), not null.
        const listed = new Map<string, string | null>();
        let cursor: string | null = null;
        let batches = 0;
        for (let guard = 0; guard < 1000; guard += 1) {
          const batch = validateItemBatch(await session.listItems(handle.value.scanId, cursor, operationContext(fixtures.fetch, logger)));
          assert.ok(batch.ok, batch.ok ? '' : batch.problem);
          batches += 1;
          ids.push(...batch.value.items.map((i) => i.nativeId));
          for (const i of batch.value.items) listed.set(i.nativeId, i.revision);
          if (batch.value.complete) break;
          cursor = batch.value.next;
        }
        assert.ok(ids.length >= 2, 'the fixture offers at least two items');
        assert.equal(new Set(ids).size, ids.length, 'native ids are unique across batches');
        if (fixtures.paginated) assert.ok(batches > 1, 'the fixture is listed in several batches');
        let media = 0;
        for (const [i, nativeId] of ids.entries()) {
          const pageId = `conformance-page-${i + 1}`;
          const page = validatePageResult(await session.readPage({ scanId: handle.value.scanId, nativeId, pageId, expectedRevision: listed.get(nativeId) ?? null }, operationContext(fixtures.fetch, logger)), { nativeId, pageId });
          assert.ok(page.ok, page.ok ? '' : page.problem);
          assert.equal(page.value.kind, 'ready');
          if (page.value.kind !== 'ready') continue;
          assert.equal(frontMatterId(page.value.markdown), pageId, 'front-matter id === engine-assigned pageId');
          if (handle.value.consistency === 'immutable-revision') assert.ok(page.value.revision === null || page.value.revision === handle.value.revision, 'pinned revision');
          for (const ref of page.value.media) {
            const read = validateMediaResult(await session.readMedia({ scanId: handle.value.scanId, nativeId, handle: ref.handle }, operationContext(fixtures.fetch, logger)));
            assert.ok(read.ok, read.ok ? '' : read.problem);
            assert.equal(read.value.kind, 'ready');
            media += 1;
          }
        }
        if (hasMedia) assert.ok(media >= 1, 'the fixture references at least one image');
        // What the engine would show (logs and diagnostics, redacted like the engine does) never contains a secret of the session.
        const shown = JSON.stringify([sessionLogs, secrets.redactText(JSON.stringify(check.value.diagnostics))]);
        for (const value of [...secrets.values, ...(fixture.secret ? [fixture.secret] : [])]) assert.ok(!shown.includes(value), 'a credential or registered secret appears in logs or diagnostics');
      } finally {
        await session.close();
        await session.close();
        await acquisition?.close();
        secrets.close();
        await cleanup();
      }
    });

    test('sync: complete snapshot selected; resync and restart keep snapshot and page ids; only private state is written; credentials never stored or logged', async () => {
      const { dir, fixture, site, source, sync, logs, cleanup } = await prepare();
      try {
        const before = await tree(dir, 'state');
        const first = await sync();
        assert.equal(first.status, 'selected', `${first.code}: ${first.message} ${JSON.stringify(first.diagnostics)}`);
        assert.ok(first.items.length >= 2);
        assert.ok(first.snapshot);
        const manifest = await readManifest(site, source.id, first.snapshot);
        assert.equal(manifest.plugin, plugin.id);
        assert.equal(manifest.packageVersion, plugin.packageVersion);
        assert.equal(manifest.normalizationVersion, plugin.normalizationVersion);
        assert.deepEqual(manifest.items, first.items);
        const state = await readIdentityFile(site.dbPath, site.id);
        // A single local working folder publishes front-matter IDs as they are and binds nothing.
        assert.deepEqual(state.bindings.map((r) => r.page_id).sort(), needsLedger(site.sources) ? first.items.map((i) => i.page_id).sort() : []);
        // A new job in a fresh coordinator call (as after a restart) reuses everything.
        const second = await sync();
        assert.equal(second.status, 'unchanged', `${second.code}: ${second.message}`);
        assert.equal(second.snapshot, first.snapshot);
        assert.deepEqual(second.items.map((i) => [i.native_id, i.page_id]), first.items.map((i) => [i.native_id, i.page_id]));
        assert.deepEqual((await readIdentityFile(site.dbPath, site.id)).bindings, state.bindings);
        assert.deepEqual(await tree(dir, 'state'), before, 'nothing outside the private state directory was written');
        if (fixture.secret) {
          const everything = JSON.stringify([first, second, manifest, logs, await tree(path.join(dir, 'state'), '')]) + (await readFile(path.join(sourceDir(site, source.id), 'selected.json'), 'utf8'));
          assert.ok(!everything.includes(fixture.secret), 'credential values never appear in results, logs, manifests, snapshots or selections');
          assert.ok(!Buffer.from(everything).toString('base64').includes(Buffer.from(fixture.secret).toString('base64')));
        }
      } finally {
        await cleanup();
      }
    });

    if (fixtures.repository) {
      gitFailsClosedCheck(kit);
      gitSyncCheck(kit);
    }

    selectionChecks(kit);
    identityChecks(kit);
    changeCheck(kit);
    availabilityChecks(kit);
  });
}
