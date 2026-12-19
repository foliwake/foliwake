// `foliwake drive to-docs`: moves one Markdown lesson of a Drive folder to a Google Docs document of the same
// name, without changing its page. Run by the owner on their computer, against the local Drive folder.
//   1. The lesson is written in the block-table convention (lesson-model.ts); what it cannot carry stops here.
//   2. Local check: that form, read back by the google-docs converter, must compile to the same page
//      (compare.ts). A slide's ID is the slug of its heading (like EDS): a heading whose ID
//      changes is a note. An answer whose text or place would not give it its ID gets it typed (` {#left}`,
//      versions.ts typedDocument). --stamp-ids (as before 2026-11-21) writes no ID and keeps the lesson's IDs as
//      named ranges (stamp.ts) instead.
//   3. A Word file is written (docx-writer.ts) — for inspection, or to upload by hand: the form just checked.
//   4. --upload: Google converts it in the lesson folder (owner's OAuth, drive.file); with --stamp-ids the IDs are
//      stamped on the real document (one batchUpdate at the revision read); it is read back and checked the same
//      way. A difference stops the run unless --accept-diff. --doc --stamp-ids stamps the IDs a document lacks.
//   4b. --doc <ID> --replace-content: the Word file is written into that existing document instead (the same file
//      ID and page, its version history kept), after its current page is compared with the Markdown's and
//      printed; refused with suggestions or another revision than the one checked (replace-content.ts).
//   5. --commit --archive <dir>: the Markdown file is moved out of the source folder. The next sync finds the
//      document at the same page file: SOURCE_PAGE_REPLACED, the same page ID, address and history.
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { readSiteCode } from '../../content/site-code.js';
import { localReferences } from '../../content/reference-resolve.js';
import type { BlockPack } from '../../content/pack.js';
import type { PageMapping } from '../../content/page-mapping.js';
import { type Comparison, type Compilation, type Difference, type PageNote, type PictureNote, compilePage, differences } from './compare.js';
import { type DocxImage, docxImage, docxOf } from './docx-writer.js';
import type { DocsDocument } from './docs-json.js';
import { type FetchLike, type OAuthClient, SCOPE_DRIVE_FILE, authorize, batchUpdate, readDocument, readImages, uploadAsDoc } from './google.js';
import { lessonDocument } from './lesson-model.js';
import { type InPlaceReport, replaceInPlace } from './replace-content.js';
import { type WantedId, firstTabId, stampRequests } from './stamp.js';
import { documentVersion, lessonImageFiles, markdownVersion, stampedDocument, typedDocument } from './versions.js';

export interface ToDocsOptions {
  /** the lesson file (`…/lesson/ru.md`) in the local Drive folder */
  file: string;
  /** the language its blocks are labelled in (default: the file name, `ru`) */
  lang?: string;
  /** the site's code folder (with components/) */
  codeRoot: string;
  /** the source rule's values for the page (--tree): both versions compile with them, as a sync would */
  mapping?: PageMapping | null;
  /** --site-url: the site's address a root link (`/lessons/x`) is written under, and read back as a root path */
  siteUrl?: string | null;
  /** where the Word file is written */
  out: string;
  /** upload into this Drive folder ID (the lesson's `lesson/` folder) with the owner's OAuth client */
  upload: { folderId: string; client: OAuthClient } | null;
  /** check an uploaded document again instead of uploading (its Drive file ID) */
  documentId: string | null;
  /** --replace-content: write the lesson into document `documentId` in place (the same file ID) */
  replaceContent?: boolean;
  /** --if-revision: with replaceContent, the revision the document must be at (a dry run printed it) */
  ifRevision?: string | null;
  acceptDiff: boolean;
  /** --stamp-ids: the lesson's slide and answer IDs as named ranges (default: none; slides get slugs) */
  stampIds?: boolean;
  /** --save-images: the folder the document's pictures are written to as Google serves them (null: not saved) */
  saveImages?: string | null;
  /** --commit: the folder (outside the source) the Markdown file moves to */
  archive: string | null;
  log: (line: string) => void;
  /** test seams */
  fetchImpl?: FetchLike;
  authorizeImpl?: typeof authorize;
}

export interface ToDocsReport {
  problems: string[];
  local: Difference[];
  remote: Difference[] | null;
  /** pictures the document carries with other bytes but the same pixels (not differences) */
  pictures: { local: PictureNote[]; remote: PictureNote[] };
  /** accepted differences (a generated heading ID, a line break in a paragraph) */
  notes: { local: PageNote[]; remote: PageNote[] };
  documentId: string | null;
  /** the revision of the document read (--doc, --upload); null: none read */
  revisionId: string | null;
  /** --replace-content: what was checked and written; null: not asked */
  inPlace: InPlaceReport | null;
  docx: string | null;
  archived: string | null;
  /** how many IDs were stamped on the uploaded document (named ranges); null: not uploaded */
  stamped: number | null;
}

interface Lesson {
  text: string;
  siteUrl: string | null;
  compilation: Compilation;
  markdownPage: Awaited<ReturnType<typeof compilePage>>;
  images: Map<string, { url: string; bytes: Uint8Array }>;
  /** the slide and answer IDs, in document order */
  ids: WantedId[];
}

/** Runs the steps; never throws for a lesson problem (the report has them). */
export async function toDocs(options: ToDocsOptions): Promise<ToDocsReport> {
  const report: ToDocsReport = {
    problems: [],
    local: [],
    remote: null,
    pictures: { local: [], remote: [] },
    notes: { local: [], remote: [] },
    documentId: null,
    revisionId: null,
    inPlace: null,
    docx: null,
    archived: null,
    stamped: null,
  };
  const { pack, compilation } = await siteOf(options.codeRoot, options.mapping ?? null);
  const text = await readFile(options.file, 'utf8');
  // The document is named like the file (`ru`, `questions`): the Drive reader reads it as that `.md` file.
  const name = path.basename(options.file, '.md');
  const siteUrl = options.siteUrl ?? null;
  const model = lessonDocument(text, pack, options.lang ?? name, siteUrl);
  report.problems.push(...model.problems);
  const images = await lessonImageFiles(options.file, model.images, report.problems);
  if (report.problems.length > 0) return report;
  const markdownPage = await compilePage(markdownVersion(text, images), compilation);
  const lesson: Lesson = { text, compilation, images, siteUrl, markdownPage, ids: model.ids };
  report.problems.push(...lesson.markdownPage.errors.map((e) => `the Markdown lesson itself: ${e}`));
  const bytes = new Map([...images].map(([id, i]) => [id, i.bytes]));
  const written = options.stampIds
    ? await stampedLocally(lesson, model.document, bytes, name, report.problems)
    : await typedLocally(lesson, model.document, bytes, name, report.problems);
  const local = await check(lesson, written, bytes, name, report.problems);
  [report.local, report.pictures.local, report.notes.local] = [local.differences, local.pictures, local.notes];
  report.docx = await writeDocx(options.out, options.stampIds ? model.document : written, images, report.problems);
  if (!passed(report, report.local, options.acceptDiff)) return report;
  const remote = options.replaceContent
    ? await replaceAndCheck(options, lesson, report, name)
    : await uploadAndCheck(options, lesson, report, name);
  if (remote === null) return report;
  [report.remote, report.pictures.remote, report.notes.remote] = [remote.differences, remote.pictures, remote.notes];
  if (options.archive !== null && passed(report, remote.differences, options.acceptDiff)) report.archived = await archive(options.file, options.archive);
  return report;
}

async function siteOf(codeRoot: string, mapping: PageMapping | null): Promise<{ pack: BlockPack; compilation: Compilation }> {
  const site = await readSiteCode(codeRoot);
  if (!site.pack) throw new Error(`${codeRoot} defines no valid site blocks (components/<name>/<name>.json)`);
  const references = localReferences(site.references);
  const compilation = { pack: site.pack, authoringDefault: site.authoringDefault, references, mapping };
  return { pack: site.pack, compilation };
}

/** The differences between the lesson and a Docs form of it. */
async function check(lesson: Lesson, document: Record<string, any>, images: Map<string, Uint8Array>, title: string, problems: string[]): Promise<Comparison> {
  const version = await documentVersion(document, images, siteFor(lesson, title));
  problems.push(...version.problems.map((p) => `the document: ${p}`));
  if (version.problems.length > 0) return { differences: [], pictures: [], notes: [] };
  const compiled = await compilePage(version, lesson.compilation);
  problems.push(...compiled.errors.map((e) => `the document's page: ${e}`));
  return differences(lesson.markdownPage, compiled);
}

/** The document as this tool writes it, with the lesson's IDs as named ranges (versions.ts). */
async function stampedLocally(lesson: Lesson, document: DocsDocument, images: Map<string, Uint8Array>, title: string, problems: string[]): Promise<DocsDocument> {
  const stamped = await stampedDocument(document, lesson.ids, images, siteFor(lesson, title));
  if (stamped.problem !== null) problems.push(`the document as written: ${stamped.problem}`);
  return stamped.document;
}

/** The document as this tool writes it, with the answer IDs its text would not give typed (versions.ts). */
async function typedLocally(lesson: Lesson, document: DocsDocument, images: Map<string, Uint8Array>, title: string, problems: string[]): Promise<DocsDocument> {
  const typed = await typedDocument(document, lesson.ids, images, siteFor(lesson, title));
  if (typed.problem !== null) problems.push(`the document as written: ${typed.problem}`);
  return typed.document;
}

/** What the converter needs of the site. */
const siteFor = (lesson: Lesson, title: string) => ({ pack: lesson.compilation.pack, authoringDefault: lesson.compilation.authoringDefault, title, siteUrl: lesson.siteUrl });

/** Whether the run may go on: no problems, and no difference unless accepted. */
function passed(report: ToDocsReport, found: Difference[], acceptDiff: boolean): boolean {
  return report.problems.length === 0 && (found.length === 0 || acceptDiff);
}

async function writeDocx(out: string, document: Parameters<typeof docxOf>[0], images: Lesson['images'], problems: string[]): Promise<string | null> {
  const docx = new Map<string, DocxImage>();
  for (const [id, image] of images) {
    const prepared = await docxImage(image.bytes);
    if (prepared === null) problems.push(`image ${image.url}: a Word file carries only PNG, JPEG and GIF images`);
    else docx.set(id, prepared);
  }
  if (docx.size !== images.size) return null;
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, await docxOf(document, docx));
  return out;
}

/** Uploads (or takes --doc), reads the real document back and compares; null when not asked to. */
async function uploadAndCheck(options: ToDocsOptions, lesson: Lesson, report: ToDocsReport, name: string): Promise<Comparison | null> {
  if (options.upload === null && options.documentId === null) return null;
  if (options.upload === null) throw new Error('--doc needs the OAuth client (FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID) to read the document');
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = await tokenFor(options, options.upload.client, fetchImpl);
  let id = options.documentId;
  if (id === null) {
    const bytes = new Uint8Array(await readFile(report.docx ?? ''));
    id = await uploadAsDoc(token, { name, folderId: options.upload.folderId, bytes }, fetchImpl);
    options.log(`Uploaded as Google Docs document ${id} ("${name}") in folder ${options.upload.folderId}.`);
  }
  report.documentId = id;
  const read = await readDocument(token, id, fetchImpl);
  const images = await readImages(read, fetchImpl);
  if (options.saveImages) await saveImages(options.saveImages, images, options.log);
  const remote = { token, id, fetchImpl, lesson, report, name };
  const document = options.stampIds ? await stampRemote(remote, read, images) : read;
  // The document as last read: after stamping, its new revision.
  const last = document ?? read;
  report.revisionId = typeof last.revisionId === 'string' ? last.revisionId : null;
  if (document === null) return { differences: [], pictures: [], notes: [] };
  return check(lesson, document, images, name, report.problems);
}

/** The owner's access token (drive.file) after a consent in the browser. */
function tokenFor(options: ToDocsOptions, client: OAuthClient, fetchImpl: FetchLike): Promise<string> {
  const ask = 'Open this address, sign in as the owner of the lesson folder and allow access:';
  const show = (url: string) => options.log(`${ask}\n${url}`);
  return (options.authorizeImpl ?? authorize)(client, SCOPE_DRIVE_FILE, show, fetchImpl);
}

/**
 * --replace-content: writes the Word file just checked into document --doc in place, then compares it again
 * (replace-content.ts); null when refused (a problem of the report).
 */
async function replaceAndCheck(options: ToDocsOptions, lesson: Lesson, report: ToDocsReport, name: string) {
  const id = options.documentId;
  if (id === null || options.upload === null || report.docx === null) {
    throw new Error('--replace-content needs --doc <document ID>, the OAuth client and the Word file');
  }
  if (options.acceptDiff || options.stampIds) {
    throw new Error('--replace-content takes no --accept-diff or --stamp-ids');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = await tokenFor(options, options.upload.client, fetchImpl);
  report.documentId = id;
  const compare = (document: Record<string, any>, images: Map<string, Uint8Array>, problems: string[]) =>
    check(lesson, document, images, name, problems);
  const docx = new Uint8Array(await readFile(report.docx));
  const ifRevision = options.ifRevision ?? null;
  const saved = options.saveImages ?? null;
  const keep = (dir: string) => (images: Map<string, Uint8Array>) => saveImages(dir, images, options.log);
  const keepImages = saved === null ? null : keep(saved);
  const run = { token, id, docx, ifRevision, compare, keepImages, fetchImpl, log: options.log };
  const { report: inPlace, after, refused } = await replaceInPlace(run);
  report.inPlace = inPlace;
  // Once a write was sent, the revision before may no longer be the document's: unknown unless read back.
  report.revisionId = inPlace.sent ? inPlace.revisionAfter : inPlace.revisionBefore;
  if (refused !== null) report.problems.push(refused);
  return after;
}

interface Remote {
  token: string;
  id: string;
  fetchImpl: FetchLike;
  lesson: Lesson;
  report: ToDocsReport;
  name: string;
}

/**
 * Stamps the IDs the uploaded document still lacks (one batchUpdate at the revision read) and reads it again;
 * null when they cannot be stamped (a problem of the report).
 */
async function stampRemote(remote: Remote, document: Record<string, any>, images: Map<string, Uint8Array>): Promise<Record<string, any> | null> {
  const { token, id, fetchImpl, lesson, report } = remote;
  const version = await documentVersion(document, images, siteFor(lesson, remote.name));
  const { requests, problem } = stampRequests(version.ids, lesson.ids, firstTabId(document));
  if (problem !== null) {
    report.problems.push(`the uploaded document ${id}: ${problem}`);
    return null;
  }
  report.stamped = requests.length;
  if (requests.length === 0) return document;
  if (typeof document.revisionId !== 'string') throw new Error(`Google Docs gave no revision of document ${id}; its IDs were not stamped`);
  await batchUpdate(token, id, requests, document.revisionId, fetchImpl);
  return readDocument(token, id, fetchImpl);
}

/** Writes the document's pictures as Google serves them (`<inline object ID>.<format>`), to see what it did. */
async function saveImages(dir: string, images: ReadonlyMap<string, Uint8Array>, log: (line: string) => void): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [id, bytes] of images) {
    const format = (await sharp(bytes).metadata()).format ?? 'bin';
    await writeFile(path.join(dir, `${id.replace(/[^A-Za-z0-9_.-]/g, '_')}.${format}`), bytes);
  }
  log(`The document's ${images.size} pictures, as Google serves them: ${dir}`);
}

/** Moves the Markdown file into `dir` (never over an existing file); returns its new path. */
async function archive(file: string, dir: string): Promise<string> {
  const lessonFolder = path.resolve(path.dirname(file), '..', '..');
  const relative = path.relative(lessonFolder, path.resolve(dir));
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error(`--archive ${dir} is inside the lesson's folder; archive outside the source's folder (e.g. Lessons/archive/…)`);
  }
  const target = path.join(dir, path.basename(file));
  const exists = await access(target).then(() => true, () => false);
  if (exists) throw new Error(`${target} exists; the Markdown file was not moved`);
  await mkdir(dir, { recursive: true });
  await rename(file, target);
  return target;
}
