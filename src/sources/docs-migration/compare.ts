// "The same page": a Markdown lesson and the Markdown its Google Docs form converts to, both compiled by the
// local engine with the site's blocks, compared by body, title, description and page fields; the bodies line by
// line (what compare-notes.ts accepts is a note: a generated heading ID, a line break in a paragraph), aligned
// so an added or removed line is one difference (every difference is listed, not only the first). A published page names an image by its bytes (`media/sha256-…`), so the lesson's
// `../images/x.png` and the document's `doc-media/<sha>.png` are the same image when their bytes are. Google's
// DOCX import re-encodes pictures, so where two lines differ only in such names the pictures are compared by
// their pixels (pictures.ts): the same picture is a note (the page will name the document's bytes), not a
// difference.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';

import type { BlockPack } from '../../content/pack.js';
import type { PageMapping } from '../../content/page-mapping.js';
import type { PageReferences } from '../../content/reference-resolve.js';
import type { Diagnostic } from '../../content/diagnostics.js';
import { buildSite } from '../../content/site.js';
import { type PageNote, hunkNotes } from './compare-notes.js';
import { comparePictures } from './pictures.js';

export type { PageNote } from './compare-notes.js';

export interface CompiledPage {
  title: string | null;
  description: string | null;
  /** the page fields (front matter and the rule's values), as the page's entry has them */
  fields: Readonly<Record<string, unknown>>;
  body: string;
  errors: string[];
  /** every diagnostic of the page pipeline (lines of the file as written: see PagePlace) */
  diagnostics: Diagnostic[];
  /** the bytes of each image the body names (`sha256-<hex>` → bytes) */
  media: ReadonlyMap<string, Uint8Array>;
}

export interface Compilation {
  pack: BlockPack;
  authoringDefault: string | null;
  references?: PageReferences;
  /** the source rule's values for the page (its fields, title, lang …), as a sync gives them; absent: none */
  mapping?: PageMapping | null;
  /** the `links.external` globs of site.yaml, as a sync compiles with them; absent: none */
  externalLinks?: string[];
  /** the `readers` of site.yaml, as a sync compiles with it; absent: none */
  readers?: ReadersSetting;
}

/** Files of one compiled version: the page at `lesson/<name>.md` and other files by content-root path. */
export interface PageFiles {
  page: string;
  files: ReadonlyArray<readonly [string, Uint8Array]>;
}

export interface Difference {
  field: 'title' | 'description' | 'fields' | 'body';
  line: number;
  markdown: string;
  document: string;
  /** pictures on the line that differ, and how (pictures.ts) */
  pictures?: string;
}

/** A picture the document carries with other bytes but the same pixels: the page will name the new bytes. */
export interface PictureNote {
  line: number;
  markdown: string;
  document: string;
  detail: string;
}

export interface Comparison {
  differences: Difference[];
  pictures: PictureNote[];
  /** what differs but is accepted (compare-notes.ts) */
  notes: PageNote[];
}

const PAGE_FRONT = '---\nid: docs-check\npath: /docs-check\n';
const PAGE_FILE = 'lesson/page.md';

/**
 * Where the page is compiled: its file in the content root, and whether its front matter gets PAGE_FRONT (an ID
 * and a path of its own, for comparing two versions) or stays as written (its ID and path then come from the
 * mapping, as a sync gives them: drive check).
 */
export interface PagePlace {
  file: string;
  stamped: boolean;
}

const COMPARED: PagePlace = { file: PAGE_FILE, stamped: true };

/** Compiles one version in a temporary content root (removed afterwards). */
export async function compilePage(
  version: PageFiles,
  compilation: Compilation,
  place: PagePlace = COMPARED,
): Promise<CompiledPage> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-to-docs-'));
  try {
    for (const [relative, bytes] of version.files) await writeAt(dir, relative, bytes);
    const text = place.stamped ? version.page.replace(/^---\n/, PAGE_FRONT) : version.page;
    await writeAt(dir, place.file, new TextEncoder().encode(text));
    const built = await buildSite({
      cwd: dir,
      contentRoot: dir,
      siteBlocks: { pack: compilation.pack },
      authoringDefault: compilation.authoringDefault,
      references: compilation.references,
      ...(compilation.externalLinks ? { externalLinks: compilation.externalLinks } : {}),
      ...(compilation.readers ? { readers: compilation.readers } : {}),
      mapper: mapperOf(compilation.mapping ?? null, place.file),
    });
    const page = built.pages[0];
    const errors = built.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code}: ${d.message}`);
    const media = new Map(version.files.map(([, bytes]) => [`sha256-${digestOf(bytes)}`, bytes] as const));
    const body = byContent(page?.body ?? '', version.files);
    const { diagnostics } = built;
    const [title, description, fields] = [page?.title ?? null, page?.description ?? null, page?.fields ?? {}];
    return { title, description, fields, body, errors, diagnostics, media };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The page's rule values for the one page file (the rest of the root has none). */
function mapperOf(mapping: PageMapping | null, pageFile: string) {
  if (mapping === null) return null;
  return (file: string): PageMapping | null => (file === pageFile ? mapping : null);
}

async function writeAt(dir: string, relative: string, bytes: Uint8Array): Promise<void> {
  const target = path.join(dir, ...relative.split('/'));
  const inside = path.relative(dir, target);
  if (inside.startsWith('..') || path.isAbsolute(inside)) {
    throw new Error(`${JSON.stringify(relative)} is not a path inside the content root`);
  }
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

/** The body with each local image URL replaced by its bytes' digest. */
function byContent(body: string, files: PageFiles['files']): string {
  let out = body;
  for (const [relative, bytes] of files) {
    out = out.split(`/media/${relative}?`).join(`/media/sha256-${digestOf(bytes)}?`);
  }
  return out;
}

const digestOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const MEDIA = /sha256-[0-9a-f]{64}/g;

/** Every difference of title, description, fields and body (body line by line), the pictures re-encoded alike, the notes. */
export async function differences(markdown: CompiledPage, document: CompiledPage): Promise<Comparison> {
  const out: Comparison = { differences: [], pictures: [], notes: [] };
  if (markdown.title !== document.title) out.differences.push({ field: 'title', line: 1, markdown: String(markdown.title), document: String(document.title) });
  if (markdown.description !== document.description) {
    out.differences.push({ field: 'description', line: 1, markdown: String(markdown.description), document: String(document.description) });
  }
  const fields = [JSON.stringify(markdown.fields), JSON.stringify(document.fields)] as const;
  if (fields[0] !== fields[1]) out.differences.push({ field: 'fields', line: 1, markdown: fields[0], document: fields[1] });
  for (const hunk of hunksOf(markdown.body.split('\n'), document.body.split('\n'))) {
    const notes = hunkNotes(hunk.left, hunk.right, hunk.at);
    if (notes !== null) {
      out.notes.push(...notes);
      continue;
    }
    for (let k = 0; k < Math.max(hunk.left.length, hunk.right.length); k += 1) {
      const [left, right] = [hunk.left[k], hunk.right[k]];
      const line = { field: 'body' as const, line: hunk.at + k + 1, markdown: left ?? '(none)', document: right ?? '(none)' };
      const pictures = left !== undefined && right !== undefined ? await samePictures(left, right, markdown.media, document.media) : null;
      if (pictures?.same) for (const note of pictures.notes) addPicture(out.pictures, { line: line.line, ...note });
      else out.differences.push(pictures ? { ...line, pictures: pictures.detail } : line);
    }
  }
  return out;
}

/** A re-encoded picture once: its first line (a page names one picture in src and srcset, on several lines). */
function addPicture(pictures: PictureNote[], note: PictureNote): void {
  if (!pictures.some((p) => p.markdown === note.markdown && p.document === note.document)) pictures.push(note);
}

export interface Hunk {
  /** the index of its first Markdown line (or where its lines would be) */
  at: number;
  left: string[];
  right: string[];
}

/**
 * The runs of lines that differ, aligned by a longest common subsequence (a line added shifts nothing else); the
 * common head and tail are skipped first, so the table covers only the changed middle.
 */
export function hunksOf(all: string[], other: string[]): Hunk[] {
  let head = 0;
  while (head < all.length && head < other.length && all[head] === other[head]) head += 1;
  let tail = 0;
  while (tail < all.length - head && tail < other.length - head && all[all.length - 1 - tail] === other[other.length - 1 - tail]) tail += 1;
  const a = all.slice(head, all.length - tail);
  const b = other.slice(head, other.length - tail);
  return middleHunks(a, b).map((hunk) => ({ ...hunk, at: hunk.at + head }));
}

function middleHunks(a: string[], b: string[]): Hunk[] {
  const width = b.length + 1;
  const common = new Int32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] = a[i] === b[j] ? (common[(i + 1) * width + j + 1] as number) + 1 : Math.max(common[(i + 1) * width + j] as number, common[i * width + j + 1] as number);
    }
  }
  const hunks: Hunk[] = [];
  let open: Hunk | null = null;
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      [open, i, j] = [null, i + 1, j + 1];
      continue;
    }
    if (open === null) hunks.push((open = { at: i, left: [], right: [] }));
    const down = i < a.length && (j >= b.length || (common[(i + 1) * width + j] as number) >= (common[i * width + j + 1] as number));
    if (down) open.left.push(a[i++] as string);
    else open.right.push(b[j++] as string);
  }
  return hunks;
}

/**
 * Whether two lines differ only in the pictures they name and those show the same pixels; null when they differ
 * in something else.
 */
async function samePictures(left: string, right: string, leftMedia: CompiledPage['media'], rightMedia: CompiledPage['media']) {
  const names = [left.match(MEDIA) ?? [], right.match(MEDIA) ?? []] as const;
  if (names[0].length === 0 || names[0].length !== names[1].length) return null;
  let i = 0;
  if (right.replace(MEDIA, () => names[0][i++] ?? '') !== left) return null;
  const notes: Array<Omit<PictureNote, 'line'>> = [];
  const problems: string[] = [];
  for (const [k, name] of names[0].entries()) {
    const other = names[1][k] as string;
    if (name === other) continue;
    const [mine, theirs] = [leftMedia.get(name), rightMedia.get(other)];
    const verdict = mine && theirs ? await comparePictures(mine, theirs) : { same: false, detail: 'a picture file is missing' };
    if (verdict.same) notes.push({ markdown: name, document: other, detail: verdict.detail });
    else problems.push(`picture ${k + 1}: ${verdict.detail}`);
  }
  return { same: problems.length === 0, notes, detail: problems.join('; ') };
}
