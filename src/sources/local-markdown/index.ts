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
  ScanHandle,
  ScanScope,
  SessionContext,
  SourceDiagnostic,
  SourcePlugin,
  SourceSession,
} from '../plugin-api.js';
import { frontMatterId, imageReferences, isValidPageId, substituteFrontMatterId } from '../plugin-helpers.js';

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

interface Scan {
  root: string;
  items: ScanEntry[];
  byNativeId: Map<string, ScanEntry[]>;
  /** Media handles this scan issued (folder-relative paths). */
  handles: Set<string>;
}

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

// A regular, non-link file whose on-disk name matches every path segment's case exactly.
async function exactFile(root: string, relative: string): Promise<boolean> {
  let dir = root;
  const segments = relative.split('/');
  for (const [i, segment] of segments.entries()) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return false;
    }
    if (!names.includes(segment)) return false;
    const next = path.join(dir, segment);
    const info = await lstat(next).catch(() => null);
    if (!info || info.isSymbolicLink()) return false;
    if (i === segments.length - 1) return info.isFile();
    if (!info.isDirectory()) return false;
    dir = next;
  }
  return false;
}

/** A session over one folder; also the reader of `cli-push` (src/sources/cli-push/), whose folder the CLI fills. */
export function createSession(settings: Readonly<Record<string, unknown>>, ctx: SessionContext): SourceSession {
  const configured = settings.root;
  const sourceId = ctx.sourceId;
  const scans = new Map<string, Scan>();
  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error('local-markdown: the session is closed');
  };

  async function openRoot(): Promise<{ ok: true; root: string } | { ok: false; diagnostic: SourceDiagnostic }> {
    if (typeof configured !== 'string' || !path.isAbsolute(configured)) {
      return { ok: false, diagnostic: diagnostic(sourceId, { code: 'SOURCE_CONFIG_INVALID', operation: 'scan', message: 'settings.root must be an absolute folder path' }) };
    }
    try {
      const root = await realpath(configured);
      // A content folder that is a link out of where it must stay (another site's files) is refused.
      if (typeof settings.within === 'string') {
        const within = await realpath(settings.within);
        if (root !== within && !root.startsWith(`${within}${path.sep}`)) return { ok: false, diagnostic: diagnostic(sourceId, { code: 'SOURCE_FORBIDDEN', operation: 'scan', message: `${configured} leads outside ${settings.within}`, fix: 'Remove the symbolic link; the content folder must be a real folder of the project.' }) };
      }
      if (!(await stat(root)).isDirectory()) return { ok: false, diagnostic: diagnostic(sourceId, { code: 'SOURCE_UNAVAILABLE', operation: 'scan', message: `${configured} is not a folder`, fix: 'Point settings.root at the content folder.' }) };
      return { ok: true, root };
    } catch (error) {
      const code = errorCode(error);
      return {
        ok: false,
        diagnostic: diagnostic(sourceId, {
          code: code === 'ENOENT' ? 'SOURCE_UNAVAILABLE' : code === 'EACCES' ? 'SOURCE_FORBIDDEN' : 'SOURCE_UNAVAILABLE',
          operation: 'scan',
          message: code === 'ENOENT' ? `content folder ${configured} does not exist` : `content folder ${configured} cannot be read (${code})`,
          fix: 'Create the folder or correct settings.root.',
          retryable: code !== 'ENOENT',
        }),
      };
    }
  }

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
      const files = await listMarkdown(opened.root, op);
      const items: ScanEntry[] = [];
      for (const file of files) {
        const bytes = await readFile(path.join(opened.root, ...file.split('/')));
        const id = frontMatterId(bytes);
        const validId = isValidPageId(id);
        // A file without a valid id still appears, so it is reported, never dropped.
        items.push({ nativeId: validId ? id : `file:${file}`, file, validId });
      }
      const wanted = scope.kind === 'items' ? new Set(scope.nativeIds) : null;
      const byNativeId = new Map<string, ScanEntry[]>();
      for (const item of items) if (!wanted || wanted.has(item.nativeId)) byNativeId.set(item.nativeId, [...(byNativeId.get(item.nativeId) ?? []), item]);
      // Each native ID is listed once; two files with one id are a readPage error (CONTENT_ID_DUPLICATE).
      const selected = [...byNativeId.values()].map((entries) => entries[0]);
      const scanId = `lm_${randomBytes(8).toString('hex')}`;
      scans.set(scanId, { root: opened.root, items: selected, byNativeId, handles: new Set() });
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
      const fail = (code: string, message: string, retryable = false): MediaResult => ({
        kind: 'error',
        diagnostic: diagnostic(sourceId, { code, operation: 'readMedia', nativeId: request.nativeId, message, retryable, origin: { kind: 'file', file: request.handle, line: 1, column: 1 } }),
        retryable,
        retryAfterMs: null,
      });
      // Handles are opaque to the engine; only ones this scan issued are read.
      if (!scan.handles.has(request.handle)) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
      const mediaType = MEDIA_TYPES[path.extname(request.handle).toLowerCase()];
      if (!mediaType) return fail('CONTENT_IMAGE_TYPE', `${request.handle} is not a supported image type`);
      const absolute = path.join(scan.root, ...request.handle.split('/'));
      // Same rule as the content contract: a regular file, no link, exact case of every segment.
      if (!(await exactFile(scan.root, request.handle))) return fail('CONTENT_IMAGE_NOT_FOUND', `${request.handle} does not exist (names are case-sensitive; links are not followed)`);
      try {
        const info = await lstat(absolute);
        if (!info.isFile()) return fail('SOURCE_ITEM_MISSING', `${request.handle} is no longer a regular file`);
        if (info.size > op.limits.maxMediaBytes) return fail('SOURCE_LIMIT_EXCEEDED', `${request.handle} has ${info.size} bytes (limit ${op.limits.maxMediaBytes})`);
        return { kind: 'ready', bytes: await readFile(absolute), mediaType, revision: null };
      } catch (error) {
        return errorCode(error) === 'ENOENT' ? fail('SOURCE_ITEM_MISSING', `${request.handle} was removed during the sync`) : fail('SOURCE_UNAVAILABLE', `${request.handle} cannot be read (${errorCode(error)})`, true);
      }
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
