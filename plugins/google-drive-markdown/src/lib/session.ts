// A google-drive-markdown session: one configured source. createSession builds the Session every step
// shares (settings, Drive client, item cache, safe texts) and the SourceSession the engine calls; each
// operation is its own module (discovery.ts, read-page.ts, readers/doc-item.ts). Credential parts are
// registered as runtime secrets before any request or log line.
import { createTokenProvider } from '@foliwake/google-docs/auth';
import { FOLDER_MIME, createDriveClient } from '@foliwake/google-docs/drive';
import { SourceFailure, checkOperation } from '@foliwake/google-docs/http';
import { createSecretRegistry } from '@foliwake/google-docs/secrets';
import type {
  ConnectionResult,
  OperationContext,
  SessionContext,
  SourceDiagnostic,
  SourceSession,
} from 'foliwake/plugin-api';

import { markdownCache, type MarkdownCache } from './cache.js';
import { SCOPES } from './descriptor.js';
import { discover, listedItems, type Scan } from './discovery.js';
import { rootFolder } from './drive-api.js';
import * as errors from './errors.js';
import { constituentSecrets } from './leaks.js';
import { readMedia, readPage } from './read-page.js';
import { readTable } from './read-table.js';
import { readTableFile } from './read-table-file.js';
import { openDocMedia, readDocItem, statDocItem } from './readers/doc-item.js';
import { createSafeText, type SafeText } from './safe-text.js';
import { bindingOf, type DriveSettings } from './settings.js';
import type { SettleTiming } from './settle.js';
import { CHILD_FIELDS } from './tree.js';

/** What every step of a session shares (built once by createSession). */
import { listCollectionDocuments, readCollectionDocument } from './read-collection-document.js';

export type Session = {
  collectionDocumentRoot?: ((path: string) => string | null) | undefined;
  sourceId: string;
  settings: DriveSettings;
  drive: ReturnType<typeof createDriveClient>;
  /** the engine's item cache (null without one: every Markdown file is downloaded) */
  cache: MarkdownCache;
  /** every name, path and text shown (safe-text.ts) */
  safe: SafeText;
  /** `identity: "file-id"`: the native ID is the Drive file ID; the front-matter `id` is not needed */
  byFileId: boolean;
  /** the folder as messages name it */
  target: string;
  /** how a file still being saved is read again */
  settle: SettleTiming;
  /** the Sheet paths collections name (SessionContext `tables`): Sheets are listed as tables, these ones indexed */
  sheetPaths: ReadonlySet<string>;
  /** the table file paths collections name (SessionContext `tableFiles`): only these are indexed and read */
  tableFilePaths: ReadonlySet<string>;
};

/**
 * The safe texts of a session, with the credential parts registered as runtime secrets.
 * The engine knows each credential value as a whole; the parts of a JSON key (its decoded
 * private key, PEM body lines, key ID) and their escaped forms are registered here, before any
 * discovery or log line, so the engine redacts them and refuses stored fields containing them.
 * Without registerSecret every operation fails with SOURCE_UNSUPPORTED before a token is used.
 */
function sessionTexts(
  settings: DriveSettings,
  ctx: SessionContext,
  runtimeSecrets: { add(value: string): void; values(): Iterable<string> },
) {
  const credentialSecrets = constituentSecrets(ctx.credentials);
  if (typeof ctx.registerSecret === 'function') {
    for (const value of credentialSecrets) {
      runtimeSecrets.add(value);
    }
  }
  const prefix = settings.subfolder === '' ? '' : `${settings.subfolder}/`;
  return createSafeText({ sourceId: ctx.sourceId, prefix, credentialSecrets, runtimeSecrets });
}

/** checkConnection: the root folder resolves and its first page of children is listed, or why not. */
async function checkConnection(
  session: Session,
  ctx: SessionContext,
  binding: string,
  op: OperationContext,
): Promise<ConnectionResult> {
  const { drive, safe, target, sourceId } = session;
  try {
    const folder = await rootFolder(session, op);
    const page = await drive.listChildren(op, folder, null, { fields: CHILD_FIELDS, pageSize: 100 });
    const markdown = page.files.filter((f) => typeof f.name === 'string' && f.name.endsWith('.md')).length;
    safe.logTo(ctx.logger).info(`google-drive-markdown ${sourceId}: connection check passed (${target})`);
    const empty = (message: string) =>
      safe.diagnostic({
        code: 'SOURCE_EMPTY_DISCOVERY',
        severity: 'warning',
        operation: 'checkConnection',
        message,
      });
    const diagnostics: SourceDiagnostic[] = page.files.length === 0 ? [empty(errors.folderEmpty(target))] : [];
    const folders = page.files.some((f) => f.mimeType === FOLDER_MIME);
    if (page.files.length > 0 && markdown === 0 && page.next === null && !folders) {
      diagnostics.push(empty(errors.folderWithoutMarkdown(target)));
    }
    return { ok: true, target, revision: null, binding, diagnostics };
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    const { code, message, fix, retryable } = error;
    const failed = safe.diagnostic({ code, operation: 'checkConnection', message, fix, retryable });
    return { ok: false, target, revision: null, binding, diagnostics: [failed] };
  }
}

/** The shared state of a new session and its token provider; refuses a subfolder that carries a secret. */
function openSession(settings: DriveSettings, ctx: SessionContext, settle: SettleTiming) {
  const sourceId = ctx.sourceId;
  const runtimeSecrets = createSecretRegistry(ctx);
  const tokens = createTokenProvider(settings.auth, ctx.credentials, runtimeSecrets, SCOPES);
  const safe = sessionTexts(settings, ctx, runtimeSecrets);
  // The subfolder is part of the binding (a stored identity): one that carries credential material is refused outright.
  if (settings.subfolder !== '' && safe.leaks(settings.subfolder)) throw errors.subfolderSecret();
  const subfolder = settings.subfolder === '' ? '' : ` (subfolder ${safe.shownText(settings.subfolder)})`;
  const session: Session = {
    sourceId,
    settings,
    drive: createDriveClient(tokens),
    cache: markdownCache(ctx),
    safe,
    byFileId: settings.identity === 'file-id',
    target: `Google Drive folder ${settings.folderId}${subfolder}`,
    settle,
    sheetPaths: new Set((ctx.tables ?? []).map((table) => table.path)),
    tableFilePaths: new Set(ctx.tableFiles ?? []),
    collectionDocumentRoot: ctx.collectionDocumentRoot,
  };
  return { session, tokens };
}

/** The session of one source: every operation of the plugin API, while it is open. */
export function createSession(settings: DriveSettings, ctx: SessionContext, settle: SettleTiming): SourceSession {
  const { session, tokens } = openSession(settings, ctx, settle);
  const binding = bindingOf(settings);
  const scans = new Map<string, Scan>();
  let closed = false;
  const assertOpen = () => {
    if (closed) throw new Error('google-drive-markdown: the session is closed');
  };
  const scanOf = (scanId: string) => {
    const scan = scans.get(scanId);
    if (!scan) throw errors.unknownScan();
    return scan;
  };

  return {
    // Not itself async: the check's own promise is returned, so callers see it settle as before.
    checkConnection(op) {
      try {
        assertOpen();
      } catch (error) {
        return Promise.reject(error);
      }
      return checkConnection(session, ctx, binding, op);
    },

    async beginScan(scope, op) {
      assertOpen();
      const { scanId, scan } = await discover(session, scope, op);
      scans.set(scanId, scan);
      const listed = scan.listedScope ? { listed: 'scope' as const } : {};
      return { scanId, consistency: 'observed-current', revision: null, binding, ...listed };
    },

    async listItems(scanId, cursor, op) {
      assertOpen();
      const scan = scanOf(scanId);
      checkOperation(op);
      return listedItems(scan, cursor);
    },

    async readPage(request, op) {
      assertOpen();
      return readPage(session, scanOf(request.scanId), request, op);
    },

    async readMedia(request, op) {
      assertOpen();
      return readMedia(session, scanOf(request.scanId), request, op);
    },

    async listCollectionDocuments(scanId, root, op) {
      assertOpen();
      checkOperation(op);
      return listCollectionDocuments(session, scanOf(scanId), root);
    },

    async readCollectionDocument(request, op) {
      assertOpen();
      return readCollectionDocument(session, scanOf(request.scanId), request, op);
    },

    async readTable(request, op) {
      assertOpen();
      return readTable(session, scanOf(request.scanId), request, op);
    },

    async readTableFile(request, op) {
      assertOpen();
      return readTableFile(session, scanOf(request.scanId), request, op);
    },

    async readItem(request, op) {
      assertOpen();
      return readDocItem(session, request, op);
    },

    async openMedia(request, op) {
      assertOpen();
      return openDocMedia(session, request, op);
    },

    async statItem(request, op) {
      assertOpen();
      return statDocItem(session, request, op);
    },

    async close() {
      closed = true;
      scans.clear();
      tokens.invalidate();
    },
  };
}
