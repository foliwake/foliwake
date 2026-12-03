// `foliwake drive to-docs --tree <dir>`: every page of a local Drive folder in one language moved to Google Docs
// in a NEW folder tree, lesson by lesson, with the one-lesson tool (to-docs.ts) and its "same page" check.
//   1. bulk-select.ts picks the files the source's rules publish in that language.
//   2. Dry run (default): each lesson is written as a Word file under --out, mirroring the folders, and checked;
//      its full report is written beside it (`<name>.report.txt`). Nothing leaves the computer.
//   3. --upload --to <ID>: the folders are mirrored under the new root (same names, so the source's rules match
//      unchanged), each lesson is uploaded as a document named like the file (`ru`), read back and checked
//      again. The manifest (bulk-manifest.ts) records each step, so a rerun skips what is done.
// The source tree is only read: nothing is moved, archived or changed there.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type BulkItem, type LeftFile, markdownFiles, rulesOf, selectFiles } from './bulk-select.js';
import { type DocsSourceFiles, type DocsSourcePlan, prefixedRules, ruleListOf, writeDocsSource } from './bulk-source.js';
import { type Backoff, DEFAULT_BACKOFF, documentNamed, ensureFolder, retryingFetch } from './bulk-drive.js';
import { type ItemStatus, type Manifest, loadManifest, saveManifest } from './bulk-manifest.js';
import { type FetchLike, type OAuthClient, SCOPE_DRIVE_FILE, authorize } from './google.js';
import { noteCounts, reasonsOf } from './bulk-reasons.js';
import { reportLines } from './report.js';
import { type ToDocsReport, toDocs } from './to-docs.js';

/** An access token lives one hour; a longer run asks for consent again before it runs out. */
const TOKEN_MAX_AGE_MS = 50 * 60_000;

export interface BulkUpload {
  /** the Drive folder ID of the new root */
  to: string;
  /** the folder created under it that mirrors the tree ('' : the root itself) */
  subfolder: string;
  client: OAuthClient;
  /** the manifest file */
  manifest: string;
}

export interface BulkOptions {
  /** the local Drive folder the source reads (its folder plus `subfolder`) */
  tree: string;
  codeRoot: string;
  lang: string;
  /** the kinds to move (null: every kind) */
  kinds: string[] | null;
  /** the source's `mappings` (a list of rules, or a source object with them) */
  rules: unknown;
  /** where the Word files and reports go */
  out: string;
  /** --site-url: the site's address root links are written under (null: a root link is a problem) */
  siteUrl?: string | null;
  /** --path-prefix: the pages go to a second source under this path, which is written for the owner to add */
  docsSource?: DocsSourcePlan | null;
  upload: BulkUpload | null;
  /** --stamp-ids: each lesson's IDs as named ranges (to-docs.ts) */
  stampIds?: boolean;
  log: (line: string) => void;
  /** test seams */
  fetchImpl?: FetchLike;
  authorizeImpl?: typeof authorize;
  backoff?: Backoff;
  now?: () => number;
}

export interface BulkResult {
  document: string;
  page: string;
  kind: string;
  /** `skipped`: done by an earlier run (the manifest says so) */
  status: ItemStatus | 'skipped';
  detail: string | null;
  documentId: string | null;
  /** every reason it is not done, line numbers left out (the summary counts them) */
  reasons: string[];
  /** the accepted differences by kind (generated heading IDs, line breaks), as counts */
  notes: Record<string, number>;
}

export interface BulkReport {
  results: BulkResult[];
  left: LeftFile[];
  ignored: number;
  manifest: string | null;
  /** the second source written for the owner (--path-prefix); null: none */
  source: DocsSourceFiles | null;
}

/** Runs the whole tree; one lesson's failure is recorded and the run goes on. */
export async function bulkToDocs(options: BulkOptions): Promise<BulkReport> {
  const files = await markdownFiles(options.tree);
  const plan = options.docsSource ?? null;
  const rules = plan ? prefixedRules(ruleListOf(options.rules), plan.prefix) : options.rules;
  const selection = selectFiles(files, rulesOf(rules), { lang: options.lang, kinds: options.kinds });
  const source = plan ? await writeDocsSource(options.out, options.rules, plan) : null;
  const manifest = options.upload?.manifest ?? null;
  const report: BulkReport = { results: [], left: selection.left, ignored: selection.ignored, manifest, source };
  const what = options.upload ? `upload into Drive folder ${options.upload.to}` : 'dry run, nothing leaves this computer';
  options.log(`${selection.items.length} files to move (${options.lang}); ${selection.left.length} stay; ${what}.`);
  const drive = options.upload ? await driveOf(options, options.upload) : null;
  for (const [i, item] of selection.items.entries()) {
    const result = await moveOne(options, item, drive);
    report.results.push(result);
    options.log(`[${i + 1}/${selection.items.length}] ${result.status.padEnd(12)} ${item.document}`);
    if (result.detail && result.status !== 'done' && result.status !== 'skipped') options.log(`    ${result.detail}`);
  }
  return report;
}

/** What an upload run carries from lesson to lesson: the manifest, the token and the retrying fetch. */
interface Drive {
  upload: BulkUpload;
  manifest: Manifest;
  fetch: FetchLike;
  token: () => Promise<string>;
}

async function driveOf(options: BulkOptions, upload: BulkUpload): Promise<Drive> {
  const manifest = await loadManifest(upload.manifest, upload.to, upload.subfolder);
  const fetch = retryingFetch(options.fetchImpl ?? globalThis.fetch, options.backoff ?? DEFAULT_BACKOFF, options.log);
  const now = options.now ?? Date.now;
  let token: string | null = null;
  let since = 0;
  const show = (url: string) => options.log(`Open this address, sign in as the owner of the new folder and allow access:\n${url}`);
  const tokenOf = async () => {
    if (token === null || now() - since > TOKEN_MAX_AGE_MS) {
      token = await (options.authorizeImpl ?? authorize)(upload.client, SCOPE_DRIVE_FILE, show, fetch);
      since = now();
    }
    return token;
  };
  return { upload, manifest, fetch, token: tokenOf };
}

/** One lesson: written and checked (dry run), or also uploaded and checked again; never throws. */
async function moveOne(options: BulkOptions, item: BulkItem, drive: Drive | null): Promise<BulkResult> {
  const { document, page, kind } = item;
  const result: BulkResult = { document, page, kind, status: 'failed', detail: null, documentId: null, reasons: [], notes: {} };
  const before = drive?.manifest.items[item.document];
  if (before?.status === 'done') return { ...result, status: 'skipped', documentId: before.documentId };
  let folderId: string | null = null;
  try {
    const target = drive ? await targetOf(drive, item) : null;
    folderId = target?.folderId ?? null;
    const lesson = await toDocs(lessonOptions(options, item, drive, target));
    Object.assign(result, outcomeOf(lesson), { reasons: reasonsOf(lesson), notes: noteCounts(lesson) });
    await writeReport(options.out, item, lesson);
  } catch (error) {
    result.detail = error instanceof Error ? error.message : String(error);
    result.reasons = [result.detail];
  }
  if (drive) await record(drive, item, result, folderId);
  return result;
}

/** The lesson's folder in the new tree and the document an earlier run uploaded there (checked, not uploaded again). */
async function targetOf(drive: Drive, item: BulkItem): Promise<{ folderId: string; documentId: string | null }> {
  const folderId = await folderOf(drive, item.folder);
  const token = await drive.token();
  const known = drive.manifest.items[item.document]?.documentId ?? null;
  const documentId = known ?? (await documentNamed(token, folderId, item.name, drive.fetch));
  return { folderId, documentId };
}

/** The Drive folder that mirrors `folder` (a path inside the tree), created level by level when missing. */
async function folderOf(drive: Drive, folder: string): Promise<string> {
  const { manifest, upload } = drive;
  if (manifest.folders[''] === undefined) {
    const root = upload.subfolder === '' ? upload.to : await ensureFolder(await drive.token(), upload.to, upload.subfolder, drive.fetch);
    manifest.folders[''] = root;
  }
  let parent = manifest.folders[''];
  let at = '';
  for (const name of folder === '' ? [] : folder.split('/')) {
    at = at === '' ? name : `${at}/${name}`;
    manifest.folders[at] ??= await ensureFolder(await drive.token(), parent, name, drive.fetch);
    parent = manifest.folders[at];
  }
  await saveManifest(upload.manifest, manifest);
  return parent;
}

function lessonOptions(options: BulkOptions, item: BulkItem, drive: Drive | null, target: { folderId: string; documentId: string | null } | null) {
  const upload = drive && target ? { folderId: target.folderId, client: drive.upload.client } : null;
  return {
    file: path.join(options.tree, ...item.document.split('/')),
    lang: options.lang,
    mapping: item.mapping,
    siteUrl: options.siteUrl ?? null,
    codeRoot: options.codeRoot,
    out: path.join(options.out, ...item.folder.split('/').filter(Boolean), `${item.name}.docx`),
    upload,
    documentId: target?.documentId ?? null,
    acceptDiff: false,
    stampIds: options.stampIds === true,
    archive: null,
    log: options.log,
    fetchImpl: drive?.fetch,
    authorizeImpl: drive ? async () => drive.token() : undefined,
  };
}

/** The lesson's status and the first reason it is not done. */
function outcomeOf(lesson: ToDocsReport): Pick<BulkResult, 'status' | 'detail' | 'documentId'> {
  const documentId = lesson.documentId;
  if (lesson.problems.length > 0) {
    const more = lesson.problems.length > 1 ? ` (and ${lesson.problems.length - 1} more)` : '';
    return { status: 'cannot-carry', detail: `${lesson.problems[0]}${more}`, documentId };
  }
  const local = lesson.local;
  if (local.length > 0) return { status: 'differs', detail: differenceText('the local check', local), documentId };
  if (lesson.remote !== null && lesson.remote.length > 0) {
    return { status: 'differs', detail: differenceText(`the uploaded document ${documentId}`, lesson.remote), documentId };
  }
  return { status: 'done', detail: null, documentId };
}

function differenceText(where: string, found: ToDocsReport['local']): string {
  const first = found[0];
  const at = first ? `; first: ${first.field} line ${first.line}` : '';
  return `${where}: ${found.length} difference${found.length === 1 ? '' : 's'}${at}`;
}

/** The lesson's full report beside its Word file (`<name>.report.txt`). */
async function writeReport(out: string, item: BulkItem, lesson: ToDocsReport): Promise<void> {
  const dir = path.join(out, ...item.folder.split('/').filter(Boolean));
  await mkdir(dir, { recursive: true });
  const head = [`${item.document}`, `page ${item.page} (${item.kind})`, ''];
  await writeFile(path.join(dir, `${item.name}.report.txt`), `${[...head, ...reportLines(lesson)].join('\n')}\n`);
}

async function record(drive: Drive, item: BulkItem, result: BulkResult, folderId: string | null): Promise<void> {
  const status = result.status === 'skipped' ? 'done' : result.status;
  const entry = { status, page: item.page, folderId, documentId: result.documentId, detail: result.detail, at: new Date().toISOString() };
  drive.manifest.items[item.document] = entry;
  await saveManifest(drive.upload.manifest, drive.manifest);
}
