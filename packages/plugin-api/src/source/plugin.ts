// The plugin object a package's `createPlugin()` returns, and what the engine hands it when it
// creates a session for one configured source: resolved credentials, a redacting logger and the
// optional engine capabilities (runtime secrets, Git acquisition, the item cache).
import type { PluginDescriptor } from './descriptor.js';
import type { ItemCache } from './item-cache.js';
import type { RepositoryRequest } from './repository.js';
import type { SourceSession } from './session.js';
import type { TableName } from './table.js';

export interface SourcePlugin {
  descriptor: PluginDescriptor;
  /** Pure: no I/O, no secrets in output. `settings` already passed the engine's schema check. */
  validateConfig(settings: Readonly<Record<string, unknown>>): ConfigValidation;
  /** No network activity; returns a per-source session. */
  create(settings: Readonly<Record<string, unknown>>, ctx: SessionContext): Promise<SourceSession>;
}

export type ConfigValidation = { ok: true } | { ok: false; diagnostics: FieldDiagnostic[] };

export interface FieldDiagnostic {
  field: string;
  code: string;
  message: string;
}

export interface SessionContext {
  sourceId: string;
  /** Only the credential names this source declares, resolved; never the whole environment. */
  credentials: Readonly<Record<string, string>>;
  logger: RedactingLogger;
  /**
   * Registers a secret obtained at run time (an access token, a signed
   * assertion) with the engine's redaction BEFORE it is used. Session scope
   * (this sync job or connection check); never persisted or shared. At most
   * 64 distinct values per session; registering a known value again is free;
   * values shorter than 8 characters are refused (TypeError); a 65th distinct
   * value throws a RangeError. Exception texts never contain the value.
   * Absent on engines without support: a plugin that needs runtime secrets
   * then fails with SOURCE_UNSUPPORTED before it obtains or uses one.
   */
  registerSecret?: (value: string) => void;
  // No subprocess (Git) transport: `requestEgress` / `op.egress` were removed;
  // a plugin needing them fails (SOURCE_UNSUPPORTED, §4.1).
  /**
   * DRAFT (Git acquisition, not final yet). Declares, during create() only,
   * the Git repository this session reads through the engine's acquisition
   * (no subprocess, no plugin network access). The engine checks and copies
   * the request; mutating the passed object afterwards has no effect. The
   * engine then provides `op.repository` in every operation of the session.
   * Throws an Error with `code`: SOURCE_CONFIG_INVALID for an invalid request
   * or a second, different request (an identical repeat is ignored);
   * SOURCE_UNSUPPORTED for a call after create() returned or an unsupported
   * host/provider. Absent on engines without acquisition: a Git plugin then
   * fails every operation with SOURCE_UNSUPPORTED and never connects itself.
   */
  requestRepository?: (request: RepositoryRequest) => void;
  /**
   * The site's data extensions, the same list every readPage of the session gets (ReadPageRequest
   * `dataExtensions`), known while create() runs so that a plugin can choose what to download (plugin-helpers
   * `dataDownloadExtensions`). Absent when the site has no `files` setting, for a connection check and on
   * engines without data files: the plugin then offers no data files.
   */
  dataExtensions?: readonly string[];
  /**
   * Whether the source's path mappings leave a document out (its source-relative path). The engine drops such an
   * item unread, so a plugin may list it without looking into it. Absent without mappings.
   */
  ignoresPath?: (path: string) => boolean;
  /**
   * The table files of this source that the site's collections name (source-relative posix paths, sorted), known
   * while create() runs so that a plugin can choose what to download; each is then read with `readTableFile`.
   * Absent when the site reads no table from this source.
   */
  tableFiles?: readonly string[];
  /**
   * The private root of a collection of documents that a source-relative path is in, or null. Everything in it, also
   * under a name that differs only by case, is no page and no media: listItems leaves it out and
   * listCollectionDocuments lists it. Absent: no collection reads documents of this source.
   */
  collectionDocumentRoot?: (path: string) => string | null;
  /**
   * Of `tableFiles`, those that only the code waiting in preview names. A plugin reads them apart (git-markdown:
   * RepositoryAccess `readOutside`), so that they cannot fail or exhaust the live acquisition.
   */
  waitingTableFiles?: readonly string[];
  /**
   * The Sheet tabs of this source that the site's collections name (2026-12-21), live and waiting code together,
   * sorted; each is read with `readTable`. Absent when the site reads no Sheet from this source: such a session is
   * exactly as before (google-docs asks for no Sheets scope).
   */
  tables?: readonly TableName[];
  /** Of `tables`, those only the code waiting in preview names. */
  waitingTables?: readonly TableName[];
  /**
   * The engine-owned acquisition cache of this source (a narrow capability: no other state, no
   * R2): verified upstream bytes kept in the site's state directory across syncs. `version` names
   * the plugin's validation rules (`^[a-z0-9][a-z0-9.-]{0,63}$`, else a TypeError). The engine
   * scopes the cache to the site, this source, the plugin's package and normalization versions,
   * the source settings, the access principal of the credentials and `version`: a change of any
   * of them starts empty (the old entries are removed). Absent for a connection check and on
   * engines without the capability: the plugin then downloads as before.
   */
  openItemCache?: (version: string) => ItemCache;
}

export interface RedactingLogger {
  info(message: string): void;
  warn(message: string): void;
}
