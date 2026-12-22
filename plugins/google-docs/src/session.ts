// One Google Docs source session (plugin API v1), observed-current: Google offers no API to read a document's
// structured content at a historical revision, so each page is read as it is now and checked against the Drive
// `version` it was listed with (session-read-page.ts). Acquired image bytes are served unchanged by readMedia.
import { randomBytes } from 'node:crypto';

import type {
  MediaResult,
  OperationContext,
  ReadMediaRequest,
  ScanHandle,
  ScanScope,
  SessionContext,
  SourceSession,
} from 'foliwake/plugin-api';

import { checkConnection } from './session-check.js';
import { listItems } from './session-list.js';
import { readPage } from './session-read-page.js';
import { createSessionState } from './session-state.js';
import { readTable } from './session-tables.js';
import type { SessionState } from './session-state.js';
import type { Settings } from './settings.js';

export { DOC_MIME, DRIVE_FILES, FOLDER_MIME } from './drive.js';
export { DOCS_DOCUMENTS, NORMALIZATION_VERSION } from './session-read-page.js';

/** Starts a scan; fails early (and visibly) on credentials, quota or a missing folder, never an empty scan. */
async function beginScan(state: SessionState, scope: ScanScope, op: OperationContext): Promise<ScanHandle> {
  const { settings, binding } = state;
  const folder = settings.folderId !== null ? await state.openFolder(op, settings.folderId) : null;
  if (!folder) await state.tokens.get(op);
  const id = `gd_${randomBytes(8).toString('hex')}`;
  state.scans.set(id, {
    id,
    folder,
    scope: scope.kind === 'items' ? new Set(scope.nativeIds) : null,
    listed: new Map(),
    seenDocs: new Map(),
    steps: new Map(),
    results: new Map(),
    media: new Map(),
    seq: 0,
  });
  state.ctx.logger.info(`google-docs ${state.sourceId}: scan started (${folder ? 'folder' : 'document list'})`);
  return { scanId: id, consistency: 'observed-current', revision: null, binding };
}

/** The bytes of an image this scan acquired for this page; handles are opaque, never fetched again. */
function readMedia(state: SessionState, request: ReadMediaRequest, op: OperationContext): MediaResult {
  const scan = state.scans.get(request.scanId);
  if (!scan) throw new Error('google-docs: unknown scan');
  const fail = (code: string, message: string): MediaResult => ({
    kind: 'error',
    diagnostic: state.diagnostic({ code, operation: 'readMedia', nativeId: request.nativeId, message }),
    retryable: false,
    retryAfterMs: null,
  });
  const entry = scan.media.get(request.handle);
  // Handles are opaque; only ones this scan issued for this page are served.
  if (!entry || entry.nativeId !== request.nativeId) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
  if (op.signal.aborted) {
    const diagnostic = state.diagnostic({
      code: 'SOURCE_CANCELLED',
      operation: 'readMedia',
      nativeId: request.nativeId,
      message: 'the operation was cancelled',
      retryable: true,
    });
    return { kind: 'error', diagnostic, retryable: true, retryAfterMs: null };
  }
  if (entry.bytes.byteLength > op.limits.maxMediaBytes) {
    const message = `the image has ${entry.bytes.byteLength} bytes (limit ${op.limits.maxMediaBytes})`;
    return fail('SOURCE_LIMIT_EXCEEDED', message);
  }
  return { kind: 'ready', bytes: new Uint8Array(entry.bytes), mediaType: entry.mediaType, revision: entry.revision };
}

/** A session over the normalized `settings`. */
export function createSession(settings: Settings, ctx: SessionContext): SourceSession {
  const state = createSessionState(settings, ctx);
  let closed = false;
  const assertOpen = () => {
    if (closed) throw new Error('google-docs: the session is closed');
  };
  return {
    async checkConnection(op) {
      assertOpen();
      return checkConnection(state, op);
    },
    async beginScan(scope, op) {
      assertOpen();
      return beginScan(state, scope, op);
    },
    async listItems(scanId, cursor, op) {
      assertOpen();
      return listItems(state, scanId, cursor, op);
    },
    async readPage(request, op) {
      assertOpen();
      return readPage(state, request, op);
    },
    async readMedia(request, op) {
      assertOpen();
      return readMedia(state, request, op);
    },
    async readTable(request, op) {
      assertOpen();
      return readTable(state, request, op);
    },
    async close() {
      closed = true;
      state.scans.clear();
      state.tokens.invalidate();
      state.sheets.tokens.invalidate();
    },
  };
}
