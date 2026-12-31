// `local-markdown` — the bundled reference plugin. Written only
// against the public plugin API (../plugin-api.ts) and the plugin helpers
// (../plugin-helpers.ts), exactly as a community package would be.
//
// A Markdown folder has no revision: scans are `observed-current` with
// revision null, and the engine identifies the acquired bytes by digest. The
// native ID of a page is its front-matter `id` (adopted page IDs are kept).
// The walk follows the publication pin (src/publish/snapshot.ts): names that
// start with `.` and symbolic links are skipped. The folder is never written.
import { randomBytes } from 'node:crypto';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type {
  ConnectionResult,
  ItemBatch,
  ItemDescriptor,
  MediaReference,
  MediaResult,
  OperationContext,
  PageResult,
  PluginDescriptor,
  ReadMediaRequest,
  ReadPageRequest,
  ReadTableFileRequest,
  ScanHandle,
  ScanScope,
  SessionContext,
  SourceDiagnostic,
  SourcePlugin,
  SourceSession,
  TableFileResult,
} from '../plugin-api.js';
import { readLocalTableFile } from './table-files.js';
import { frontMatterId, imageReferences, isValidPageId, substituteFrontMatterId } from '../plugin-helpers.js';
import { dataLimitOf, dataMediaTypeOf } from '../plugin-helpers.js';
import { dataMedia, readWithin } from './data-media.js';
import { type EntryPlace, exactEntry, presenceProblem } from './entries.js';
import { FolderNames } from '../../shared/folder-names.js';

export const LOCAL_MARKDOWN_ID = 'local-markdown';
export const LOCAL_MARKDOWN_NORMALIZATION = 'local-markdown/1';
const BATCH = 200;

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

export const descriptor: PluginDescriptor = {
  id: LOCAL_MARKDOWN_ID,
  displayName: 'Markdown folder',
  packageVersion: '0.0.0', // the registry records the engine's package version
  apiVersion: 1,
  normalizationVersion: LOCAL_MARKDOWN_NORMALIZATION,
  configSchema: {
    type: 'object',
    title: 'Markdown folder',
    properties: {
      root: { type: 'string', title: 'Content folder', description: 'Folder with Foliwake Markdown pages and their images, on the server.', kind: 'server-path', minLength: 1, maxLength: 4096 },
      within: { type: 'string', title: 'Must stay inside', description: 'Optional: the content folder, links resolved, must be inside this folder (a site made by sites.create: its checkout).', kind: 'server-path', minLength: 1, maxLength: 4096 },
    },
    required: ['root'],
  },
  credentialSchema: [],
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['file'], preservesLayout: true },
  help: {
    summary: 'Reads Foliwake Markdown files and their local images from a folder on the server.',
    links: [],
    supported: ['Foliwake Markdown with front matter (id, path, title) and component fences', 'Local raster images referenced relative to the page'],
    unsupported: ['Files and folders whose names start with "."', 'Symbolic links', 'Remote images'],
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// Node's `code` of a caught error (ENOENT, …), when it has one.
function errorCode(error: unknown): string {
  return isRecord(error) && typeof error.code === 'string' ? error.code : 'error';
}

interface ScanEntry {
  nativeId: string;
  /** Folder-relative posix path. */
  file: string;
  /** null when the file has no valid front-matter id. */
  validId: boolean;
}

interface Scan extends EntryPlace {
  items: ScanEntry[];
  byNativeId: Map<string, ScanEntry[]>;
  /** Media handles this scan issued (folder-relative paths). */
  handles: Set<string>;
}

const newScan = (root: string, found: Pick<Scan, 'items' | 'byNativeId'>): Scan => {
  return { ...found, root, names: new FolderNames(), handles: new Set() };
};

class FolderLimit extends Error {}

// Every `*.md` file (folder-relative posix), dotfiles and links skipped. Stops
// at one more than the item budget: enough for the engine to see it exceeded.
async function listMarkdown(root: string, op: OperationContext): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string, relative: string[]): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (op.signal.aborted) throw new FolderLimit('cancelled');
      if (found.length > op.limits.maxItems) return;
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) await visit(path.join(dir, entry.name), [...relative, entry.name]);
      else if (entry.isFile() && entry.name.endsWith('.md')) found.push([...relative, entry.name].join('/'));
    }
  };
  await visit(root, []);
  return found;
}

function diagnostic(sourceId: string, partial: Pick<SourceDiagnostic, 'code' | 'operation' | 'message'> & Partial<SourceDiagnostic>): SourceDiagnostic {
  return { severity: 'error', nativeId: null, origin: null, fix: null, retryable: false, source: sourceId, ...partial };
}

// The content folder of a session, links resolved, checked against `within`; or why it cannot be used.
type OpenedFolder = { ok: true; root: string } | { ok: false; diagnostic: SourceDiagnostic };

type FolderProblem = Pick<SourceDiagnostic, 'code' | 'message'> & Partial<SourceDiagnostic>;

// A folder the session cannot use, as a scan diagnostic.
function refused(sourceId: string, problem: FolderProblem): OpenedFolder {
  return { ok: false, diagnostic: diagnostic(sourceId, { operation: 'scan', ...problem }) };
}

async function openFolder(settings: Readonly<Record<string, unknown>>, sourceId: string): Promise<OpenedFolder> {
  const configured = settings.root;
  if (typeof configured !== 'string' || !path.isAbsolute(configured)) {
    const message = 'settings.root must be an absolute folder path';
    return refused(sourceId, { code: 'SOURCE_CONFIG_INVALID', message });
  }
  try {
    const root = await realpath(configured);
    const problem = await folderProblem(root, configured, settings.within);
    return problem === null ? { ok: true, root } : refused(sourceId, problem);
  } catch (error) {
    return refused(sourceId, unreadableFolder(configured, errorCode(error)));
  }
}

// A content folder that is a link out of where it must stay (another site's files), or not a folder at all.
async function folderProblem(root: string, configured: string, within: unknown): Promise<FolderProblem | null> {
  if (typeof within === 'string') {
    const realWithin = await realpath(within);
    if (root !== realWithin && !root.startsWith(`${realWithin}${path.sep}`)) {
      const fix = 'Remove the symbolic link; the content folder must be a real folder of the project.';
      return { code: 'SOURCE_FORBIDDEN', message: `${configured} leads outside ${within}`, fix };
    }
  }
  if ((await stat(root)).isDirectory()) return null;
  const fix = 'Point settings.root at the content folder.';
  return { code: 'SOURCE_UNAVAILABLE', message: `${configured} is not a folder`, fix };
}

function unreadableFolder(configured: string, code: string): FolderProblem {
  const missing = code === 'ENOENT';
  return {
    code: code === 'EACCES' ? 'SOURCE_FORBIDDEN' : 'SOURCE_UNAVAILABLE',
    message: `content folder ${configured} ${missing ? 'does not exist' : `cannot be read (${code})`}`,
    fix: 'Create the folder or correct settings.root.',
    retryable: !missing,
  };
}

const isImageHandle = (handle: string): boolean => MEDIA_TYPES[path.extname(handle).toLowerCase()] !== undefined;

// The size limit of a media handle: the job's media limit for an image, and also its class limit for data files,
// companion records and companion files (plugin-helpers dataLimitOf), checked before anything is read.
function mediaLimitOf(handle: string, maxMediaBytes: number): { code: string; bytes: number } {
  if (isImageHandle(handle)) return { code: 'SOURCE_LIMIT_EXCEEDED', bytes: maxMediaBytes };
  return dataLimitOf(handle, maxMediaBytes);
}


/** A session over one folder; also the reader of `cli-push` (src/sources/cli-push/), whose folder the CLI fills. */
// The entries of a scan: every Markdown file by its native ID (a file without a valid id still appears, so it is
// reported, never dropped), and each native ID listed once (two files with one id are CONTENT_ID_DUPLICATE).
async function scanEntries(root: string, files: string[], scope: ScanScope) {
  const items: ScanEntry[] = [];
  for (const file of files) {
    const id = frontMatterId(await readFile(path.join(root, ...file.split('/'))));
    const validId = isValidPageId(id);
    items.push({ nativeId: validId ? id : `file:${file}`, file, validId });
  }
  const wanted = scope.kind === 'items' ? new Set(scope.nativeIds) : null;
  const byNativeId = new Map<string, ScanEntry[]>();
  for (const item of items) {
    if (!wanted || wanted.has(item.nativeId)) byNativeId.set(item.nativeId, [...(byNativeId.get(item.nativeId) ?? []), item]);
  }
  return { selected: [...byNativeId.values()].map((entries) => entries[0]), byNativeId };
}

export function createSession(settings: Readonly<Record<string, unknown>>, ctx: SessionContext): SourceSession {
  const configured = settings.root;
  const sourceId = ctx.sourceId;
  const scans = new Map<string, Scan>();
  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error('local-markdown: the session is closed');
  };

  const openRoot = () => openFolder(settings, sourceId);

  return {
    async checkConnection(op: OperationContext): Promise<ConnectionResult> {
      assertOpen();
      const opened = await openRoot();
      if (!opened.ok) return { ok: false, target: String(configured), revision: null, binding: null, diagnostics: [{ ...opened.diagnostic, operation: 'checkConnection' }] };
      try {
        const files = await listMarkdown(opened.root, op);
        const diagnostics: SourceDiagnostic[] = files.length === 0
          ? [diagnostic(sourceId, { code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'checkConnection', message: `${configured} contains no Markdown files` })]
          : [];
        return { ok: true, target: opened.root, revision: null, binding: null, diagnostics };
      } catch (error) {
        const message = error instanceof FolderLimit ? error.message : `content folder cannot be read (${errorCode(error)})`;
        return { ok: false, target: opened.root, revision: null, binding: null, diagnostics: [diagnostic(sourceId, { code: error instanceof FolderLimit ? 'SOURCE_LIMIT_EXCEEDED' : 'SOURCE_UNAVAILABLE', operation: 'checkConnection', message })] };
      }
    },

    async beginScan(scope: ScanScope, op: OperationContext): Promise<ScanHandle> {
      assertOpen();
      const opened = await openRoot();
      if (!opened.ok) throw new Error(opened.diagnostic.message);
      const { selected, byNativeId } = await scanEntries(opened.root, await listMarkdown(opened.root, op), scope);
      const scanId = `lm_${randomBytes(8).toString('hex')}`;
      scans.set(scanId, newScan(opened.root, { items: selected, byNativeId }));
      // A folder has no upstream identity beyond its pages' ids: binding null.
      return { scanId, consistency: 'observed-current', revision: null, binding: null };
    },

    async listItems(scanId: string, cursor: string | null): Promise<ItemBatch> {
      assertOpen();
      const scan = scans.get(scanId);
      if (!scan) throw new Error('local-markdown: unknown scan');
      const start = cursor === null ? 0 : Number.parseInt(cursor, 10);
      if (!Number.isSafeInteger(start) || start < 0 || start > scan.items.length) throw new Error('local-markdown: invalid cursor');
      const slice = scan.items.slice(start, start + BATCH);
      const end = start + slice.length;
      const complete = end >= scan.items.length;
      // The document path (ItemDescriptor.path) only for a native ID that names one file (two stay CONTENT_ID_DUPLICATE).
      const one = (item: ScanEntry): boolean => scan.byNativeId.get(item.nativeId)?.length === 1;
      const listed = (item: ScanEntry): ItemDescriptor => ({
        nativeId: item.nativeId,
        revision: null,
        title: item.file,
        ...(one(item) ? { path: item.file } : {}),
      });
      return { items: slice.map(listed), next: complete ? null : String(end), complete };
    },

    async readPage(request: ReadPageRequest, op: OperationContext): Promise<PageResult> {
      assertOpen();
      const scan = scans.get(request.scanId);
      if (!scan) throw new Error('local-markdown: unknown scan');
      const entries = scan.byNativeId.get(request.nativeId) ?? [];
      const fail = (code: string, message: string, file: string | null, fix: string | null = null, retryable = false): PageResult => ({
        kind: 'error',
        nativeId: request.nativeId,
        diagnostic: diagnostic(sourceId, { code, operation: 'readPage', nativeId: request.nativeId, message, fix, retryable, origin: file ? { kind: 'file', file, line: 1, column: 1 } : null }),
        retryable,
        retryAfterMs: null,
      });
      if (entries.length !== 1) {
        return entries.length === 0
          ? { kind: 'missing', nativeId: request.nativeId, diagnostic: diagnostic(sourceId, { code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'readPage', nativeId: request.nativeId, message: 'no file in this scan has that id' }) }
          : fail('CONTENT_ID_DUPLICATE', `page id ${JSON.stringify(request.nativeId)} is used by ${entries.map((e) => e.file).join(', ')}`, entries[0].file, 'Give each page a unique `id`.');
      }
      const [entry] = entries;
      if (!entry.validId) return fail('CONTENT_ID_INVALID', `${entry.file} has no valid front-matter \`id\`; the id is the page's stable identity`, entry.file, 'Add an `id:` line with lowercase letters, digits and hyphens.');
      const absolute = path.join(scan.root, ...entry.file.split('/'));
      let bytes: Uint8Array;
      try {
        const info = await lstat(absolute);
        if (!info.isFile()) return { kind: 'missing', nativeId: request.nativeId, diagnostic: diagnostic(sourceId, { code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'readPage', nativeId: request.nativeId, message: `${entry.file} is no longer a regular file` }) };
        if (info.size > op.limits.maxPageBytes) return fail('SOURCE_LIMIT_EXCEEDED', `${entry.file} has ${info.size} bytes (limit ${op.limits.maxPageBytes})`, entry.file);
        bytes = await readFile(absolute);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return { kind: 'missing', nativeId: request.nativeId, diagnostic: diagnostic(sourceId, { code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'readPage', nativeId: request.nativeId, message: `${entry.file} was removed during the sync` }) };
        return fail('SOURCE_UNAVAILABLE', `${entry.file} cannot be read (${errorCode(error)})`, entry.file, null, true);
      }
      // Observed-current: the file must still carry the identity it was listed with.
      if (frontMatterId(bytes) !== request.nativeId) return fail('SOURCE_CHANGED', `${entry.file} changed its front-matter id during the sync`, entry.file, 'Sync again.', true);
      const markdown = request.pageId === request.nativeId ? bytes : substituteFrontMatterId(bytes, request.pageId);
      const media: MediaReference[] = [];
      for (const ref of imageReferences(bytes, entry.file, { authoringDefault: request.authoringDefault ?? null })) {
        // Every local image reference is offered; readMedia reports one that does not exist.
        scan.handles.add(ref.path);
        media.push({ name: ref.reference, handle: ref.path, origin: { kind: 'file', file: entry.file, line: 1, column: 1 } });
      }
      const page = { bytes, file: entry.file };
      if (request.dataExtensions) media.push(...(await dataMedia(scan, request, page, exactEntry, ctx.tableFiles)));
      return {
        kind: 'ready',
        nativeId: request.nativeId,
        pageId: request.pageId,
        revision: null,
        normalizationVersion: LOCAL_MARKDOWN_NORMALIZATION,
        fetchedAt: new Date().toISOString(),
        document: entry.file,
        markdown,
        locations: { kind: 'identity', file: entry.file },
        media,
        diagnostics: [],
      };
    },

    async readMedia(request: ReadMediaRequest, op: OperationContext): Promise<MediaResult> {
      assertOpen();
      const scan = scans.get(request.scanId);
      if (!scan) throw new Error('local-markdown: unknown scan');
      const origin = { kind: 'file' as const, file: request.handle, line: 1, column: 1 };
      const fail = (code: string, message: string, retryable = false, fix: string | null = null): MediaResult => {
        const { nativeId } = request;
        const parts = { code, operation: 'readMedia' as const, nativeId, message, retryable, fix, origin };
        return { kind: 'error', diagnostic: diagnostic(sourceId, parts), retryable, retryAfterMs: null };
      };
      // Handles are opaque to the engine; only ones this scan issued are read.
      if (!scan.handles.has(request.handle)) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
      const mediaType = MEDIA_TYPES[path.extname(request.handle).toLowerCase()] ?? dataMediaTypeOf(request.handle);
      if (!mediaType) return fail('CONTENT_IMAGE_TYPE', `${request.handle} is not a supported image type`);
      const absolute = path.join(scan.root, ...request.handle.split('/'));
      // Same rule as the content contract: a regular file, no link, exact case of every segment (entries.ts).
      const absent = await presenceProblem(scan, request.handle, isImageHandle(request.handle));
      if (absent) return fail(absent.code, absent.message, false, absent.fix);
      try {
        const info = await lstat(absolute);
        if (!info.isFile()) return fail('SOURCE_ITEM_MISSING', `${request.handle} is no longer a regular file`);
        const read = await readWithin({ file: absolute, handle: request.handle, size: info.size }, mediaLimitOf, op);
        if ('message' in read) return fail(read.code, read.message);
        return { kind: 'ready', bytes: read.bytes, mediaType, revision: null };
      } catch (error) {
        return errorCode(error) === 'ENOENT' ? fail('SOURCE_ITEM_MISSING', `${request.handle} was removed during the sync`) : fail('SOURCE_UNAVAILABLE', `${request.handle} cannot be read (${errorCode(error)})`, true);
      }
    },

    async readTableFile(request: ReadTableFileRequest): Promise<TableFileResult> {
      assertOpen();
      const scan = scans.get(request.scanId);
      if (!scan) throw new Error('local-markdown: unknown scan');
      return readLocalTableFile(sourceId, scan.root, request, ctx.tableFiles ?? [], scan.names);
    },

    async close(): Promise<void> {
      closed = true;
      scans.clear();
    },
  };
}

export function createPlugin(): SourcePlugin {
  return {
    descriptor,
    validateConfig(settings) {
      const root = settings.root;
      if (typeof root !== 'string' || !path.isAbsolute(root)) return { ok: false, diagnostics: [{ field: 'root', code: 'SOURCE_CONFIG_INVALID', message: '"root" must name the content folder' }] };
      return { ok: true };
    },
    async create(settings, ctx) {
      return createSession(settings, ctx);
    },
  };
}
