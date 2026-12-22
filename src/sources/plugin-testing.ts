// Minimal public test support for external connectors (`foliwake/plugin-testing`). It exposes the engine's own
// runtime validators for plugin results and its settings-schema tools — the
// very functions the engine runs, not copies — so a connector can test its
// output outside the engine repository without deep imports. Declarations are
// self-contained (they reference only `foliwake/plugin-api` types).
//
// Passing these validators proves the result SHAPE the engine accepts; it does
// not prove behaviour (pagination, revisions, cancellation, error mapping):
// run `foliwake/conformance` and the connector's own tests for that.
import * as testRepository from './acquisition/test-repository.js';
import type {
  ConfigValidation,
  ConnectionResult,
  FieldDiagnostic,
  ItemBatch,
  ItemResult,
  ItemStat,
  LocationMap,
  MediaResult,
  ObjectSchema,
  Origin,
  PageResult,
  PluginDescriptor,
  RepositoryAccess,
  RepositoryRequest,
  ScanHandle,
  SourceDiagnostic,
  SourceErrorCode,
} from './plugin-api.js';
import * as schema from './schema.js';
import * as validate from './validate.js';
import * as validateItem from './validate-item.js';
import * as validateTable from './validate-table.js';

/** A validator's answer: the value narrowed to the API type, or why it is refused. */
export type Checked<T> = { ok: true; value: T } | { ok: false; problem: string };

/** The descriptor as the registry checks it (`incompatible`: wrong apiVersion). */
export function validateDescriptor(value: unknown): Checked<PluginDescriptor> & { incompatible?: boolean } {
  return validate.validateDescriptor(value);
}
export function validateConfigValidation(value: unknown): Checked<ConfigValidation> {
  return validate.validateConfigValidation(value);
}
export function validateConnectionResult(value: unknown): Checked<ConnectionResult> {
  return validate.validateConnectionResult(value);
}
export function validateScanHandle(value: unknown): Checked<ScanHandle> {
  return validate.validateScanHandle(value);
}
export function validateItemBatch(value: unknown): Checked<ItemBatch> {
  return validate.validateItemBatch(value);
}
/** `request`: the native ID and engine-assigned page ID the page was requested with. */
export function validatePageResult(value: unknown, request: { nativeId: string; pageId: string }): Checked<PageResult> {
  return validate.validatePageResult(value, request);
}
export function validateMediaResult(value: unknown): Checked<MediaResult> {
  return validate.validateMediaResult(value);
}
/** A readItem result (foliwake/plugin-api): a readPage result, `unchanged`, and the sizes of deferred images. */
export function validateItemResult(value: unknown, request: { nativeId: string; pageId: string }): Checked<ItemResult> {
  return validateItem.validateItemResult(value, request);
}
/** A statItem answer (foliwake/plugin-api): the item's current revision and whether it is viewable. */
export function validateItemStat(value: unknown, request: { nativeId: string }): Checked<ItemStat> {
  return validateItem.validateItemStat(value, request);
}
/** A readTable result as the engine keeps it: a ready tab's typed table, checked, as `sheet-table/1` bytes. */
export type CheckedTable = { path: string; tab: string | null } & (
  | { kind: 'ready'; bytes: Uint8Array; revision: string | null }
  | { kind: 'missing'; diagnostic: SourceDiagnostic }
  | { kind: 'error'; diagnostic: SourceDiagnostic; retryable: boolean; retryAfterMs: number | null }
);
/** A readTable result for `name` (foliwake/plugin-api): a ready tab's typed table checked and serialized. */
export function validateTableResult(value: unknown, name: { path: string; tab: string | null }): Checked<CheckedTable> {
  return validateTable.validateTableResult(value, name);
}
export function validateDiagnostic(value: unknown): Checked<SourceDiagnostic> {
  return validate.validateDiagnostic(value);
}
export function validateLocationMap(value: unknown): Checked<LocationMap> {
  return validate.validateLocationMap(value);
}
export function validateOrigin(value: unknown): Checked<Origin> {
  return validate.validateOrigin(value);
}

/** Parses a `configSchema` with the engine's vocabulary rules. */
export function parseObjectSchema(value: unknown, where = 'configSchema'): { schema: ObjectSchema | null; problems: string[] } {
  return schema.parseObjectSchema(value, where);
}

/** Context of a settings check: `configDir` resolves `server-path` fields. */
export interface SettingsContext {
  configDir: string;
}

/** Validates settings against a parsed schema exactly like the engine (unknown keys refused). */
export function validateSettings(objectSchema: ObjectSchema, value: unknown, ctx: SettingsContext): { ok: true; value: Record<string, unknown> } | { ok: false; diagnostics: FieldDiagnostic[] } {
  return schema.validateSettings(objectSchema, value, ctx);
}


// ---------------------------------------------------------------- Git acquisition

/** A file of a test repository tree: text or bytes (100644), an explicit mode, a symbolic link or a gitlink. */
export type TestTreeValue = string | Uint8Array | { mode: '100644' | '100755'; data: string | Uint8Array } | { symlink: string } | { gitlink: string };

export interface TestRepositoryOptions {
  /** Repository-relative paths → contents; the request's subfolder selects a part. */
  tree: Readonly<Record<string, TestTreeValue>>;
  /** Credential fields the plugin declares (default ['token']) and their values. */
  credentialNames?: readonly string[];
  credentials?: Readonly<Record<string, string>>;
  /** Per-blob cap (default 20 MiB). */
  maxBlobBytes?: number;
  /** Simulated failures of resolve()/pin(): code, retryable and retryAfterMs exactly as given. */
  failures?: { resolve?: { code: SourceErrorCode; message?: string; retryable?: boolean; retryAfterMs?: number | null }; pin?: { code: SourceErrorCode; message?: string; retryable?: boolean; retryAfterMs?: number | null } };
}

export interface TestRepository {
  /** Use as SessionContext.requestRepository during create(); call endCreate() once create() returned. */
  requestRepository(request: RepositoryRequest): void;
  endCreate(): void;
  /** The checked request (engine form), or null before one was made. */
  request(): { readonly provider: 'github' | 'gitlab'; readonly repository: string; readonly branch: string; readonly subfolder: string } | null;
  /** op.repository for one operation. */
  repositoryFor(op?: { signal?: AbortSignal }): RepositoryAccess;
  /** Moves the branch to a new commit (a pinned session is unaffected); returns the new commit id. */
  commit(tree: Readonly<Record<string, TestTreeValue>>): string;
}

/**
 * DRAFT (Git acquisition): an in-memory repository with real Git object ids
 * and the engine's own request checker and RepositoryAccess semantics, for
 * connector unit tests without HTTP. Test-only.
 */
export function createTestRepository(options: TestRepositoryOptions): TestRepository {
  return testRepository.createTestRepository(options);
}
