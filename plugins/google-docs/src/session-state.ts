// The state one Google Docs source session shares between its operations: settings, credentials and runtime
// secrets, the page mappings by document and by native ID, open scans, the Drive client and the diagnostic
// builders. Built once per session by createSessionState; the operations (session-*.ts) read it.
import type { ItemBatch, Origin, SessionContext, SourceDiagnostic, OperationContext } from 'foliwake/plugin-api';

import { createTokenProvider, secretValues, SHEETS_SCOPES } from './auth.js';
import type { TokenProvider } from './auth.js';
import { DOC_MIME, createDriveClient } from './drive.js';
import { SHEET_MIME } from './sheets-api.js';
import type { DriveFolder } from './drive.js';
import { createSecretRegistry } from './secrets.js';
import type { SecretRegistry } from './secrets.js';
import { bindingOf, nativeIdOf } from './settings.js';
import type { PageMapping, Settings } from './settings.js';
import type { SourceFailure } from './source-failure.js';
import { redactTemporaryUrls } from './urls.js';
import { driveFile, FILE_FIELDS } from './drive-file.js';
import type { DriveFile } from './drive-file.js';

const PAGE_SIZE = 100;

/** Where a listing continues: the folder listing (by page token) or the mapped documents (by index). */
export interface Step {
  phase: 'folder' | 'mapped';
  pageToken: string | null;
  index: number;
}

/** One open scan: what it listed, its cursors and cached batches, and the image bytes it acquired. */
export interface Scan {
  id: string;
  folder: DriveFolder | null;
  scope: Set<string> | null;
  listed: Map<string, { documentId: string; mapping: PageMapping | null; revision: string | null }>;
  seenDocs: Map<string, string | null>;
  steps: Map<string, Step>;
  results: Map<string, ItemBatch>;
  media: Map<string, { nativeId: string; bytes: Uint8Array; mediaType: string; revision: string | null }>;
  seq: number;
}

/** A diagnostic's required fields, and any others that differ from the defaults. */
export type DiagnosticFields = Pick<SourceDiagnostic, 'code' | 'operation' | 'message'> & Partial<SourceDiagnostic>;

export type SessionState = ReturnType<typeof createSessionState>;

/** The page mappings by document ID and by native ID. */
function mappingIndexes(settings: Settings) {
  const mappingsByDoc = new Map<string, PageMapping[]>();
  const mappingsByNative = new Map<string, PageMapping>();
  for (const mapping of settings.pages) {
    mappingsByDoc.set(mapping.documentId, [...(mappingsByDoc.get(mapping.documentId) ?? []), mapping]);
    mappingsByNative.set(nativeIdOf(mapping), mapping);
  }
  return { mappingsByDoc, mappingsByNative };
}

/** A diagnostic of this source with the defaults filled in; no temporary access URL in any text (last layer). */
function diagnosticBuilder(sourceId: string) {
  return (partial: DiagnosticFields): SourceDiagnostic => {
    const d = {
      severity: 'error' as const,
      nativeId: null,
      origin: null,
      fix: null,
      retryable: false,
      source: sourceId,
      ...partial,
    };
    // Last layer: no temporary access URL in any diagnostic text.
    return { ...d, message: redactTemporaryUrls(d.message), fix: d.fix === null ? null : redactTemporaryUrls(d.fix) };
  };
}

/** Whether a credential value or runtime secret occurs in a text. */
function leakCheck(credentialSecrets: string[], runtimeSecrets: SecretRegistry) {
  return (text: string) => [...credentialSecrets, ...runtimeSecrets.values()].some((secret) => text.includes(secret));
}

/** The Drive file reads of a session: one file's metadata, the configured folder, one page of the folder. */
function driveReads(tokens: TokenProvider) {
  // Drive access (src/drive.ts, shared with google-drive-markdown): one token refresh on a 401.
  const drive = createDriveClient(tokens);
  async function getFile(op: OperationContext, id: string, what = 'Drive file metadata'): Promise<DriveFile | null> {
    const json = await drive.getFile(op, id, FILE_FIELDS, what);
    return json === null ? null : driveFile(json);
  }
  const openFolder = (op: OperationContext, folderId: string): Promise<DriveFolder> =>
    drive.openFolder(op, folderId, FILE_FIELDS);
  /** One page of the folder's Google Docs. */
  async function listFolder(op: OperationContext, folder: DriveFolder, pageToken: string | null) {
    const options = { fields: FILE_FIELDS, pageSize: PAGE_SIZE, mimeType: DOC_MIME };
    const page = await drive.listChildren(op, folder, pageToken, options);
    const files: DriveFile[] = [];
    for (const raw of page.files) {
      const file = driveFile(raw);
      if (file) files.push(file);
    }
    return { files, next: page.next };
  }
  /** One page of the folder's Google Sheets (collections read them by name). */
  async function listSheets(op: OperationContext, folder: DriveFolder, pageToken: string | null) {
    const options = { fields: FILE_FIELDS, pageSize: PAGE_SIZE, mimeType: SHEET_MIME };
    const page = await drive.listChildren(op, folder, pageToken, options);
    return { files: page.files.map(driveFile).filter((file) => file !== null), next: page.next };
  }
  return { getJson: drive.getJson, getFile, openFolder, listFolder, listSheets };
}

/**
 * The Sheets reads of a session: their own token provider, which also requests spreadsheets.readonly, so a grant
 * without it fails the Sheets reads only. No request is made until a Sheet is read.
 */
function sheetsReads(settings: Settings, ctx: SessionContext, runtimeSecrets: ReturnType<typeof createSecretRegistry>) {
  const tokens = createTokenProvider(settings.auth, ctx.credentials, runtimeSecrets, SHEETS_SCOPES);
  return { tokens, getJson: createDriveClient(tokens).getJson, checked: { done: false } };
}

/** The shared state of a session over `settings`. */
export function createSessionState(settings: Settings, ctx: SessionContext) {
  const sourceId = ctx.sourceId;
  const runtimeSecrets = createSecretRegistry(ctx);
  const tokens = createTokenProvider(settings.auth, ctx.credentials, runtimeSecrets);
  const credentialSecrets = secretValues(ctx.credentials);
  const binding = bindingOf(settings);
  const scans = new Map<string, Scan>();
  const { mappingsByDoc, mappingsByNative } = mappingIndexes(settings);
  const mappedDocs = [...mappingsByDoc.keys()];
  const diagnostic = diagnosticBuilder(sourceId);
  const fromFailure = (
    failure: SourceFailure,
    operation: SourceDiagnostic['operation'],
    nativeId: string | null,
    origin: Origin | null,
  ) =>
    diagnostic({
      code: failure.code,
      operation,
      nativeId,
      origin: failure.origin ?? origin,
      message: failure.message,
      fix: failure.fix,
      retryable: failure.retryable,
    });
  const reads = driveReads(tokens);
  const sheets = sheetsReads(settings, ctx, runtimeSecrets);
  const state = {
    settings,
    ctx,
    sourceId,
    tokens,
    sheets,
    binding,
    scans,
    mappingsByDoc,
    mappingsByNative,
    mappedDocs,
  };
  return { ...state, ...reads, diagnostic, fromFailure, leaks: leakCheck(credentialSecrets, runtimeSecrets) };
}
