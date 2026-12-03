// The two versions `foliwake drive to-docs` compares: the Markdown lesson with its image files, and the Markdown
// the Drive folder reader makes of the lesson's Google Docs form (the google-docs converter, the same images
// named by content as `doc-media/<sha-256>.<ext>` beside the page, as readers/doc-page.js names them).
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import type { BlockPack } from '../../content/pack.js';
import { sourceBlocksOf } from '../source-blocks.js';
import type { PageFiles } from './compare.js';
import { type DocsDocument, type DocsElement, type DocsParagraph, type DocsTable, indexed } from './docs-json.js';
import type { LessonImage } from './lesson-inline.js';
import { type IdSlot, type WantedId, firstTabId, mismatchOf, stampRequests, withNamedRanges } from './stamp.js';

interface Converted {
  markdown: string;
  errors: Array<{ message: string; origin: { element?: string } }>;
  /** every slide heading and answer, its ID and where the ID came from (stamp.ts) */
  ids: IdSlot[];
}
type ConvertDocument = (input: Record<string, unknown>) => Converted;

const EXTENSIONS: Record<string, string> = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp', avif: 'avif', heif: 'avif' };

/** The image files of a lesson, by inline object ID (problems for a file that cannot be read). */
export async function lessonImageFiles(file: string, images: readonly LessonImage[], problems: string[]): Promise<Map<string, { url: string; bytes: Uint8Array }>> {
  const out = new Map<string, { url: string; bytes: Uint8Array }>();
  for (const image of images) {
    const target = path.resolve(path.dirname(file), decodeURI(image.url));
    const bytes = await readFile(target).catch(() => null);
    if (bytes === null) problems.push(`image ${image.url}: the file ${target} cannot be read`);
    else out.set(image.objectId, { url: image.url, bytes: new Uint8Array(bytes) });
  }
  return out;
}

/** The Markdown version: the lesson at `lesson/…`, its images where its references point. */
export function markdownVersion(text: string, images: ReadonlyMap<string, { url: string; bytes: Uint8Array }>): PageFiles {
  const files = [...images.values()].map(({ url, bytes }) => [path.posix.normalize(path.posix.join('lesson', decodeURI(url))), bytes] as const);
  return { page: text, files };
}

/** The media name the Drive folder reader gives an image of a document. */
export async function mediaNameOf(bytes: Uint8Array): Promise<string> {
  const format = (await sharp(bytes).metadata()).format ?? 'png';
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  return `doc-media/${digest}.${EXTENSIONS[format] ?? format}`;
}

type Site = { pack: BlockPack; authoringDefault: string | null; title: string; siteUrl?: string | null };

/**
 * The document as this tool writes it, indexed as Google would and with the lesson's IDs as named ranges: what
 * the uploaded document is once stamped (stamp.ts). `problem`: the IDs could not be placed.
 */
export async function stampedDocument(document: DocsDocument, wanted: readonly WantedId[], images: ReadonlyMap<string, Uint8Array>, site: Site): Promise<{ document: DocsDocument; problem: string | null }> {
  const local = indexed(document);
  const version = await documentVersion(local, images, site);
  const { requests, problem } = stampRequests(version.ids, wanted, firstTabId(local));
  return { document: withNamedRanges(local, requests), problem };
}

/**
 * The document as this tool writes it without named ranges (the default since 2026-11-21), indexed as Google
 * would: a slide's ID is the slug of its heading; an answer whose text or place would not give it the lesson's ID
 * (the block's `idValues`, else `a<n>`) gets it typed at the end of its text (` {#left}`), as an author would.
 * `problem`: the document's answers do not match the lesson's.
 */
export async function typedDocument(document: DocsDocument, wanted: readonly WantedId[], images: ReadonlyMap<string, Uint8Array>, site: Site): Promise<{ document: DocsDocument; problem: string | null }> {
  const local = indexed(document);
  const { ids } = await documentVersion(local, images, site);
  const problem = mismatchOf(ids, wanted);
  if (problem !== null) return { document: local, problem };
  const paragraphs = paragraphsByEnd(local);
  for (const [i, slot] of ids.entries()) {
    const id = wanted[i]?.id ?? null;
    if (slot.kind !== 'opt' || id === null || slot.id === id || slot.end === null) continue;
    const found = paragraphs.get(slot.end);
    if (found) typeId(found, id);
  }
  return { document: indexed(local), problem: null };
}

/** Every paragraph of the first tab (tables too) by its end index. */
function paragraphsByEnd(document: DocsDocument): Map<number, DocsParagraph> {
  const out = new Map<number, DocsParagraph>();
  const walk = (content: DocsElement[]): void => {
    for (const element of content) {
      if ('paragraph' in element) {
        if (element.endIndex !== undefined) out.set(element.endIndex, element);
      } else if ('table' in element) walkTable(element);
    }
  };
  const walkTable = (element: DocsTable): void => {
    for (const row of element.table.tableRows) for (const cell of row.tableCells) walk(cell.content);
  };
  walk(document.tabs[0]?.documentTab.body.content ?? []);
  return out;
}

/** ` {#id}` at the end of a paragraph's text (before its line end). */
function typeId(element: DocsParagraph, id: string): void {
  const runs = element.paragraph.elements;
  const last = runs[runs.length - 1];
  if (last && 'textRun' in last) last.textRun = { ...last.textRun, content: last.textRun.content.replace(/\n$/, ` {#${id}}\n`) };
}

/**
 * The document version: the converter's Markdown and the images under their content names (problems: its errors),
 * and the converter's slots (every slide heading and answer with its ID).
 */
export async function documentVersion(
  document: DocsDocument | Record<string, any>,
  images: ReadonlyMap<string, Uint8Array>,
  site: Site,
): Promise<PageFiles & { problems: string[]; ids: IdSlot[] }> {
  const names = new Map<string, { name: string }>();
  const files: Array<readonly [string, Uint8Array]> = [];
  for (const [objectId, bytes] of images) {
    const name = await mediaNameOf(bytes);
    names.set(objectId, { name });
    files.push([`lesson/${name}`, bytes]);
  }
  const specifier: string = '@foliwake/google-docs/blocks';
  const { convertDocument } = (await import(specifier)) as { convertDocument: ConvertDocument };
  const tab = document.tabs?.[0]?.documentTab ?? {};
  const blocks = sourceBlocksOf(site.pack);
  const siteHosts = site.siteUrl ? [new URL(site.siteUrl).hostname.toLowerCase()] : [];
  const tabId = document.tabs?.[0]?.tabProperties?.tabId ?? null;
  const input = { documentId: 'check', tabId, tab, images: names, blocks, fallbackTitle: site.title, authoringDefault: site.authoringDefault, siteHosts };
  const converted = convertDocument(input);
  const problems = converted.errors.map((e) => `${e.origin.element ?? 'document'}: ${e.message}`);
  return { page: converted.markdown, files, problems, ids: converted.ids ?? [] };
}
