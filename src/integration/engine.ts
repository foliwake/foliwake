// The engine operations the integration worker needs, on ONE configured site
// Everything goes through the existing engine paths: a full
// sync of the configured source (src/sources/coordinator.ts), preview and
// publish through runContentOperation (pinned content root, stale-source and
// published-path refusals, the publisher's expected-version checks), the
// publisher's own recovery, and its bounded cache refresh wait.
import path from 'node:path';

import { cachePurger } from '../cdn/purger.js';
import { type ContentOperationOutcome, runContentOperation } from '../operations/content-operation.js';
import { liveSyncInputs } from '../operations/site-content.js';
import { type OperationState, openDatabase } from '../publish/db.js';
import type { PrecommitCheck, PublishProgress, PublishResult } from '../publish/index.js';
import { trustRecord } from '../publish/records.js';
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import type { SitePrivateValues } from '../core/runtime.js';
import type { CredentialedSite } from '../sites/config.js';
import { createSiteContext } from '../sites/context.js';
import { sitePrivateValues } from '../sites/private-values.js';
import { loadRegistry } from '../sources/registry.js';
import { readRetiredFile, refuseRetired } from '../sources/retirement.js';
import { type NotReread, type ScopeReport, type ScopeRequest, notRereadItems } from '../sources/scoped.js';
import { type SnapshotItem, type SnapshotId, readManifest, readSelection, snapshotDir } from '../sources/snapshots.js';
import type { Store } from '../store/types.js';
import { type SnapshotView, loadSnapshotView } from './binding.js';

export interface EngineSyncOutcome {
  /** selected or unchanged: this job's snapshot is (or stays) the selected one. */
  accepted: boolean;
  status: string;
  code: string | null;
  message: string;
  snapshot: string | null;
  /** Only when a scope was requested: what the sync actually read, retained and reused. */
  scope?: ScopeReport;
}

/** Optional arguments of a sync (W5): a scoped update and caller-attested media evidence. */
export interface EngineSyncRequest {
  scope?: ScopeRequest;
  mediaEvidence?: ReadonlyArray<{ path: string; sha256: string }>;
}

export interface SelectedSnapshot {
  snapshot: string;
  sequence: number;
  items: Array<Pick<SnapshotItem, 'native_id' | 'page_id' | 'path'>>;
}

export interface OperationView {
  operationId: string;
  kind: string;
  state: OperationState;
  code: string | null;
  message: string | null;
  siteRelease: string | null;
  generation: number | null;
  pages: string[];
  inputs: Record<string, { snapshot: string }> | null;
}

export interface RefView {
  siteRelease: string;
  generation: number;
}

export interface ContentRequest {
  pages: string[];
  requestedBy: string;
  precommit: PrecommitCheck;
  precommitTimeoutMs: number;
  onProgress?: (event: PublishProgress) => void;
}

export interface SiteEngine {
  readonly siteId: string;
  /** The site's values its logs must not show (src/observability: the worker's command context). */
  readonly privateValues: SitePrivateValues;
  /** Read-only store access for the review route and state reads. */
  readonly store: Pick<Store, 'get'>;
  /** Sync of one source: full, or a scoped update merged into the selected snapshot (W5) when `request.scope` is given and eligible. */
  sync(sourceId: string, request?: EngineSyncRequest): Promise<EngineSyncOutcome>;
  selected(sourceId: string): Promise<SelectedSnapshot | null>;
  /**
   * W5: the pages of `snapshot` that the sync which selected it did not read (kept from the base by a scoped
   * update); never verified for publication. Fail closed: every page when `snapshot` is not the selection.
   */
  notReread(sourceId: string, snapshot: string): Promise<NotReread[]>;
  /** One snapshot of a source as stored (manifest + files), for binding freshness proofs (§1). */
  snapshotView(sourceId: string, snapshot: string): Promise<SnapshotView>;
  preview(request: ContentRequest): Promise<ContentOperationOutcome>;
  publish(request: ContentRequest & { expect: { preview: string; sources: Record<string, string | null> } }): Promise<ContentOperationOutcome>;
  /** The publisher's record of one operation (null: unknown to this state database). */
  operation(operationId: string): Promise<OperationView | null>;
  /** The publisher's recovery (resolves unknown CAS outcomes; never starts an operation). */
  recover(): Promise<void>;
  /** Waits (bounded) for one committed operation's own cache refresh. */
  settle(operationId: string, timeoutMs: number): Promise<{ pending: number; reason: string | null; state: OperationState | null }>;
  ref(channel: 'live' | 'preview'): Promise<RefView | null>;
  close(): void;
}

/**
 * The reads of a source's snapshots. `site` is as it was when this process started, and a source may have been taken
 * out for good since: none of them reads it then (SOURCE_RETIRED).
 */
function snapshotReads(site: CredentialedSite): Pick<SiteEngine, 'selected' | 'notReread' | 'snapshotView'> {
  async function refuseGone(sourceId: string): Promise<void> {
    refuseRetired(await readRetiredFile(site.dbPath, site.id), [{ id: sourceId, plugin: '' }]);
  }

  return {
    async selected(sourceId) {
      await refuseGone(sourceId);
      const selection = await readSelection(site, sourceId);
      if (!selection) return null;
      const { items } = await readManifest(site, sourceId, selection.snapshot);
      const { snapshot, sequence } = selection;
      return { snapshot, sequence, items: items.map(({ native_id, page_id, path }) => ({ native_id, page_id, path })) };
    },
    async notReread(sourceId, snapshot) {
      await refuseGone(sourceId);
      const selection = await readSelection(site, sourceId);
      const manifest = await readManifest(site, sourceId, snapshot as SnapshotId);
      if (selection && selection.snapshot === snapshot) {
        return notRereadItems(sourceId, snapshotDir(site, sourceId, selection.snapshot), manifest, selection);
      }
      return manifest.items.map(({ native_id, page_id, path }) => ({ source: sourceId, native_id, page_id, path }));
    },
    async snapshotView(sourceId, snapshot) {
      await refuseGone(sourceId);
      return loadSnapshotView(site, sourceId, snapshot);
    },
  };
}

/** The production engine of a configured site (S3 store, its state directory, its cache purger). */
export async function createSiteEngine(site: CredentialedSite, testSeams?: { /** TEST-ONLY: further plugin IDs a scoped update accepts (fixture connectors). */ scopedPlugins?: readonly string[] }): Promise<SiteEngine> {
  const { openStore } = await import('../store/index.js');
  const store = openStore(site.store);

  async function withPublisher<T>(fn: (publisher: Awaited<ReturnType<Awaited<ReturnType<typeof createSiteContext>>['openPublisher']>>) => Promise<T>): Promise<T> {
    const ctx = await createSiteContext(site, { purger: await cachePurger(site) });
    try {
      const publisher = await ctx.openPublisher({ requireBinding: true });
      try {
        return await fn(publisher);
      } finally {
        publisher.close();
      }
    } finally {
      ctx.close();
    }
  }

  return {
    siteId: site.id,
    privateValues: sitePrivateValues(site, null),
    store,
    async sync(sourceId, request = {}) {
      const { syncSource } = await import('../sources/coordinator.js');
      const registry = await loadRegistry();
      const { loadProjectConfig } = await import('../sites/config.js');
      // As `foliwake source sync`: a job accepted under an older configuration does not select.
      const currentConfigDigest = async (id: string) => {
        try {
          const project = await loadProjectConfig({ file: site.configFile });
          return project.sites.get(site.id)?.sources.find((s) => s.id === id)?.configDigest ?? null;
        } catch {
          return null;
        }
      };
      const result = await syncSource(site, sourceId, {
        registry,
        currentConfigDigest,
        ...liveSyncInputs(site),
        ...(request.scope ? { scope: request.scope } : {}),
        ...(request.mediaEvidence ? { mediaEvidence: request.mediaEvidence } : {}),
        ...(testSeams?.scopedPlugins ? { testSeams: { scopedPlugins: testSeams.scopedPlugins } } : {}),
      });
      return {
        accepted: result.accepted && (result.status === 'selected' || result.status === 'unchanged'),
        status: result.status,
        code: result.code,
        message: result.message,
        snapshot: result.snapshot,
        ...(result.scope ? { scope: result.scope } : {}),
      };
    },
    ...snapshotReads(site),
    preview({ pages, requestedBy, precommit, precommitTimeoutMs, onProgress }) {
      return runContentOperation(site, { kind: 'preview', pages, requestedBy, precommit, precommitTimeoutMs, ...(onProgress ? { onProgress } : {}) });
    },
    publish({ pages, requestedBy, precommit, precommitTimeoutMs, onProgress, expect }) {
      return runContentOperation(site, { kind: 'publish', pages, expect, requestedBy, precommit, precommitTimeoutMs, wait: false, ...(onProgress ? { onProgress } : {}) });
    },
    async operation(operationId) {
      const db = openDatabase(site.dbPath);
      try {
        const intent = db.loadIntent(operationId);
        if (!intent) return null;
        const committed = intent.state === 'committed' || intent.state === 'invalidation_pending' || intent.state === 'done';
        return {
          operationId,
          kind: intent.kind,
          state: intent.state,
          code: intent.error_code ?? null,
          message: intent.message ?? null,
          siteRelease: committed && intent.target ? intent.target.site_release : null,
          generation: committed && intent.target ? intent.target.generation : null,
          pages: [...intent.pages],
          inputs: intent.inputs ?? null,
        };
      } finally {
        db.close();
      }
    },
    async recover() {
      await withPublisher((publisher) => publisher.recover());
    },
    async settle(operationId, timeoutMs) {
      return withPublisher(async (publisher) => {
        const settled = await publisher.settleInvalidation(operationId as PublishResult['operationId'], { timeoutMs });
        return { pending: settled.pending, reason: settled.reason, state: settled.state };
      });
    },
    async ref(channel) {
      const result = await createRawReader(store).readRefRecord(channel);
      if (result.status === 'missing') return null;
      if (result.status === 'invalid-json') throw result.error; // the original SyntaxError, as before
      const ref = trustRecord('site-ref', result.value);
      return { siteRelease: ref.site_release, generation: ref.generation };
    },
    close() {},
  };
}

/** `<state dir>/integration.db` of a site (contract §7). */
export const integrationDbPath = (site: Pick<CredentialedSite, 'stateDir'>): string => path.join(site.stateDir, 'integration.db');
