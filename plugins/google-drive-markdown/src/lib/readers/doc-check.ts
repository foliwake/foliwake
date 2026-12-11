// One Google Docs document checked the way a sync's readPage checks it, without Drive and without a scan,
// for `foliwake drive check` (the engine's src/sources/docs-migration/check.ts). Details below.

/*
 * One Google Docs document checked the way a sync's readPage checks it, without Drive and without a scan: for
 * `foliwake drive check` (the engine's src/sources/docs-migration/check.ts), which reads the document itself.
 * The same steps as a sync, in the same order: the listing's skip of hidden names (tree.ts; isHiddenPath) and
 * its path-length check (doc-items.ts docProblem; listedProblem), then those of doc-page.ts: the one tab
 * (singleTab), the usable images (those acquireImages downloads: downloadImages runs it, else the engine names
 * stand-ins), then checkedConversion (conversion errors, size, credentials, temporary URLs). A failure is the
 * diagnostic a sync would report, with the same code, message, fix and origin. The source's credentials are not
 * known here, so the credential check cannot find them in the text: the engine reports this check as incomplete.
 */
import { inlineImage, referencedInlineObjects } from '@foliwake/google-docs/convert';
import { SourceFailure } from '@foliwake/google-docs/http';
import type { OperationContext, SourceBlock, SourceDiagnostic } from 'foliwake/plugin-api';

import { MAX_PATH, isHidden } from '../policy.js';
import { createSafeText, type SafeText } from '../safe-text.js';
import { isSafeSubfolder, normalizeSubfolder } from '../settings.js';
import { convertDoc } from './doc-convert.js';
import * as docErrors from './doc-errors.js';
import { acquireImages, checkedConversion, docOrigin, singleTab } from './doc-page.js';

type CheckInput = {
  /** the documents.get answer (includeTabsContent) */
  document: Record<string, any>;
  /** the document's path as a sync shows it (`<folders>/<name>`) */
  shown: string;
  /** its page file in the source (`<folders>/<name>.md`) */
  path: string;
  /** the source's `subfolder` setting, normalized ('' for the folder itself) */
  subfolder: string;
  /** usable inline object ID → the media name of its image */
  images: ReadonlyMap<string, { name: string }>;
  blocks: readonly SourceBlock[] | null;
  authoringDefault: string | null;
  siteHosts: readonly string[];
  maxPageBytes: number;
};

type ConverterIssue = { code: string; message: string; fix: string | null; origin: unknown };

type CheckResult = {
  /** the page's Markdown (null: readPage would fail) */
  markdown: string | null;
  /** the converter's Markdown, also when it has errors ('' without a single tab) */
  draft: string;
  /**
   * the same Markdown with each image named `doc-media/<its object ID>`: what a diff compares (an image keeps
   * its object ID through an edit; its media name follows its bytes)
   */
  comparable: string;
  /** where each Markdown line came from */
  ranges: ReturnType<typeof convertDoc>['ranges'];
  /** readPage's warnings, or its one error */
  diagnostics: SourceDiagnostic[];
  /** every error of the converter (readPage names the first, counts the rest) */
  problems: ConverterIssue[];
};

const CHECK_SOURCE = 'drive-check';

/**
 * The texts of messages and origins as a sync of a source with this subfolder makes them (plugin.ts: the
 * subfolder is the prefix of every Drive path). No credential of the source is known here.
 */
function safeOf(subfolder: string) {
  const prefix = subfolder === '' ? '' : `${subfolder}/`;
  return createSafeText({ sourceId: CHECK_SOURCE, prefix, credentialSecrets: [], runtimeSecrets: new Set() });
}

/** The `subfolder` setting as a sync uses it (normalized), or null when the settings refuse it. */
export function subfolderOf(value: unknown): string | null {
  return typeof value === 'string' && isSafeSubfolder(value) ? normalizeSubfolder(value) : null;
}

/**
 * Whether a sync's listing skips the document: a folder or file name on its path starts with '.' (tree.ts).
 * `shown`: the document's path in the source (`<folders>/<name>`).
 */
export const isHiddenPath = (shown: string) => isHidden(shown);

/**
 * The error a sync reports for the listed document before it reads it (doc-items.ts docProblem: a Drive path
 * longer than MAX_PATH), with the origin readPage gives it (read-page.ts fail), or null.
 */
export function listedProblem(input: {
  document: Record<string, any>;
  shown: string;
  path: string;
  subfolder: string;
}): SourceDiagnostic | null {
  const safe = safeOf(input.subfolder);
  const file = safe.drivePath(input.shown);
  if (file.length <= MAX_PATH && safe.drivePath(input.path).length <= MAX_PATH) return null;
  const { code, message, fix } = docErrors.docPathTooLong(MAX_PATH);
  const nativeId = String(input.document.documentId ?? '');
  const origin = safe.fileOrigin(file);
  return safe.diagnostic({ code, operation: 'readPage', nativeId, message, fix: fix ?? null, origin });
}

/**
 * The inline objects of the document's one tab that a sync downloads (an image it can use); none when the
 * document has no single tab (checkDocument then reports it).
 */
export function usableImages(document: Record<string, any>): string[] {
  const tabbed = tabOf(document);
  if (tabbed === null) return [];
  return referencedInlineObjects(tabbed.tab).filter((objectId) => inlineImage(tabbed.tab, objectId).ok);
}

/** The document's one tab, or null when it has none or several (readPage's error, reported by checkDocument). */
function tabOf(document: Record<string, any>) {
  try {
    return singleTab({ label: '' }, document);
  } catch (error) {
    if (error instanceof SourceFailure) return null;
    throw error;
  }
}

/** The diagnostic a sync's readPage reports for a SourceFailure of the document. */
function failureDiagnostic(safe: SafeText, error: SourceFailure, item: { doc: { id: string }; nativeId: string }) {
  const { code, message, fix, retryable } = error;
  const origin = error.origin ?? docOrigin(item);
  const nativeId = item.nativeId;
  return safe.diagnostic({ code, operation: 'readPage', nativeId, message, fix, retryable, origin });
}

type Downloaded = {
  images: Array<{ objectId: string; name: string; bytes: Uint8Array }>;
  diagnostic: SourceDiagnostic | null;
};

/**
 * Every usable image of the document downloaded and named as readPage does it (acquireImages: allowed hosts,
 * image types, size limit), or the diagnostic of the first that fails.
 */
export async function downloadImages(
  input: { document: Record<string, any>; path: string; subfolder: string },
  op: OperationContext,
): Promise<Downloaded> {
  const safe = safeOf(input.subfolder);
  const id = String(input.document.documentId ?? '');
  const item = { doc: { id }, nativeId: id, path: input.path };
  const tabbed = tabOf(input.document);
  if (tabbed === null) return { images: [], diagnostic: null }; // checkDocument reports it
  try {
    const acquired = await acquireImages(item, tabbed.tab, tabbed.tabId, op);
    return { images: acquired.map(({ objectId, name, bytes }) => ({ objectId, name, bytes })), diagnostic: null };
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    return { images: [], diagnostic: failureDiagnostic(safe, error, item) };
  }
}

/** The document checked as readPage checks it. */
export function checkDocument(input: CheckInput): CheckResult {
  const safe = safeOf(input.subfolder);
  const id = String(input.document.documentId ?? '');
  const item = { doc: { id, shown: input.shown }, nativeId: id, path: input.path, label: labelOf(safe, input, id) };
  let problems: ConverterIssue[] = [];
  let draft = '';
  let comparable = '';
  const listed = listedProblem(input);
  if (listed !== null) return { markdown: null, draft, comparable, ranges: [], diagnostics: [listed], problems };
  try {
    const { tab, tabId } = singleTab(item, input.document);
    const read = { id, tabId, tab };
    ({ errors: problems, markdown: draft } = convertDoc(conversionInput(item, read, input, input.images)));
    comparable = convertDoc(conversionInput(item, read, input, byObjectId(input.images))).markdown;
    const request = { nativeId: id, ...input };
    const checked = checkedConversion({ safe }, item, request, read, input.images, input);
    const { markdown, ranges } = checked.converted;
    return { markdown, draft, comparable, ranges, diagnostics: checked.warnings, problems };
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const diagnostic = failureDiagnostic(safe, error, item);
    return { markdown: null, draft, comparable, ranges: [], diagnostics: [diagnostic], problems };
  }
}

/** Each image named by its own object ID (two images with the same bytes share a media name, not an ID). */
const byObjectId = (images: ReadonlyMap<string, { name: string }>) =>
  new Map([...images.keys()].map((objectId) => [objectId, objectNamed(objectId)]));

const objectNamed = (objectId: string) => ({ name: `doc-media/${objectId}` });

/** How a sync names the document in messages (doc-items.ts docLabel). */
const labelOf = (safe: SafeText, input: CheckInput, id: string) =>
  `Google Docs document ${safe.shownPath(input.shown, id)} (file id ${id})`;

/**
 * The converter's input, as checkedConversion builds it (for the list of every error).
 * `images`: the media names the Markdown gives the images.
 */
function conversionInput(
  item: { doc: { shown: string }; path: string },
  read: { id: string; tabId: string | null; tab: any },
  input: CheckInput,
  images: ReadonlyMap<string, { name: string }>,
) {
  return {
    documentId: read.id,
    tabId: read.tabId,
    tab: read.tab,
    fallbackTitle: (item.doc.shown ?? item.path).split('/').pop() ?? '',
    images,
    blocks: input.blocks,
    authoringDefault: input.authoringDefault,
    siteHosts: input.siteHosts,
  };
}
