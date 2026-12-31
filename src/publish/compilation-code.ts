// What content is compiled with, read from a stored code release and kept per release ID (code
// releases are immutable; failures are not kept): its site block definitions, template registry,
// compilation policy and inline reference tables. Moved out of src/publish/index.ts, with the
// reference tables added (content-components.md §3.7).
import { CODE_ASSET_TYPES } from '@foliwake/release-formats/code-files';
import type { LanguageSettings } from '@foliwake/release-formats/language-settings';
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';
import type { TemplateRegistry } from '@foliwake/release-formats/templates';
import type { BlockPack } from '../content/pack.js';
import type { PageReferences } from '../content/reference-resolve.js';
import { readReferenceTables } from '../content/references.js';
import type { Store } from '../store/types.js';
import {
  type CodeArtifact,
  readCodeBlocks,
  readCodeSiteConfig,
  readCodeTemplates,
  readListedCodeFile,
} from './code-artifact.js';
import { type BlockDefinitionWarning, codeChangeWarnings } from './code-change-warnings.js';
// The publisher compares compiled pages with the code they go live with through these warnings.
export { codeChangeWarnings };
import { type CompilationPolicy, policyOnly } from './compilation-policy.js';
import { PublishError } from './errors.js';
import { type CodeReleaseId, type ContentEntry, codeReleaseKey, optionalPropertyOf } from './records.js';

export interface CompilationCode {
  redirectsOf(codeRelease: CodeReleaseId): Promise<import('@foliwake/release-formats/site-config').RedirectSource[]>;
  blocksOf(codeRelease: CodeReleaseId): Promise<BlockPack | null>;
  templatesOf(codeRelease: CodeReleaseId): Promise<TemplateRegistry | null>;
  /** The settings of its site.yaml that decide how every page is compiled. */
  policyOf(codeRelease: CodeReleaseId): Promise<CompilationPolicy>;
  /** The `links.external` globs of its site.yaml: links to those pages are not reported. */
  externalLinksOf(codeRelease: CodeReleaseId): Promise<string[]>;
  /** The `chrome` of its site.yaml: the site's header and footer pages; null without. */
  chromeOf(codeRelease: CodeReleaseId): Promise<SiteChrome | null>;
  /** The `languages` of the code's site.yaml; null: it has none. */
  languagesOf(codeRelease: CodeReleaseId): Promise<LanguageSettings | null>;
  /** The `sitemap` of its site.yaml; null without. */
  sitemapOf(codeRelease: CodeReleaseId): Promise<SitemapSetting | null>;
  /** Remembers the settings of code that was just verified, so that these two are not read again for it. */
  rememberSettings(artifact: Pick<CodeArtifact, 'id' | 'sitemap' | 'languages'>): void;
  referencesOf(codeRelease: CodeReleaseId): Promise<CompiledReferences>;
}

/** The reference tables of a stored code release, with the release files their images are copied from. */
export interface CompiledReferences extends PageReferences {
  codeRelease: CodeReleaseId;
  /** The bytes of a release file under references/, checked against the digest its record lists. */
  read(releasePath: string): Promise<Buffer>;
  /** The media key (`media/<sha256><ext>`, without a channel prefix) of a release file. */
  mediaKey(releasePath: string): string;
}

/** One reference image of a page, to be stored create-only at its shared media key (`media/…`). */
export interface ReferenceMediaUpload {
  key: string;
  bytes: Buffer;
  contentType: string;
}

/**
 * The uploads of a page's reference images (PageResult `references.images`): each the release file's own bytes at
 * `media/<its sha256><ext>`, so the key is the content address of the bytes, as for every media key. `readOnce`
 * keeps one read per file for a whole snapshot.
 */
export async function referenceMediaUploads(
  images: readonly string[],
  references: CompiledReferences,
  readOnce: Map<string, Promise<Buffer>>,
): Promise<ReferenceMediaUpload[]> {
  const upload = async (releasePath: string): Promise<ReferenceMediaUpload> => {
    let bytes = readOnce.get(releasePath);
    if (!bytes) {
      bytes = references.read(releasePath);
      readOnce.set(releasePath, bytes);
    }
    const key = references.mediaKey(releasePath);
    const contentType = CODE_ASSET_TYPES[extensionOf(releasePath)] ?? 'application/octet-stream';
    return { key, bytes: await bytes, contentType };
  };
  return Promise.all(images.map(upload));
}

// The lowercase extension of a release path, with its dot; '' without one.
function extensionOf(releasePath: string): string {
  return /\.[a-z0-9]+$/.exec(releasePath.toLowerCase())?.[0] ?? '';
}

/** The media key of a code release file: `<sha256 hex><ext>`, from the digest its record lists. */
export function referenceMediaKey(digest: string, releasePath: string): string {
  return `${digest.replace(/^sha256:/, '')}${extensionOf(releasePath)}`;
}

// The `files` of a code release record: release path → digest; {} when the record lists none.
function listedFiles(parsedRecord: unknown): Readonly<Record<string, unknown>> {
  const files = optionalPropertyOf(parsedRecord, 'files');
  const isFileMap = files !== null && typeof files === 'object' && !Array.isArray(files);
  return isFileMap ? (files as Record<string, unknown>) : {};
}

function invalidRelease(cdId: CodeReleaseId, reason: string): PublishError {
  return new PublishError('CODE_RELEASE_INVALID', `Code release ${cdId} is invalid: ${reason}`);
}

/**
 * The reference tables of a stored code release, read the way `code prepare` read them
 * (site-code.ts, over the release's files). A release whose tables do not read back is damaged:
 * CODE_RELEASE_INVALID. `parsedRecord`: the record (already checked against its ID by the caller's reader).
 */
export async function readCodeReferences(
  store: Pick<Store, 'get'>,
  cdId: CodeReleaseId,
  parsedRecord: unknown,
): Promise<CompiledReferences> {
  const listed = listedFiles(parsedRecord);
  const read = async (relative: string): Promise<Buffer> => {
    const bytes = await readListedCodeFile(store, cdId, relative, parsedRecord);
    if (bytes === null) throw invalidRelease(cdId, `${relative} is not listed`);
    return bytes;
  };
  const { tables, issues } = await readReferenceTables({
    referenceFiles: async () => Object.keys(listed).filter((file) => /^references\/[^/]+$/.test(file)),
    isFile: async (relative) => Object.hasOwn(listed, relative),
    readBytes: read,
  });
  if (issues.length > 0) {
    const problems = issues.map((issue) => `${issue.file}${issue.pointer}: ${issue.message}`);
    throw invalidRelease(cdId, problems.join('; '));
  }
  const mediaKey = (releasePath: string): string => {
    const digest = listed[releasePath];
    if (typeof digest !== 'string') {
      throw new Error(`Generator bug: ${releasePath} is not a file of the compilation code`);
    }
    return `media/${referenceMediaKey(digest, releasePath)}`;
  };
  const assets = { url: (releasePath: string) => `/${mediaKey(releasePath)}` };
  return { tables, assets, codeRelease: cdId, read, mediaKey };
}

/** Warnings for live `entries` against a code artifact about to go live: its blocks and reference tables. */
export async function codeArtifactWarnings(
  store: Pick<Store, 'get'>,
  entries: Iterable<Pick<ContentEntry, 'page_id' | 'metadata'>>,
  artifact: Pick<CodeArtifact, 'id' | 'blocks' | 'record'>,
): Promise<BlockDefinitionWarning[]> {
  const { tables } = await readCodeReferences(store, artifact.id, artifact.record);
  return codeChangeWarnings(entries, artifact.blocks, tables, artifact.id);
}

/** The readers of one publisher: `readStoredRecord` is its shared record reader. */
export function compilationCodeReader(
  store: Pick<Store, 'get'>,
  readStoredRecord: (key: string) => Promise<unknown>,
): CompilationCode {
  const cached = <T>(read: (codeRelease: CodeReleaseId, record: unknown) => Promise<T>) => {
    const known = new Map<CodeReleaseId, T>();
    return async (codeRelease: CodeReleaseId): Promise<T> => {
      if (!known.has(codeRelease)) {
        // The record through the shared record reader: a site without these files costs no extra request.
        const record = await readStoredRecord(codeReleaseKey(codeRelease));
        known.set(codeRelease, await read(codeRelease, record));
      }
      return known.get(codeRelease) as T;
    };
  };
  const verified = new Map<CodeReleaseId, { sitemap: SitemapSetting | null; languages: LanguageSettings | null }>();
  const siteConfigOf = cached((codeRelease, record) => readCodeSiteConfig(store, codeRelease, record));
  return {
    blocksOf: cached((codeRelease, record) => readCodeBlocks(store, codeRelease, record)),
    templatesOf: cached((codeRelease, record) => readCodeTemplates(store, codeRelease, record)),
    policyOf: async (codeRelease) => policyOnly(await siteConfigOf(codeRelease)),
    externalLinksOf: async (codeRelease) => (await siteConfigOf(codeRelease)).externalLinks,
    redirectsOf: async (codeRelease) => (await siteConfigOf(codeRelease)).redirects ?? [],
    chromeOf: async (codeRelease) => (await siteConfigOf(codeRelease)).chrome,
    languagesOf: async (codeRelease) => {
      const known = verified.get(codeRelease);
      return known === undefined ? ((await siteConfigOf(codeRelease)).languages ?? null) : known.languages;
    },
    sitemapOf: async (codeRelease) => {
      const known = verified.get(codeRelease);
      return known === undefined ? ((await siteConfigOf(codeRelease)).sitemap ?? null) : known.sitemap;
    },
    rememberSettings: ({ id, sitemap = null, languages = null }) => void verified.set(id, { sitemap, languages }),
    referencesOf: cached((codeRelease, record) => readCodeReferences(store, codeRelease, record)),
  };
}
