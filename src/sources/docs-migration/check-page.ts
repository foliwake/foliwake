// The page side of `foliwake drive check` (check.ts): the document's pictures (stand-in bytes, or downloaded and
// named as the sync reader does it), the mapping a sync would give its page file (the source's rules and an
// engine-assigned page ID; without rules a stand-in path), and the page compiled as a sync compiles it: the
// reader's Markdown unchanged, at its page file, through that mapping (compare.ts compilePage, not stamped), its
// diagnostics placed in the document as acquire-items.ts contentDiagnostics places them.
import path from 'node:path';

import { createApprovedFetch } from '../approved-fetch.js';
import { DEFAULT_LIMITS } from '../coordinator.js';
import type { PageMapping } from '../../content/page-mapping.js';
import { mapLocation } from '../locations.js';
import { type CompiledRule, mapDocument } from '../mappings.js';
import type { OperationContext, SourceDiagnostic } from '../plugin-api.js';
import { type CompiledPage, type Compilation, compilePage } from './compare.js';
import { type PageRun, standIn } from './stamp-ids.js';
import { mediaNameOf } from './versions.js';

type Json = Record<string, any>;
export type Ranges = Array<{ fromLine: number; toLine: number; origin: any }>;

/** The plugin module of the check (@foliwake/google-drive-markdown/doc-check). */
export interface DocCheckModule {
  usableImages(document: Json): string[];
  isHiddenPath(shown: string): boolean;
  subfolderOf(value: unknown): string | null;
  listedProblem(input: { document: Json; shown: string; path: string; subfolder: string }): SourceDiagnostic | null;
  downloadImages(
    input: { document: Json; path: string; subfolder: string },
    op: OperationContext,
  ): Promise<{
    images: Array<{ objectId: string; name: string; bytes: Uint8Array }>;
    diagnostic: SourceDiagnostic | null;
  }>;
  checkDocument(input: Json): {
    markdown: string | null;
    draft: string;
    comparable: string;
    ranges: Ranges;
    diagnostics: SourceDiagnostic[];
    problems: Array<{ message: string; origin?: { element?: string } | null }>;
  };
}

export interface Pictures {
  /** inline object ID → the media name the Markdown uses */
  names: Map<string, { name: string }>;
  /** the image files beside the page file (content-root paths) */
  files: Array<readonly [string, Uint8Array]>;
  /** true: downloaded as a sync downloads them; false: stand-in bytes */
  downloaded: boolean;
  /** the download's failure, as readPage reports it */
  problem: SourceDiagnostic | null;
}

const PAGE_ID = 'drive-check';
const STAND_IN_PATH = '/drive-check';
const DOWNLOAD_TIME_MS = 10 * 60_000;

/** Stand-in bytes for every usable image (stamp-ids.ts standIn), named as the reader names an image. */
export async function standInPictures(run: PageRun, objectIds: readonly string[], page: string): Promise<Pictures> {
  const pictures: Pictures = { names: new Map(), files: [], downloaded: false, problem: null };
  for (const objectId of objectIds) {
    const bytes = await standIn(run, objectId);
    add(pictures, page, objectId, await mediaNameOf(bytes), bytes);
  }
  return pictures;
}

/** Every usable image downloaded by the reader's own code (hosts, types, size limit of a sync). */
export async function downloadedPictures(
  plugin: DocCheckModule,
  input: { document: Json; path: string; subfolder: string },
): Promise<Pictures> {
  const { images, diagnostic } = await plugin.downloadImages(input, downloadOperation());
  const page = input.path;
  const pictures: Pictures = { names: new Map(), files: [], downloaded: true, problem: diagnostic };
  for (const image of images) add(pictures, page, image.objectId, image.name, image.bytes);
  return pictures;
}

function add(pictures: Pictures, page: string, objectId: string, name: string, bytes: Uint8Array): void {
  pictures.names.set(objectId, { name });
  pictures.files.push([path.posix.join(path.posix.dirname(page), name), bytes]);
}

/**
 * The operation the downloads run in: a sync's limits and the engine's approved fetch (public hosts only, its
 * redirect rules, bodies bounded by the media limit), with a budget of its own and no shared rate ledger; ten
 * minutes.
 */
function downloadOperation(): OperationContext {
  const signal = new AbortController().signal;
  const deadline = Date.now() + DOWNLOAD_TIME_MS;
  const limits = { ...DEFAULT_LIMITS };
  const fetch = createApprovedFetch({ signal, deadline, limits, budget: { requests: 0, downloaded: 0 } });
  return { signal, deadline, limits, scratchDir: '', fetch, logger: { info() {}, warn() {} } };
}

/**
 * The mapping a sync gives the page file: the first rule that matches (with the engine's page ID), its ignore or
 * its problem; without rules a stand-in rule that gives only a path (and no fields).
 */
export function mappingFor(rules: readonly CompiledRule[] | null, page: string, sourceId: string): PageMapping {
  if (rules === null) {
    const values = { path: STAND_IN_PATH, fields: {} };
    const synced = { pageId: PAGE_ID, isConverted: true };
    return { kind: 'page', rule: 'a stand-in path (no --mappings)', values, ruleFields: [], ...synced };
  }
  const mapping = mapDocument(rules, page, sourceId);
  return mapping.kind === 'page' ? { ...mapping, pageId: PAGE_ID, isConverted: true } : mapping;
}

/** The page compiled as a sync compiles it, and its diagnostics as a sync records them. */
export async function compileSynced(
  read: { markdown: string; ranges: Ranges; documentId: string },
  pictures: Pictures,
  compilation: Compilation,
  page: string,
): Promise<{ page: CompiledPage; diagnostics: SourceDiagnostic[] }> {
  const version = { page: read.markdown, files: pictures.files };
  const compiled = await compilePage(version, compilation, { file: page, stamped: false });
  const locations = { kind: 'ranges' as const, ranges: read.ranges };
  const diagnostics = compiled.diagnostics.map((d): SourceDiagnostic => ({
    code: d.code,
    severity: d.severity === 'error' ? 'error' : 'warning',
    operation: 'sync',
    source: 'drive-check',
    nativeId: read.documentId,
    origin: mapLocation(locations, d.line, d.column),
    message: d.message,
    fix: d.fix ?? null,
    retryable: false,
  }));
  return { page: compiled, diagnostics };
}
