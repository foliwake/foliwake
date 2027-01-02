// The SessionContext the coordinator hands to a plugin's create(): the
// source's resolved credentials, the redacting logger, runtime secret
// registration, the draft Git acquisition request (only during create()),
// the site's data extensions (only on a site with data files) and, for a
// sync with a state directory, the engine-owned item cache (item-cache.ts).
// The context offers no subprocess transport (the former Git egress
// transport was removed before the merge): a plugin that needs
// `requestEgress`/`op.egress` finds them absent and fails closed with
// SOURCE_UNSUPPORTED (contract §4.1 MUST 4).
import { sessionTables } from '../collections/requests.js';
import type { Digest } from '../shared/canonical.js';
import type { PluginSource } from './config.js';
import { sourceIgnores } from './listed-paths.js';
import type { JobContext } from './sync-job.js';
import { AcquisitionError } from './acquisition/errors.js';
import { type CheckedRepositoryRequest, checkRepositoryRequest, sameRequest } from './acquisition/request.js';
import { type ItemCacheScope, openItemCache } from './item-cache.js';
import type { RedactingLogger, SessionContext, TableName } from './plugin-api.js';
import type { SecretSet } from './secrets.js';

/** What the session context of one job is built from. */
export interface SessionContextInput {
  sourceId: string;
  credentials: Readonly<Record<string, string>>;
  /** The credential names the plugin declares (a repository request may name only these). */
  credentialNames: string[];
  httpsPorts: readonly number[];
  logger: RedactingLogger;
  secrets: SecretSet;
  /** True while create() runs: requestRepository is refused afterwards. */
  creating: () => boolean;
  /** The job's checked repository request so far, and where a new one is kept. */
  repository: { get(): CheckedRepositoryRequest | null; set(request: CheckedRepositoryRequest): void };
  /** The item cache scope, or null (a connection check, no state directory): no openItemCache. */
  itemCache: ItemCacheScope | null;
  /** The site's data extensions (sync option `dataExtensions`); absent: data files are off. */
  dataExtensions?: readonly string[] | undefined;
  /** Whether the source's path mappings leave a document out; absent: it has none. */
  ignoresPath?: ((path: string) => boolean) | undefined;
  /** The table files of this source that collections name (structured-content.md §5.5); absent: none. */
  tableFiles?: readonly string[] | undefined;
  collectionDocumentRoot?: ((path: string) => string | null) | undefined;
  /** Of those, the ones only the code waiting in preview names. */
  waitingTableFiles?: readonly string[] | undefined;
  /** The Sheet tabs of this source that collections name, and those only the waiting code names; absent: none. */
  tables?: readonly TableName[] | undefined;
  waitingTables?: readonly TableName[] | undefined;
}

/** The SessionContext of one job. */
export function sessionContext(input: SessionContextInput): SessionContext {
  const { credentials, secrets, itemCache } = input;
  return {
    sourceId: input.sourceId,
    credentials: Object.freeze({ ...credentials }),
    logger: input.logger,
    registerSecret: (value: string): void => secrets.register(value),
    // DRAFT: only during create(); checked, copied and frozen.
    requestRepository: (request: unknown): void => {
      if (!input.creating()) throw new AcquisitionError('SOURCE_UNSUPPORTED', 'requestRepository: only during create()', { retryable: false });
      const checked = checkRepositoryRequest(request, { credentialNames: input.credentialNames, credentials, httpsPorts: input.httpsPorts });
      const earlier = input.repository.get();
      if (earlier && !sameRequest(earlier, checked)) {
        throw new AcquisitionError('SOURCE_CONFIG_INVALID', 'requestRepository: a second, different request in one session', { retryable: false });
      }
      input.repository.set(checked);
    },
    ...dataExtensionsOf(input.dataExtensions),
    ...(input.ignoresPath ? { ignoresPath: input.ignoresPath } : {}),
    ...tableFilesOf(input.tableFiles, input.waitingTableFiles),
    ...(input.collectionDocumentRoot ? { collectionDocumentRoot: input.collectionDocumentRoot } : {}),
    ...tablesOf(input.tables, input.waitingTables),
    ...(itemCache ? { openItemCache: (version: string) => openItemCache(itemCache, version, (text) => secrets.leaks(text)) } : {}),
  };
}

/** A source job's private inputs and permissions, wired for the plugin's create call. */
export function createSourceSessionContext(
  job: JobContext,
  resolved: Extract<PluginSource, { ok: true }>,
  credentials: Readonly<Record<string, string>>,
  cache: { configDigest: Digest; access: string } | null,
  creating: () => boolean,
): SessionContext {
  return sessionContext({
    sourceId: job.source.id,
    credentials,
    credentialNames: resolved.registered.descriptor.credentialSchema.map((f) => f.name),
    httpsPorts: job.source.httpsPorts ?? [],
    logger: job.logger,
    secrets: job.secrets,
    creating,
    repository: { get: () => job.repositoryRequest, set: (request) => (job.repositoryRequest = request) },
    itemCache: itemCacheScope(job.stateDir, job.source, resolved.registered, cache),
    dataExtensions: job.options.dataExtensions,
    ignoresPath: sourceIgnores(job.source),
    ...sessionTables(job.tables?.requests),
    collectionDocumentRoot: job.documents?.roots.size ? job.documents.rootOf : undefined,
  });
}

// `dataExtensions` only on a site with data files: every other context stays as it was.
function dataExtensionsOf(extensions: readonly string[] | undefined): { dataExtensions?: readonly string[] } {
  return extensions ? { dataExtensions: Object.freeze([...extensions]) } : {};
}

/**
 * The item cache scope of a job: its state directory, source, plugin versions and `cache` (the
 * settings digest and access principal of a sync), or null without a state directory or `cache`.
 */
export function itemCacheScope(
  stateDir: string | null,
  source: { id: string; plugin: string },
  versions: { packageVersion: string; normalizationVersion: string },
  cache: { configDigest: string; access: string } | null,
): ItemCacheScope | null {
  if (stateDir === null || cache === null) return null;
  const { packageVersion, normalizationVersion } = versions;
  return { stateDir, sourceId: source.id, plugin: source.plugin, packageVersion, normalizationVersion, configDigest: cache.configDigest, access: cache.access };
}

// `tableFiles` and `waitingTableFiles` only when collections name table files of the source.
function tableFilesOf(all: readonly string[] | undefined, waiting: readonly string[] | undefined) {
  if (!all || all.length === 0) return {};
  return { tableFiles: Object.freeze([...all]), waitingTableFiles: Object.freeze([...(waiting ?? [])]) };
}

// `tables` and `waitingTables` only when collections name Sheet tabs of the source: copied and frozen.
function tablesOf(all: readonly TableName[] | undefined, waiting: readonly TableName[] | undefined) {
  if (!all || all.length === 0) return {};
  const copy = (list: readonly TableName[]) => Object.freeze(list.map(({ path, tab }) => Object.freeze({ path, tab })));
  return { tables: copy(all), waitingTables: copy(waiting ?? []) };
}
