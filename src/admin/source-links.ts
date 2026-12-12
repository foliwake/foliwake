// `GET /api/sites/:id/pages/:pageId/source-link` (admin redesign, gap map C2,
// §3.1b): where an author edits a page, derived only from provider identity
// the engine already holds — the current preview's snapshot manifest item for
// the page (or, failing that, the page's identity binding) — plus the
// source's configured settings, re-validated here. Reads local state and the
// bucket's preview ref only; never contacts a source or upstream.
//
// Supported (the bundled plugin IDs only):
//   google-docs   https://docs.google.com/document/d/<id>/edit (the tab is dropped)
//   git-markdown  github.com / gitlab.com: <repo>/blob/<commit>/<subfolder>/<document>
//                 (GitLab: <repo>/-/blob/…); self-hosted hosts get no link
//   drupal        <baseUrl>[/<drupalPrefix>]/node/<nid>/edit, only when the
//                 document is `<langcode>/node-<nid>.md` (a plugin convention;
//                 plugins/drupal/src/lib/read-article.ts) — list pages get no link
// Everything else (local-markdown, community plugins) gets no link. Every URL
// is checked on output: https (http only for an http Drupal base), no
// credentials, no query or fragment. No link is ever guessed: `url` is null
// with a reason instead.
import { assertCredentials, type Site } from '../sites/config.js';
import { readIdentityFile } from '../sources/identity.js';
import { isSnapshotId, readManifest } from '../sources/snapshots.js';
import { StoreError } from '../store/errors.js';
import { abortableStore, describeFailure } from './checks.js';
import { isObject } from './config-file.js';
import { ApiError } from './errors.js';
import { channel, recordedPreview } from './release.js';

export type SourceLinkReason = 'unsupported-provider' | 'no-identity' | 'list-page' | 'self-hosted-git' | 'invalid';

export interface SourceLink {
  pageId: string;
  url: string | null;
  /** Where the link points: google-docs, github, gitlab, drupal; another plugin's ID when unsupported; null when the page's source is unknown. */
  provider: string | null;
  reason: SourceLinkReason | null;
}

/** What the engine recorded about a page's upstream item. */
export interface PageIdentity {
  nativeId: string | null;
  /** Source-relative document path (snapshot manifest). */
  document: string | null;
  /** Immutable revision (the pinned commit for Git). */
  revision: string | null;
}

type Built = { url: string | null; provider: string | null; reason: SourceLinkReason | null };
const none = (provider: string | null, reason: SourceLinkReason): Built => ({ url: null, provider, reason });

const CONTROL = /[\u0000-\u001f\u007f]/;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
/** The connector's tab ID rule (plugins/google-docs/src/settings-schema.ts TAB_ID). */
const TAB_ID = /^[A-Za-z0-9._-]{1,128}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;
const DRUPAL_DOCUMENT = /^([a-z0-9-]+)\/node-([1-9][0-9]{0,11})\.md$/;
const DRUPAL_LIST = /^[a-z0-9-]+\/list\.md$/;
const DRUPAL_PREFIX = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*)?$/;

/**
 * The URL as served, or null: parsable, https (http only when allowed), no
 * user name or password; any query or fragment is removed.
 */
export function safeLink(raw: string, { allowHttp = false }: { allowHttp?: boolean } = {}): string | null {
  if (CONTROL.test(raw) || /\s/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) return null;
  if (url.username !== '' || url.password !== '' || url.hostname === '') return null;
  url.search = '';
  url.hash = '';
  return url.href;
}

/** A relative posix path without empty, '.' or '..' segments, backslashes or control characters. */
function safeRelative(value: string): boolean {
  if (value === '' || Buffer.byteLength(value) > 1000 || CONTROL.test(value) || value.includes('\\') || value.startsWith('/')) return false;
  return value.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

const encodePath = (value: string): string => value.split('/').map(encodeURIComponent).join('/');

/**
 * Google Docs: the document of `documentId[#tabId]`, opened at its tab when the
 * page is mapped to one (`?tab=<tabId>`). The tab is validated with the
 * connector's own rule (plugins/google-docs/src/settings-schema.ts TAB_ID); it is a
 * tab selector, never a credential. Any other query or fragment is never added.
 */
export function googleDocsLink(identity: Pick<PageIdentity, 'nativeId'>): Built {
  if (!identity.nativeId) return none('google-docs', 'no-identity');
  const hash = identity.nativeId.indexOf('#');
  const documentId = hash === -1 ? identity.nativeId : identity.nativeId.slice(0, hash);
  const tabId = hash === -1 ? '' : identity.nativeId.slice(hash + 1);
  if (!DRIVE_ID.test(documentId)) return none('google-docs', 'invalid');
  if (tabId !== '' && !TAB_ID.test(tabId)) return none('google-docs', 'invalid');
  const url = safeLink(`https://docs.google.com/document/d/${documentId}/edit`);
  if (!url) return none('google-docs', 'invalid');
  if (tabId === '') return { url, provider: 'google-docs', reason: null };
  const withTab = new URL(url);
  withTab.searchParams.set('tab', tabId);
  return { url: withTab.href, provider: 'google-docs', reason: null };
}

/**
 * The validated repository of git-markdown settings (the plugin's own rules,
 * plugins/git-markdown/src/lib/settings.ts): host, canonical address and path segments.
 */
function gitRepository(settings: Readonly<Record<string, unknown>>): { host: string; base: string; segments: string[] } | null {
  const repository = settings.repository;
  if (typeof repository !== 'string' || repository === '' || CONTROL.test(repository) || /\s/.test(repository)) return null;
  if (repository.includes('?') || repository.includes('#') || repository.includes('%')) return null;
  let url: URL;
  try {
    url = new URL(repository);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hostname === '') return null;
  const pathname = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  const segments = pathname.split('/');
  if (pathname === '' || segments.some((s) => s === '.' || s === '..' || !REPO_SEGMENT.test(s))) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return { host, base: `https://${host}${url.port ? `:${url.port}` : ''}/${segments.join('/')}`, segments };
}

/** Git Markdown on github.com / gitlab.com: the file at the pinned commit. */
export function gitMarkdownLink(settings: Readonly<Record<string, unknown>>, identity: Pick<PageIdentity, 'document' | 'revision'>): Built {
  const repo = gitRepository(settings);
  if (!repo) return none('git-markdown', 'invalid');
  const requested = settings.provider === undefined ? 'auto' : settings.provider;
  if (requested !== 'auto' && requested !== 'github' && requested !== 'gitlab') return none('git-markdown', 'invalid');
  let provider: 'github' | 'gitlab';
  if (repo.host === 'github.com' && requested !== 'gitlab') provider = 'github';
  else if (repo.host === 'gitlab.com' && requested !== 'github') provider = 'gitlab';
  else if (repo.host === 'github.com' || repo.host === 'gitlab.com') return none('git-markdown', 'invalid');
  else return none(requested === 'gitlab' ? 'gitlab' : 'git-markdown', 'self-hosted-git');
  // A non-default port on github.com/gitlab.com is not the public service.
  if (repo.base !== `https://${repo.host}/${repo.segments.join('/')}`) return none(provider, 'invalid');
  if (provider === 'github' ? repo.segments.length !== 2 : repo.segments.length < 2) return none(provider, 'invalid');
  const rawSubfolder = settings.subfolder === undefined ? '' : settings.subfolder;
  if (typeof rawSubfolder !== 'string') return none(provider, 'invalid');
  const subfolder = rawSubfolder.endsWith('/') ? rawSubfolder.slice(0, -1) : rawSubfolder;
  if (subfolder !== '' && !safeRelative(subfolder)) return none(provider, 'invalid');
  if (!identity.document || !identity.revision) return none(provider, 'no-identity');
  if (!COMMIT.test(identity.revision) || !safeRelative(identity.document)) return none(provider, 'invalid');
  const file = encodePath(subfolder === '' ? identity.document : `${subfolder}/${identity.document}`);
  const url = safeLink(`${repo.base}${provider === 'gitlab' ? '/-' : ''}/blob/${identity.revision}/${file}`);
  return url ? { url, provider, reason: null } : none(provider, 'invalid');
}

/** The validated Drupal base URL (plugins/drupal/src/lib/settings.ts parseBaseUrl), without a trailing slash. */
function drupalBase(value: unknown): { base: string; http: boolean } | null {
  if (typeof value !== 'string' || CONTROL.test(value) || /\s/.test(value) || value.includes('?') || value.includes('#') || value.includes('%')) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' || url.hostname === '') return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname !== '' && !/^(\/[A-Za-z0-9._~-]+)+$/.test(pathname)) return null;
  return { base: `${url.protocol}//${url.host}${pathname}`, http: url.protocol === 'http:' };
}

/** Drupal: the node's edit form, for `<langcode>/node-<nid>.md` documents only. */
export function drupalLink(settings: Readonly<Record<string, unknown>>, identity: Pick<PageIdentity, 'nativeId' | 'document'>): Built {
  const base = drupalBase(settings.baseUrl);
  if (!base) return none('drupal', 'invalid');
  if ((identity.nativeId && /^list:/.test(identity.nativeId)) || (identity.document && DRUPAL_LIST.test(identity.document))) return none('drupal', 'list-page');
  if (!identity.document) return none('drupal', 'no-identity');
  const match = DRUPAL_DOCUMENT.exec(identity.document);
  if (!match) return none('drupal', 'invalid');
  const [, langcode, nid] = match;
  const languages = Array.isArray(settings.languages) ? settings.languages : [];
  const language = languages.find((l): l is Record<string, unknown> => isObject(l) && l.langcode === langcode);
  if (!language) return none('drupal', 'invalid');
  const prefix = language.drupalPrefix === undefined ? langcode : language.drupalPrefix;
  if (typeof prefix !== 'string' || !DRUPAL_PREFIX.test(prefix)) return none('drupal', 'invalid');
  const url = safeLink(`${base.base}${prefix ? `/${prefix}` : ''}/node/${nid}/edit`, { allowHttp: base.http });
  return url ? { url, provider: 'drupal', reason: null } : none('drupal', 'invalid');
}

/** The link for a page of a source with `plugin` and `settings`. */
export function sourceLinkFor(source: { plugin: string; settings: Readonly<Record<string, unknown>> }, identity: PageIdentity): Built {
  if (source.plugin === 'google-docs') return googleDocsLink(identity);
  if (source.plugin === 'git-markdown') return gitMarkdownLink(source.settings, identity);
  if (source.plugin === 'drupal') return drupalLink(source.settings, identity);
  return none(source.plugin, 'unsupported-provider');
}

/** C2: the original-source link of a page of the current preview (or a live page bound to a source). */
export async function pageSourceLink(site: Site, pageId: string, { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number }): Promise<SourceLink> {
  const identityState = await readIdentityFile(site.dbPath, site.id).catch(() => null);
  const binding = identityState?.bindings.find((b) => b.page_id === pageId) ?? null;
  // The current preview's recorded source inputs (the snapshots it was built from).
  if (site.missingCredentials.length) throw new ApiError(422, 'CREDENTIALS_MISSING', `Credential variable(s) ${site.missingCredentials.join(', ')} not set on the server; the bucket was not read.`);
  assertCredentials({ file: '' }, site);
  let previewRelease: string | null;
  try {
    previewRelease = (await channel(abortableStore(site.store, signal, timeoutMs), 'preview'))?.release ?? null;
  } catch (error) {
    if (signal.aborted) throw new ApiError(503, 'STORE_UNAVAILABLE', `The bucket did not answer within ${timeoutMs} ms; the reads were stopped.`);
    if (error instanceof StoreError) throw new ApiError(503, 'STORE_UNAVAILABLE', describeFailure(error));
    throw new ApiError(500, 'INTEGRITY', describeFailure(error));
  }
  const inputs = previewRelease ? ((await recordedPreview(site.dbPath, previewRelease).catch(() => null))?.inputs ?? null) : null;

  let sourceId = binding?.source ?? null;
  let identity: PageIdentity = { nativeId: binding?.native_id ?? null, document: null, revision: null };
  for (const [id, input] of Object.entries(inputs ?? {})) {
    if (sourceId !== null && id !== sourceId) continue;
    if (!site.sources.some((s) => s.id === id) || !isSnapshotId(input.snapshot)) continue;
    const manifest = await readManifest(site, id, input.snapshot).catch(() => null);
    const item = manifest?.items.find((i) => i.page_id === pageId);
    if (!manifest || !item) continue;
    sourceId = id;
    identity = { nativeId: item.native_id, document: item.document, revision: item.revision ?? manifest.revision };
    break;
  }
  if (sourceId === null && site.sources.length === 1) sourceId = site.sources[0]?.id ?? null;
  const source = site.sources.find((s) => s.id === sourceId);
  if (!source) return { pageId, url: null, provider: null, reason: 'no-identity' };
  return { pageId, ...sourceLinkFor(source, identity) };
}
