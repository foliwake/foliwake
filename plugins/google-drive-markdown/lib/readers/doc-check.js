// One Google Docs document checked the way a sync's readPage checks it, without Drive and without a scan: for
// `foliwake drive check` (the engine's src/sources/docs-migration/check.ts), which reads the document itself.
// The same steps as a sync, in the same order: the listing's skip of hidden names (tree.js; isHiddenPath) and
// its path-length check (doc-items.js docProblem; listedProblem), then those of doc-page.js: the one tab
// (singleTab), the usable images (those acquireImages downloads: downloadImages runs it, else the engine names
// stand-ins), then checkedConversion (conversion errors, size, credentials, temporary URLs). A failure is the
// diagnostic a sync would report, with the same code, message, fix and origin. The source's credentials are not
// known here, so the credential check cannot find them in the text: the engine reports this check as incomplete.
import { inlineImage, referencedInlineObjects } from '@foliwake/google-docs/convert';
import { SourceFailure } from '@foliwake/google-docs/http';

import { MAX_PATH, isHidden } from '../policy.js';
import { createSafeText } from '../safe-text.js';
import { isSafeSubfolder, normalizeSubfolder } from '../settings.js';
import * as docErrors from './doc-errors.js';
import { convertDoc } from './doc-convert.js';
import { acquireImages, checkedConversion, docOrigin, singleTab } from './doc-page.js';

/**
 * @typedef {import('foliwake/plugin-api').SourceBlock} SourceBlock
 * @typedef {import('foliwake/plugin-api').SourceDiagnostic} SourceDiagnostic
 *
 * @typedef {object} CheckInput
 * @property {Record<string, any>} document  the documents.get answer (includeTabsContent)
 * @property {string} shown  the document's path as a sync shows it (`<folders>/<name>`)
 * @property {string} path  its page file in the source (`<folders>/<name>.md`)
 * @property {string} subfolder  the source's `subfolder` setting, normalized ('' for the folder itself)
 * @property {ReadonlyMap<string, { name: string }>} images  usable inline object ID → the media name of its image
 * @property {readonly SourceBlock[] | null} blocks
 * @property {string | null} authoringDefault
 * @property {readonly string[]} siteHosts
 * @property {number} maxPageBytes
 *
 * @typedef {{ code: string, message: string, fix: string | null, origin: unknown }} ConverterIssue
 *
 * @typedef {object} CheckResult
 * @property {string | null} markdown  the page's Markdown (null: readPage would fail)
 * @property {string} draft  the converter's Markdown, also when it has errors ('' without a single tab)
 * @property {string} comparable  the same Markdown with each image named `doc-media/<its object ID>`: what a
 *   diff compares (an image keeps its object ID through an edit; its media name follows its bytes)
 * @property {ReturnType<typeof convertDoc>['ranges']} ranges  where each Markdown line came from
 * @property {SourceDiagnostic[]} diagnostics  readPage's warnings, or its one error
 * @property {ConverterIssue[]} problems  every error of the converter (readPage names the first, counts the rest)
 */

const CHECK_SOURCE = 'drive-check';

/**
 * The texts of messages and origins as a sync of a source with this subfolder makes them (plugin.js: the
 * subfolder is the prefix of every Drive path). No credential of the source is known here.
 * @param {string} subfolder
 */
function safeOf(subfolder) {
  const prefix = subfolder === '' ? '' : `${subfolder}/`;
  return createSafeText({ sourceId: CHECK_SOURCE, prefix, credentialSecrets: [], runtimeSecrets: new Set() });
}

/**
 * The `subfolder` setting as a sync uses it (normalized), or null when the settings refuse it.
 * @param {unknown} value
 * @returns {string | null}
 */
export function subfolderOf(value) {
  return typeof value === 'string' && isSafeSubfolder(value) ? normalizeSubfolder(value) : null;
}

/**
 * Whether a sync's listing skips the document: a folder or file name on its path starts with '.' (tree.js).
 * @param {string} shown  the document's path in the source (`<folders>/<name>`)
 */
export const isHiddenPath = (shown) => isHidden(shown);

/**
 * The error a sync reports for the listed document before it reads it (doc-items.js docProblem: a Drive path
 * longer than MAX_PATH), with the origin readPage gives it (read-page.js fail), or null.
 * @param {{ document: Record<string, any>, shown: string, path: string, subfolder: string }} input
 * @returns {SourceDiagnostic | null}
 */
export function listedProblem(input) {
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
 * @param {Record<string, any>} document
 * @returns {string[]}
 */
export function usableImages(document) {
  const tabbed = tabOf(document);
  if (tabbed === null) return [];
  return referencedInlineObjects(tabbed.tab).filter((objectId) => inlineImage(tabbed.tab, objectId).ok);
}

/**
 * The document's one tab, or null when it has none or several (readPage's error, reported by checkDocument).
 * @param {Record<string, any>} document
 */
function tabOf(document) {
  try {
    return singleTab({ label: '' }, document);
  } catch (error) {
    if (error instanceof SourceFailure) return null;
    throw error;
  }
}

/**
 * Every usable image of the document downloaded and named as readPage does it (acquireImages: allowed hosts,
 * image types, size limit), or the diagnostic of the first that fails.
 * @param {{ document: Record<string, any>, path: string, subfolder: string }} input
 * @param {import('foliwake/plugin-api').OperationContext} op
 * @returns {Promise<{ images: Array<{ objectId: string, name: string, bytes: Uint8Array }>,
 *   diagnostic: SourceDiagnostic | null }>}
 */
export async function downloadImages(input, op) {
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
    const { code, message, fix, retryable } = error;
    const origin = error.origin ?? docOrigin(item);
    const diagnostic = safe.diagnostic({ code, operation: 'readPage', nativeId: id, message, fix, retryable, origin });
    return { images: [], diagnostic };
  }
}

/**
 * The document checked as readPage checks it.
 * @param {CheckInput} input
 * @returns {CheckResult}
 */
export function checkDocument(input) {
  const safe = safeOf(input.subfolder);
  const id = String(input.document.documentId ?? '');
  const item = { doc: { id, shown: input.shown }, nativeId: id, path: input.path, label: labelOf(safe, input, id) };
  /** @type {ConverterIssue[]} */
  let problems = [];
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
    const { code, message, fix, retryable } = error;
    const origin = error.origin ?? docOrigin(item);
    const diagnostic = safe.diagnostic({ code, operation: 'readPage', nativeId: id, message, fix, retryable, origin });
    return { markdown: null, draft, comparable, ranges: [], diagnostics: [diagnostic], problems };
  }
}

/**
 * Each image named by its own object ID (two images with the same bytes share a media name, not an ID).
 * @param {ReadonlyMap<string, { name: string }>} images
 */
const byObjectId = (images) => new Map([...images.keys()].map((objectId) => [objectId, objectNamed(objectId)]));

/** @param {string} objectId */
const objectNamed = (objectId) => ({ name: `doc-media/${objectId}` });

/**
 * How a sync names the document in messages (doc-items.js docLabel).
 * @param {ReturnType<typeof createSafeText>} safe @param {CheckInput} input @param {string} id
 */
const labelOf = (safe, input, id) => `Google Docs document ${safe.shownPath(input.shown, id)} (file id ${id})`;

/**
 * The converter's input, as checkedConversion builds it (for the list of every error).
 * @param {{ doc: { shown: string }, path: string }} item
 * @param {{ id: string, tabId: string | null, tab: any }} read
 * @param {CheckInput} input
 * @param {ReadonlyMap<string, { name: string }>} images  the media names the Markdown gives the images
 */
function conversionInput(item, read, input, images) {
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
