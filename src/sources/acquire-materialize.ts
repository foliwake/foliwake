// Materialize phase of a source sync's acquisition (moved from coordinator.ts `acquire`): the existing
// page pipeline over the materialized source (repeated while retained pages link to a path that changed),
// the snapshot items (acquire-items.ts), then the manifest, the acquisition record and the scope report.
// The snapshot stays in tmp until it is selected.
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { renderDataOf, renderMaterialized } from './engine-render.js';
import { pageCacheDir, sweepPageCache } from '../content/page-cache.js';
import type { buildSite } from '../content/site.js';
import { type Digest, canonicalJson, digestBytes, sha256Hex } from '../shared/canonical.js';
import { phase, startPhase } from '../observability/timings.js';
import {
  type AcquisitionRecord,
  type AffectedReason,
  MAX_CLOSURE_ROUNDS,
  type ScopeReport,
  internalLinkPaths,
} from './scoped.js';
import { type SnapshotId, type SnapshotItem, type SnapshotManifest, type SourceSite } from './snapshots.js';
import { fingerprintsOf } from './scope-plan.js';
import { replacementProblems } from './page-replace.js';
import { attachClaimants } from './path-claims.js';
import { listFiles } from './materialized.js';
import { pageMapperOf, syncedDocuments } from './mappings.js';
import { JobFailure, rejectionOf } from './job-errors.js';
import { type JobContext, diag } from './sync-job.js';
import { snapshotItemsOf } from './acquire-items.js';
import type { ReadSteps, SnapshotFiles } from './acquire-read.js';
import type { Discovered } from './acquire-discovery.js';
import type { AcquireContext, Complete } from './acquire.js';
import type { DocumentsOutcome } from '../collections/document-sync.js';
import type { TablesOutcome } from '../collections/sync-tables.js';
import type { PageAssets } from '../content/page-assets.js';
import { type NameProblemOnPage, namedItems, namesOfSync, noLongerShown } from './sync-assets.js';
import { mapLocation } from './locations.js';
import type { SourceDiagnostic } from './plugin-api.js';
import { redactOrigin } from './secrets.js';

type Built = Awaited<ReturnType<typeof buildSite>>;

/** Renders, checks and records the snapshot read into `files`; throws the first rejection. */
export async function materialize(
  site: SourceSite,
  job: JobContext,
  ctx: AcquireContext,
  found: Discovered,
  files: SnapshotFiles,
  unretain: ReadSteps['unretain'],
  tables: TablesOutcome | null = null,
  privateDocuments: DocumentsOutcome | null = null,
): Promise<Complete> {
  const { source } = job;
  const { scan, diagnostics, retained, requests, outcome, replace, listedModifiedAt } = found;
  const { documents, pluginDiagnostics } = files;
  const report = ctx.report;
  const names = namesOfSync(site, source.id, job.options.assets, ctx.previous);
  const { built, linkCache } = await renderSource(site, job, ctx, found, files, unretain, names.assets);
  const { plan } = found.scope;
  // Retained items' plugin diagnostics as they were acquired (they count, as in the full sync that recorded them).
  if (plan) {
    for (const id of retained) {
      const recorded = plan.record.items[id]!.diagnostics.map((d) => ({ ...d, source: source.id, nativeId: id }));
      diagnostics.push(...recorded);
      pluginDiagnostics.set(id, recorded);
    }
  }
  const { snapshotItems, pageImages } = await snapshotItemsOf(site, job, found, files, built);
  if (tables) diagnostics.push(...tables.diagnostics);
  if (privateDocuments) diagnostics.push(...privateDocuments.diagnostics);
  attachClaimants(diagnostics, built.pages, documents, listedModifiedAt);
  for (const p of replacementProblems(replace.replacements, snapshotItems))
    diagnostics.push(diag(source, 'sync', 'SOURCE_PAGE_REPLACE_MISMATCH', p.message, { nativeId: p.nativeId }));
  const named = await namedItems(built.pages, names);
  diagnostics.push(...named.problems.flatMap((each) => nameProblem(job, documents, each)));
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const rejection = rejectionOf(errors);
  if (rejection) throw rejection;
  snapshotItems.sort((a, b) => compare(a.page_id, b.page_id));
  const { snapshot, identity, record, confirmedIds } = await snapshotRecord(
    site,
    job,
    ctx,
    found,
    files,
    snapshotItems,
    tables,
    named.assets,
    withFiles(privateDocuments),
  );
  reportScope(report, found, files, { snapshotItems, confirmedIds, linkCache, pageImages });
  const itemsAtSelect = async () =>
    (await noLongerShown(built.pages, job.options.assets)).flatMap((each) => nameProblem(job, documents, each));
  const readIds = snapshotItems.filter((i) => !retained.has(i.native_id)).map((i) => i.native_id);
  return {
    kind: 'complete',
    tmp: ctx.tmp,
    snapshot,
    identity,
    items: snapshotItems,
    requests,
    outcome,
    replace,
    scan,
    diagnostics,
    record,
    readIds,
    confirmedIds,
    itemsAtSelect,
    scope: report,
  };
}

// A problem of a catalog item that no page told itself, at its place in the source.
function nameProblem(
  job: JobContext,
  documents: SnapshotFiles['documents'],
  { page, at, problem }: NameProblemOnPage,
): SourceDiagnostic[] {
  const doc = documents.get(page.source);
  if (doc === undefined) return [];
  const origin = redactOrigin(mapLocation(doc.locations, at.line, at.column), job.redact);
  const extra = { nativeId: doc.nativeId, origin, fix: job.redact(problem.fix) };
  return [diag(job.source, 'sync', problem.code, job.redact(problem.message), extra)];
}

// ---- the existing page pipeline over the materialized source (repeated while retained pages link to a path that
// changed)
async function renderSource(
  site: SourceSite,
  job: JobContext,
  ctx: AcquireContext,
  found: Discovered,
  files: SnapshotFiles,
  unretain: ReadSteps['unretain'],
  assets: PageAssets | null,
): Promise<{ built: Built; linkCache: Map<string, Set<string>> }> {
  const { source } = job;
  const { retained, baseByNative, siteBlocks, authoringDefault, scope } = found;
  const { filesDir, documents, written } = files;
  const { fallBack } = scope;
  const cache = { stateDir: site.stateDir, digestOf: (file: string) => written.get(file) };
  const data = renderDataOf(job);
  const report = ctx.report;
  let built: Awaited<ReturnType<typeof buildSite>>;
  // The source's path mappings give each document its path and metadata (front matter wins key by key).
  // A document that writes no `id` gets its bound page ID (content-source-plugins.md §5.2).
  const mapperNow = () => {
    const synced = syncedDocuments([...documents].map(([document, entry]) => ({ document, ...entry })));
    return pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [], ...synced }]);
  };
  const linkCache = new Map<string, Set<string>>();
  for (let round = 0; ; round += 1) {
    const mapper = mapperNow();
    const render = { filesDir, tmp: ctx.tmp, siteBlocks, authoringDefault, mapper, assets, ...cache, ...data };
    built = await phase('engine.render', () => renderMaterialized(render));
    const { plan } = scope;
    if (!plan || retained.size === 0) break;
    const pathOf = new Map(built.pages.map((p) => [p.source, p.path]));
    const changedPaths = new Set<string>();
    for (const [document, entry] of documents) {
      if (retained.has(entry.nativeId)) continue;
      const before = baseByNative.get(entry.nativeId);
      const now = pathOf.get(document) ?? null;
      if (!before) {
        if (now !== null) changedPaths.add(now);
      } else if (before.path !== now) {
        changedPaths.add(before.path);
        if (now !== null) changedPaths.add(now);
      }
    }
    for (const id of report?.removed ?? []) {
      const before = baseByNative.get(id);
      if (before) changedPaths.add(before.path);
    }
    const linkers: string[] = [];
    if (changedPaths.size > 0) {
      for (const id of retained) {
        const before = baseByNative.get(id)!;
        let links = linkCache.get(id);
        if (!links) {
          links = internalLinkPaths(documents.get(before.document)?.bytes ?? new Uint8Array());
          linkCache.set(id, links);
        }
        if ([...links].some((l) => changedPaths.has(l))) linkers.push(id);
      }
    }
    if (linkers.length === 0) break;
    if (round + 1 >= MAX_CLOSURE_ROUNDS) {
      fallBack(
        'SCOPED_CLOSURE_UNBOUNDED',
        `retained pages still linked to changed paths after ${MAX_CLOSURE_ROUNDS} rounds; every item is read`,
      );
      await unretain([...retained], 'fallback');
    } else {
      await unretain(linkers.sort(compare), 'links-to-changed-path');
    }
  }
  await sweepPageCache(pageCacheDir(site.stateDir));
  return { built, linkCache };
}

/** Documents to record; null without any, so that the snapshot is the one of a source that has none. */
const withFiles = (documents: DocumentsOutcome | null): DocumentsOutcome | null =>
  Object.keys(documents?.files ?? {}).length > 0 ? documents : null;

// ---- manifest (the snapshot stays in tmp until it is selected)
async function snapshotRecord(
  site: SourceSite,
  job: JobContext,
  ctx: AcquireContext,
  found: Discovered,
  snapshotFiles: SnapshotFiles,
  snapshotItems: SnapshotItem[],
  tables: TablesOutcome | null,
  named: SnapshotManifest['assets'] | null,
  privateDocuments: DocumentsOutcome | null,
): Promise<{
  snapshot: SnapshotId;
  identity: Omit<SnapshotManifest, 'created_at'>;
  record: AcquisitionRecord;
  confirmedIds: string[];
}> {
  const { source } = job;
  const { scan, registered, diagnostics, byNative, authoringDefault, confirmed, retained } = found;
  const { plan } = found.scope;
  const { filesDir, documents, itemMedia, written, media, pluginDiagnostics, mediaFingerprints } = snapshotFiles;
  await rm(path.join(ctx.tmp, 'scratch'), { recursive: true, force: true });
  if (plan || media.retained > 0) {
    // Files kept from the baseline that no item of the merged snapshot uses any more (a re-read page dropped them,
    // or a fallback after copying started read every item).
    const used = new Set<string>([...documents.keys()]);
    for (const set of itemMedia.values()) for (const f of set) used.add(f);
    for (const file of written.keys())
      if (!used.has(file)) await rm(path.join(filesDir, ...file.split('/')), { force: true });
  }
  const files: Record<string, Digest> = {};
  const endManifest = startPhase('snapshot.manifest');
  // Every write records the digest of what it wrote (read and hashed, or a verified link of the base):
  // only a file without one is hashed here.
  for (const file of await listFiles(filesDir))
    files[file] = written.get(file) ?? digestBytes(await readFile(path.join(filesDir, ...file.split('/'))));
  endManifest();
  const identity: Omit<SnapshotManifest, 'created_at'> = {
    schema: 'source-snapshot/1',
    site: site.id,
    source: source.id,
    plugin: source.plugin,
    packageVersion: registered.packageVersion,
    normalizationVersion: registered.normalizationVersion,
    config_digest: ctx.configDigest,
    // The rules the paths were made with: whoever compiles this snapshot applies these, not the configuration's.
    ...(source.mappings ? { mappings: source.mappings } : {}),
    consistency: scan.consistency,
    revision: scan.revision,
    binding: scan.binding,
    items: snapshotItems,
    files,
    // Raw tables of collections (structured-content.md §5.4): only when the sync read some, so others are unchanged.
    ...(tables && Object.keys(tables.tables).length > 0 ? { tables: tables.tables } : {}),
    ...(privateDocuments ? { collection_documents: privateDocuments.files } : {}),
    // Sheet tabs read without a revision marker (§5.6): only when there are some.
    ...(tables?.unmarked ? { tables_without_revision: tables.unmarked } : {}),
    // Items of the media catalog (media-catalog.md §6.1): only when the pages name some, so others are unchanged.
    ...(named ? { assets: named } : {}),
    diagnostics: { warnings: diagnostics.length },
  };
  const snapshot: SnapshotId = `ss_${sha256Hex(canonicalJson(identity)).slice(0, 32)}`;
  const record: AcquisitionRecord = {
    schema: 'source-snapshot-acquisition/1',
    snapshot,
    access: ctx.access,
    items: {},
  };
  for (const item of snapshotItems)
    record.items[item.native_id] = {
      media: [...(itemMedia.get(item.native_id) ?? [])],
      diagnostics: pluginDiagnostics.get(item.native_id) ?? [],
    };
  const fingerprints = fingerprintsOf(snapshotItems, byNative, mediaFingerprints, files, authoringDefault);
  if (fingerprints) record.fingerprints = fingerprints;
  if (privateDocuments) record.documents = privateDocuments.fingerprints;
  const edits = editsOf(snapshotItems, found);
  if (Object.keys(edits).length > 0) record.edits = edits;
  const confirmedIds = plan ? [...confirmed].filter((id) => retained.has(id)).sort(compare) : [];
  return { snapshot, identity, record, confirmedIds };
}

/** The `editFingerprint` of every item read now; a kept item has none: what was listed is not what it holds. */
function editsOf(items: readonly SnapshotItem[], { byNative, retained }: Discovered): Record<string, string> {
  const edits: Record<string, string> = {};
  for (const { native_id: id } of items) {
    const edit = byNative.get(id)?.editFingerprint;
    if (typeof edit === 'string' && !retained.has(id)) edits[id] = edit;
  }
  return edits;
}

interface Rendered {
  snapshotItems: SnapshotItem[];
  confirmedIds: string[];
  linkCache: Map<string, Set<string>>;
  pageImages: Map<string, string[]>;
}

// What a requested scope actually read, retained and reused, and which retained pages it affects.
function reportScope(report: ScopeReport | null, found: Discovered, files: SnapshotFiles, rendered: Rendered): void {
  const { items, retained, reasons, baseByNative } = found;
  const { plan } = found.scope;
  const { documents, sharedChanged, media } = files;
  const { snapshotItems, confirmedIds, linkCache, pageImages } = rendered;
  if (report) {
    report.mode = plan ? 'scoped' : 'full';
    report.listed = items.length;
    report.read = items
      .filter((i) => !retained.has(i.nativeId))
      .map((i) => ({
        nativeId: i.nativeId,
        reasons: reasons.get(i.nativeId) ?? (report.fallback ? ['fallback'] : []),
      }));
    report.retained = [...retained].sort(compare);
    report.confirmed = confirmedIds;
    const wanted = new Set(report.requested ?? []);
    report.readRequested = report.read.filter((r) => wanted.has(r.nativeId)).map((r) => r.nativeId);
    report.readNotRequested = report.read.filter((r) => !wanted.has(r.nativeId));
    if (report.retained.some((id) => wanted.has(id)))
      throw new JobFailure('SOURCE_SYNC_FAILED', 'internal: a requested item was retained');
    report.media = media;
    if (plan) {
      const updatedPaths = new Set<string>();
      for (const item of snapshotItems) {
        if (retained.has(item.native_id)) continue;
        const before = baseByNative.get(item.native_id);
        if (!before || before.digest !== item.digest) updatedPaths.add(item.path);
      }
      for (const item of snapshotItems) {
        if (!retained.has(item.native_id)) continue;
        const why: AffectedReason[] = [];
        const links =
          linkCache.get(item.native_id) ?? internalLinkPaths(documents.get(item.document)?.bytes ?? new Uint8Array());
        if ([...links].some((l) => updatedPaths.has(l))) why.push('links-to-updated-page');
        if ((pageImages.get(item.native_id) ?? []).some((f) => sharedChanged.has(f))) why.push('shared-media-changed');
        if (why.length)
          report.affected.push({ nativeId: item.native_id, pageId: item.page_id, path: item.path, reasons: why });
      }
    }
  }
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
