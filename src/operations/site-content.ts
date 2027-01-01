// A configured site's content root and publisher, as every entry point opens
// them (CLI preview/publish, the dashboard, the Drupal integration). Transport
// independent: no command options, no output. Heavy modules (store, site
// context, provenance) are loaded lazily, so `dev` and `check` work without them.
import { SourceError } from '../sources/config.js';
import { documentRootsBelow, reserveDocumentPages, workingDocumentRoots } from '../collections/document-roots.js';
import { needsLedger, readIdentityFile } from '../sources/identity.js';
import type { BlockPack } from '../content/pack.js';
import { type PageReferences, UNDECLARED_REFERENCES } from '../content/reference-resolve.js';
import type { KnownFiles } from '../content/known-files.js';
import type { PageMapper } from '../content/page-mapping.js';
import type { Publisher, PublisherOptions, PublishProgress } from '../publish/index.js';
import type { OperationRecords } from '../publish/records.js';
import { phase } from '../observability/timings.js';
import type { BindingIntent, BindingReport } from '../sites/binding.js';
import type { CredentialedSite, Site } from '../sites/config.js';
import { publishedPagesReader, syncReaders } from './sync-readers.js';
import { siteHostsOf } from '../sites/site-hosts.js';
import { siteBlobLookup } from '../files/site-blobs.js';
import { dataSyncOptions } from '../sites/file-settings.js';
import { collectionSyncOptions } from '../collections/sync-options.js';
import { assetSyncOptions } from '../catalog/index.js';
import type { SiteContext } from '../sites/context.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import type { IdentityState } from '../sources/identity.js';
import { loadRegistry } from '../sources/registry.js';
import type { NotReread } from '../sources/scoped.js';
import { type StaleSource, resolveContentRoot } from '../sources/snapshots.js';
import { cachePurger } from '../cdn/purger.js';

// The content root a command reads and, for a combined multi-source root,
// its source directories (page digests use paths relative to them).
export interface ContentRoot {
  root: string;
  sourceRoots: string[] | null;
  /** F2: the folder of pins where a publication mounts this root (immutable roots only); absent: copied. */
  pinWithLinks?: string | null;
  /** What the manifests of its snapshots say of its files (src/content/known-files.ts); absent: it is listed. */
  known?: KnownFiles | null;
  /** Snapshot-mode sources whose latest sync was not accepted. */
  stale: StaleSource[];
  /** Pages of the pinned snapshots not read by the selecting sync (W5): refused for live publication. */
  notReread: NotReread[];
  /** Page IDs ↔ sources (persisted bindings) and the ledger. */
  identity: Pick<IdentityState, 'bindings' | 'ledger' | 'retired'>;
  /** New page IDs were not verified against the store (read-only commands). */
  provisional: boolean;
  /** Page ID → path of the content root (null: no published-path check needed). */
  pages: Map<string, string> | null;
  /** The path mappings of its sources (buildSite `mapper`); null: none. */
  mapper: PageMapper | null;
  dispose(): Promise<void>;
}

/** What a publisher is told of a content root: where it is, what it is made of and what is known of its files. */
export function publisherRoot(content: ContentRoot) {
  const { root, sourceRoots, pinWithLinks = null, known = null, mapper } = content;
  return { contentRoot: root, sourceRoots, pinWithLinks, known, mapper };
}

export const fixedRoot = (root: string): ContentRoot => ({
  root,
  sourceRoots: null,
  stale: [],
  notReread: [],
  identity: { bindings: [], ledger: [], retired: [] },
  provisional: false,
  pages: null,
  mapper: null,
  dispose: async () => {},
});

export { publishedPagesReader } from './sync-readers.js';

/** What a sync reads from the live code release. */
export interface LiveSiteCode {
  redirects?: import('@foliwake/release-formats/site-config').RedirectSource[];
  pack: BlockPack | null;
  problem?: string;
  /** The default dialect of its site.yaml; absent with no default. */
  authoringDefault?: string;
  /** The `links.external` globs of its site.yaml: links to those pages are not reported. */
  externalLinks?: string[];
  /**
   * Its inline reference tables (content-components.md §3.7); absent when they could not be read
   * (then not checked).
   */
  references?: PageReferences;
  /** The code release all of this was read from; absent when there is none (then `problem` says why). */
  codeRelease?: string;
}

// The site block definitions of the live code release: what a sync checks `blocks-v2`
// pages against, as preview and publication compile them. A problem (no live release yet, the
// store unreadable, an invalid release) becomes the message of the pages' BLOCKS_PACK_MISSING.
async function readLiveSiteCode(store: Pick<Store, 'get'>): Promise<LiveSiteCode> {
  try {
    const { readCodeBlocks, readCodeSiteConfig } = await import('../publish/code.js');
    const { LIVE_KEY, siteReleaseKey, trustRecord } = await import('../publish/records.js');
    const json = async (key: string): Promise<unknown> => {
      const object = await store.get(key);
      return object.status === 'ok' ? (JSON.parse(object.body.toString('utf8')) as unknown) : null;
    };
    const ref = await json(LIVE_KEY);
    if (ref === null)
      return {
        pack: null,
        problem:
          'The site has no live code release yet, so its site blocks are not defined: preview the site with its ' +
          'code, or run `foliwake code prepare`. Either makes release 1 from it, which is live at once.',
        references: UNDECLARED_REFERENCES,
      };
    const release = trustRecord('site-release', await json(siteReleaseKey(trustRecord('site-ref', ref).site_release)));
    const pack = await phase('code.blocks', () => readCodeBlocks(store, release.code_release));
    const settings = await readCodeSiteConfig(store, release.code_release);
    const { authoring: authoringDefault, externalLinks, redirects } = settings;
    // What pages are compiled with besides the blocks: the default dialect, external links and reference tables.
    const dialect = authoringDefault === null ? { externalLinks } : { authoringDefault, externalLinks };
    const references = await liveReferences(store, release.code_release, json);
    const tables = redirects ? { redirects } : {};
    const authoring = { ...dialect, ...references, ...tables, codeRelease: release.code_release };
    return pack
      ? { pack, ...authoring }
      : {
          pack: null,
          problem:
            `The live code release ${release.code_release} defines no site blocks ` +
            '(components/<name>/<name>.json): promote site code that defines them.',
          ...authoring,
        };
  } catch (error) {
    return {
      pack: null,
      problem:
        'The site blocks of the live code release could not be read: ' +
        `${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// The reference tables of the live code, as `{ references }`; nothing when they cannot be read (a
// damaged release fails preview and publication anyway, which say why; the sync only goes without
// the reference checks).
async function liveReferences(
  store: Pick<Store, 'get'>,
  codeRelease: string,
  json: (key: string) => Promise<unknown>,
): Promise<{ references?: PageReferences }> {
  const { readCodeReferences } = await import('../publish/compilation-code.js');
  const { codeReleaseKey } = await import('../publish/records.js');
  const id = codeRelease as `cd_${string}`;
  try {
    return { references: await readCodeReferences(store, id, await json(codeReleaseKey(id))) };
  } catch {
    return {};
  }
}

/** Whether a sync knows the collections of the code it checks pages against (the site setting `collections`). */
export interface SiteCodeOptions {
  collections?: boolean;
}

// On a site with collections, a sync knows its code's collections by name (local-entities.ts): a reference to one
// is left as it is, neither resolved nor a bad link scheme. Without the setting, or without references, unchanged.
async function namingCollections<T extends LiveSiteCode>(store: Pick<Store, 'get'>, code: T, on: boolean): Promise<T> {
  if (!on || code.references === undefined || code.codeRelease === undefined) return code;
  const { codeCollectionNames, withEntities } = await import('../collections/local-entities.js');
  return { ...code, references: withEntities(code.references, await codeCollectionNames(store, code.codeRelease)) };
}

/** The live code a sync checks pages against; with `collections`, its collections by name too. */
export async function readLiveSiteBlocks(store: Pick<Store, 'get'>, options: SiteCodeOptions = {}) {
  return namingCollections(store, await readLiveSiteCode(store), options.collections === true);
}

/**
 * readLiveSiteBlocks for a configured site (its store), as a sync option. Soft: a block the live
 * code does not accept is a warning on its page, not a refused snapshot (src/content/block-problems.ts).
 */
export function liveSiteBlocksReader(config: CredentialedSite): () => Promise<LiveSiteCode & { soft: true }> {
  return async () => {
    if (config.missingCredentials.length)
      return {
        pack: null,
        problem: 'The site blocks of the live code release cannot be read: the store credentials are missing.',
        soft: true,
      };
    const { openStore } = await import('../store/index.js');
    const store = openStore(config.store);
    const live = await readLiveSiteBlocks(store, { collections: config.collections === true });
    const { syncRedirects } = await import('../redirects/sync.js');
    return { ...live, ...(await syncRedirects(store, live)), soft: true };
  };
}

/** What a sync of the live site reads besides the source: its published pages, its live code's blocks, its hosts. */
export function liveSyncInputs(config: CredentialedSite) {
  return {
    ...syncReaders(config, liveSiteBlocksReader(config)),
    siteHosts: siteHostsOf(config),
    ...dataSyncOptions(config.data),
    ...(config.data ? { pointerBlobs: siteBlobLookup(config) } : {}),
    ...collectionSyncOptions(config),
    ...assetSyncOptions(config),
  };
}

/**
 * What `sync --code` reads and checks against: the code a migration will rebuild the site with.
 * Unlike the live reader, an unusable release stops the sync (it throws a PublishError): a
 * migration's snapshot checked against anything else would prove nothing.
 */
export async function readMigrationSiteBlocks(
  store: Pick<Store, 'get'>,
  codeRelease: string,
  sourcePlugins: readonly string[],
  options: SiteCodeOptions = {},
): Promise<LiveSiteCode & { soft: true }> {
  const code = await migrationSiteCode(store, codeRelease, sourcePlugins);
  if (!code.redirects?.length) return namingCollections(store, code, options.collections === true);
  const { syncRedirects } = await import('../redirects/sync.js');
  const tables = await syncRedirects(store, await readLiveSiteCode(store), code.redirects);
  return namingCollections(store, { ...code, ...tables }, options.collections === true);
}

async function migrationSiteCode(
  store: Pick<Store, 'get'>,
  codeRelease: string,
  sourcePlugins: readonly string[],
): Promise<LiveSiteCode & { soft: true }> {
  const { isCodeReleaseId, verifyCodeArtifact } = await import('../publish/code.js');
  const { PublishError } = await import('../publish/errors.js');
  const { HTML_CONTRACT } = await import('../publish/records.js');
  const { sectionsSourceProblem } = await import('../content/site-code.js');
  if (!isCodeReleaseId(codeRelease))
    throw new PublishError('PUBLISH_BAD_REQUEST', '`--code` must be a code release ID (cd_<64 hex>).');
  const artifact = await verifyCodeArtifact(store, codeRelease);
  if (artifact.record.html_contract !== HTML_CONTRACT) {
    throw new PublishError(
      'INCOMPATIBLE_HTML_CONTRACT',
      `Code release ${codeRelease} supports html_contract ${artifact.record.html_contract}; this engine compiles ` +
        `pages for ${HTML_CONTRACT}.`,
    );
  }
  const problem = sectionsSourceProblem(artifact.authoring, sourcePlugins);
  if (problem !== null) throw new PublishError('CODE_RELEASE_INVALID', problem);
  const { readCodeReferences } = await import('../publish/compilation-code.js');
  // What pages are compiled with besides the blocks: the default dialect and the reference tables.
  const { externalLinks } = artifact;
  const authoringDefault = artifact.authoring;
  const dialect = authoringDefault === null ? { externalLinks } : { authoringDefault, externalLinks };
  const references = await readCodeReferences(store, codeRelease, artifact.record);
  const tables = artifact.redirects ? { redirects: artifact.redirects } : {};
  const authoring = { ...dialect, ...tables, references, codeRelease };
  // The code artifact is checked strictly above; the pages against it softly, as every sync.
  if (artifact.blocks) return { pack: artifact.blocks, ...authoring, soft: true };
  return {
    pack: null,
    problem: `Code release ${codeRelease} defines no site blocks (components/<name>/<name>.json).`,
    ...authoring,
    soft: true,
  };
}

// A configured site's content root (one local Markdown source is
// its folder, exactly as before; several sources are combined into a private
// directory; a remote source needs a selected snapshot, else SOURCE_NOT_SYNCED).
// `persistIdentity` (preview, publish) records page IDs allocated for new identities.
export async function openSiteContentRoot(
  config: Site,
  {
    persistIdentity = false,
    store = persistIdentity,
    records = null,
  }: { persistIdentity?: boolean; store?: boolean; records?: OperationRecords | null } = {},
): Promise<ContentRoot> {
  // Plugins are loaded only when a remote source decides the layout.
  const registry =
    config.sources.length === 1 && config.sources[0].plugin !== 'local-markdown' ? await loadRegistry() : null;
  const documentRoots = config.collections ? await workingDocumentRoots(config.codeRoot) : undefined;
  for (const sourceId of documentRoots?.keys() ?? []) {
    const source = config.sources.find((source) => source.id === sourceId);
    if (!source) {
      throw new SourceError('SOURCE_CONFIG_INVALID', `document collection source "${sourceId}" is unknown`);
    }
  }
  return resolveContentRoot(config, {
    registry,
    persistIdentity,
    documentRoots,
    ...(store ? { publishedPages: publishedPagesReader(config, records) } : {}),
  });
}

/** Whether the pages of the site have IDs of the ledger: by its sources, or by what its state database holds. */
async function hasLedger({ sources, dbPath, id }: Site): Promise<boolean> {
  if (needsLedger(sources)) return true;
  // The settings may name one local folder alone now, on a site that had other sources.
  const { bindings, retired } = await readIdentityFile(dbPath, id);
  return bindings.length > 0 || retired.length > 0;
}

/**
 * A folder in place of the site's sources (preview, publish, checks and `dev`), unless the site has a page ledger:
 * no second path around its checks.
 */
export async function contentFolderRoot(config: Site, folder: string): Promise<ContentRoot> {
  if (await hasLedger(config))
    throw new SourceError(
      'SOURCE_CONTENT_OVERRIDE_REFUSED',
      `--content cannot be used with site "${config.id}": its sources need the page ledger (reservation, ` +
        'ownership, published-path and stale-source checks). Configure the folder as a source instead.',
    );
  const roots = config.collections ? documentRootsBelow(await workingDocumentRoots(config.codeRoot), null) : [];
  return { ...fixedRoot(folder), mapper: reserveDocumentPages(null, roots) };
}

export type ProgressHandler = (event: PublishProgress) => void;

// An open publisher with its store (and the site context of a configured site).
export interface OpenedPublisher {
  publisher: Publisher;
  store: Store;
  ctx?: SiteContext;
}

export async function openSiteContext(
  config: CredentialedSite,
  { create = false }: { create?: boolean } = {},
): Promise<SiteContext> {
  const { createSiteContext } = await import('../sites/context.js');
  const purger = await cachePurger(config);
  return createSiteContext(config, { purger, create });
}

export interface OpenSitePublisherOptions {
  config: CredentialedSite;
  contentRoot: string;
  sourceRoots: string[] | null;
  /** ContentRoot `pinWithLinks` (F2): where a pin of an immutable content root is made; absent: copied. */
  pinWithLinks?: string | null;
  /** ContentRoot `known`: what is known of the root's files without listing it (absent: listed). */
  known?: KnownFiles | null;
  /** ContentRoot `mapper`: the path mappings the pages are compiled with (absent: none). */
  mapper?: PageMapper | null;
  onProgress: ProgressHandler | undefined;
  intent: BindingIntent | null;
  records?: OperationRecords | null;
  linkIntent?: PublisherOptions['linkIntent'];
}

// A configured site: binding checks before any write; the store
// capability probe (which writes _probe/ objects) runs only after they pass.
// `intent`: the binding check; null for read-only use.
export async function openSitePublisher({
  config,
  contentRoot,
  sourceRoots,
  pinWithLinks = null,
  known = null,
  mapper = null,
  onProgress,
  intent,
  records = null,
  linkIntent = null,
}: OpenSitePublisherOptions): Promise<OpenedPublisher> {
  const ctx = await openSiteContext({ ...config, contentRoot }, { create: intent === 'init' });
  try {
    let binding: BindingReport | null = null;
    if (intent) {
      binding = await phase('store.binding', () => ctx.checkBinding({ intent }));
      // W1: a success of this exact store configuration is reused for a bounded time (src/store/capability-cache.ts),
      // F4: also by a new process of the same state directory (src/store/persisted-capabilities.ts).
      const { ensurePersistedCapabilities } = await import('../store/persisted-capabilities.js');
      const probed = { stateDir: config.stateDir, config: config.store };
      const capabilities = await phase('store.capabilities', () => ensurePersistedCapabilities(ctx.store, probed));
      if (!capabilities.ok)
        throw new StoreError('unsupported', `${config.storageTarget}: ${capabilities.failures.join('; ')}`);
    }
    // W2: this context's own check above is the operation's binding validation (SiteContext accepts
    // only a report it produced itself, for intent "use", moments ago; anything else is checked again).
    const publisher = await ctx.openPublisher({
      onProgress,
      requireBinding: Boolean(intent),
      ...(binding ? { checkedBinding: binding } : {}),
      ...(sourceRoots ? { sourceRoots } : {}),
      ...(pinWithLinks ? { pinWithLinks } : {}),
      ...(known ? { known } : {}),
      ...(mapper ? { mapper } : {}),
      ...(records ? { records } : {}),
      ...(linkIntent ? { linkIntent } : {}),
    });
    const close = publisher.close.bind(publisher);
    publisher.close = () => {
      close();
      ctx.close();
    };
    return { publisher, store: ctx.store, ctx };
  } catch (error) {
    ctx.close();
    throw error;
  }
}
