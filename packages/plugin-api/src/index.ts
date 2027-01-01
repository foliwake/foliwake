// @foliwake/plugin-api: the Foliwake plugin interface, declarations only (no runtime code).
// Today it holds one kind of plugin, the content source (./source); other kinds get their own
// folder next to it. Plugins import these types with `import type`; the engine re-exports them,
// with the few runtime values (PLUGIN_API_VERSION and the rate-limit constants), as
// `foliwake/plugin-api`. The contract: docs/contracts/content-source-plugins.md.

// What a plugin declares about itself, and its settings form.
export type {
  CredentialField,
  PluginApiVersion,
  PluginCapabilities,
  PluginDescriptor,
  PluginHelp,
} from './source/descriptor.js';
export type { ArraySchema, BooleanSchema, IntegerSchema, ObjectSchema, Schema, StringSchema } from './source/schema.js';

// The plugin object and the context of one session.
export type {
  ConfigValidation,
  FieldDiagnostic,
  RedactingLogger,
  SessionContext,
  SourcePlugin,
} from './source/plugin.js';
export type { ConnectionResult, SourceSession } from './source/session.js';
export type {
  CollectionDocumentItem,
  ReadTableFileRequest,
  ReadTableRequest,
  SheetCell,
  SheetTable,
  TableColumn,
  TableFileResult,
  TableName,
  TableReading,
  TableResult,
} from './source/table.js';

// What every operation of a session receives.
export type { OperationContext, OperationLimits, RateLimitReport, RateLimitReportResult } from './source/operation.js';
export type { FetchInit } from './source/fetch.js';

// Scanning and listing items.
export type { ItemBatch, ItemDescriptor, ScanHandle, ScanScope } from './source/scan.js';

// Reading pages and media.
export type {
  FailedPage,
  MediaReference,
  MediaResult,
  MissingPage,
  ObservedValues,
  PageResult,
  ReadMediaRequest,
  ReadPageRequest,
  ReadyPage,
} from './source/page.js';
export type { LocationMap, Origin } from './source/locations.js';
export type { ReadPageSite } from './source/site.js';
export type { SourceBlock, SourceBlockField, SourceBlockFieldType, SourceIdValue } from './source/blocks.js';

// Problems a plugin reports.
export type { PathClaimant, SourceDiagnostic, SourceErrorCode } from './source/diagnostics.js';

// Optional: reading one item without a scan (an author's view).
export type {
  ItemReading,
  ItemResult,
  ItemStat,
  MediaSize,
  OpenMediaRequest,
  ReadItemRequest,
  StatItemRequest,
} from './source/view.js';

// Optional engine capabilities: Git acquisition and the item cache.
export type {
  RepositoryAccess,
  RepositoryAuthorization,
  RepositoryEntry,
  RepositoryFailure,
  RepositoryPin,
  RepositoryRequest,
} from './source/repository.js';
export type { CachedItem, ItemCache } from './source/item-cache.js';
