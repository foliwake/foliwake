// The snapshot items of a source sync's acquisition (moved from coordinator.ts `acquire`): one per
// rendered page of a read or retained document, with the page pipeline's diagnostics, the engine's
// page ID, an owned path no other source's selection uses, and every image it references supplied.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { buildSite } from '../content/site.js';
import { readPageDataInputs } from '../content/page-data-inputs.js';
import { type PageInputDigest, pageInputDigest } from '../shared/page-inputs.js';
import { startPhase } from '../observability/timings.js';
import { redactOrigin } from './secrets.js';
import { ownsPath } from './config.js';
import type { Origin, SourceDiagnostic } from './plugin-api.js';
import { type SnapshotItem, type SourceSite, readManifest, readSelection } from './snapshots.js';
import { mapLocation } from './locations.js';
import { type JobContext, diag } from './sync-job.js';
import type { DocumentEntry, SnapshotFiles } from './acquire-read.js';
import type { Discovered } from './acquire-discovery.js';

type Built = Awaited<ReturnType<typeof buildSite>>;
type BuiltPage = Built['pages'][number];

// One snapshot item per rendered page of a document: content diagnostics, the engine's page ID, owned and free paths.
export async function snapshotItemsOf(
  site: SourceSite,
  job: JobContext,
  found: Discovered,
  files: SnapshotFiles,
  built: Built,
): Promise<{ snapshotItems: SnapshotItem[]; pageImages: Map<string, string[]> }> {
  const { source } = job;
  const { diagnostics } = found;
  const { documents } = files;
  const snapshotItems: SnapshotItem[] = [];
  const endItems = startPhase('engine.items');
  const otherPaths = await otherPathsOf(site, source.id);
  const pageImages = new Map<string, string[]>();
  for (const page of built.pages) {
    const doc = documents.get(page.source);
    if (!doc) continue;
    const at = (line: number, column: number): Origin | null => mapLocation(doc.locations, line, column);
    contentDiagnostics(job, diagnostics, page, doc, at);
    if (page.id !== doc.pageId) {
      diagnostics.push(
        diag(
          source,
          'sync',
          'SOURCE_INVALID_OUTPUT',
          `${page.source}: front-matter id ${JSON.stringify(page.id)} is not the engine-assigned page id ${doc.pageId}`,
          { nativeId: doc.nativeId, origin: at(1, 1) },
        ),
      );
      continue;
    }
    if (page.path === null) continue; // reported by its content diagnostics
    if (!ownsPath(source.ownership, page.path))
      diagnostics.push(
        diag(
          source,
          'sync',
          'SOURCE_PATH_NOT_OWNED',
          `${page.source}: path ${page.path} is not owned by source "${source.id}" (owns ${source.owns.join(', ')})`,
          { nativeId: doc.nativeId, origin: at(1, 1) },
        ),
      );
    const owner = otherPaths.get(page.path);
    if (owner !== undefined)
      diagnostics.push(
        diag(
          source,
          'sync',
          'SOURCE_PATH_CONFLICT',
          `${page.source}: path ${page.path} is also used by source "${owner}"`,
          { nativeId: doc.nativeId },
        ),
      );
    const images = await pageImagesOf(job, diagnostics, files, page, doc);
    const data = await pageDataOf(files, page);
    pageImages.set(doc.nativeId, page.images);
    snapshotItems.push({
      native_id: doc.nativeId,
      page_id: doc.pageId,
      path: page.path,
      document: page.source,
      revision: doc.revision,
      digest: pageInputDigest({
        markdownBytes: doc.bytes,
        images,
        mapped: page.mapped,
        data,
        assets: page.assets?.items,
      }),
      locations: doc.locations,
      ...(doc.observed === undefined ? {} : { observed: doc.observed }),
    });
  }
  endItems();
  return { snapshotItems, pageImages };
}

// The paths other sources' selected snapshots use (path → source).
async function otherPathsOf(site: SourceSite, sourceId: string): Promise<Map<string, string>> {
  const otherPaths = new Map<string, string>();
  for (const other of site.sources) {
    if (other.id === sourceId) continue;
    const selection = await readSelection(site, other.id);
    if (!selection) continue;
    for (const item of (await readManifest(site, other.id, selection.snapshot)).items)
      otherPaths.set(item.path, other.id);
  }
  return otherPaths;
}

// The bytes of every image a page references (part of its input digest).
async function pageImagesOf(
  job: JobContext,
  diagnostics: SourceDiagnostic[],
  files: SnapshotFiles,
  page: BuiltPage,
  doc: DocumentEntry,
): Promise<Array<{ path: string; bytes: Uint8Array }>> {
  const { source } = job;
  const { filesDir, written } = files;
  const images: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const image of page.images) {
    // Every referenced image must have been materialized: a snapshot without its media bytes is never complete.
    if (!written.has(image)) {
      diagnostics.push(
        diag(
          source,
          'sync',
          'SOURCE_MEDIA_INCOMPLETE',
          `${page.source}: image ${image} was not supplied by the plugin`,
          { nativeId: doc.nativeId },
        ),
      );
      continue;
    }
    images.push({ path: image, bytes: await readFile(path.join(filesDir, ...image.split('/'))) });
  }
  return images;
}

// The digests of the data files a page links, their records and companions (part of its input digest). The render
// described each from the snapshot's files, so every one is there.
function pageDataOf(files: SnapshotFiles, page: BuiltPage): Promise<PageInputDigest[]> {
  return readPageDataInputs(files.filesDir, page.data);
}

// The page pipeline's diagnostics of one document, located in the source and redacted.
function contentDiagnostics(
  job: JobContext,
  diagnostics: SourceDiagnostic[],
  page: BuiltPage,
  doc: DocumentEntry,
  at: (line: number, column: number) => Origin | null,
): void {
  const { source, redact } = job;
  for (const d of page.diagnostics) {
    diagnostics.push({
      code: d.code,
      severity: d.severity,
      operation: 'sync',
      source: source.id,
      nativeId: doc.nativeId,
      origin: redactOrigin(at(d.line, d.column), redact),
      message: redact(d.message),
      fix: d.fix === null || d.fix === undefined ? null : redact(d.fix),
      retryable: false,
    });
  }
}
