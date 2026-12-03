// One page as `authors.locate` answers it (locate-run.ts finds which): where it is in preview and live, the
// document that feeds it, its addresses, and what the caller may do on its site. Pure: no I/O.
import { entryDigest, findEntry } from '../../publish/records.js';
import { asLiveEntry } from '../../publish/preview-entries.js';
import type { Site } from '../../sites/config.js';
import type { SnapshotItem } from '../../sources/snapshots.js';
import { viewPath } from './paths.js';
import type { ChannelHead, SiteHeads } from './heads.js';
import type { SourceNow } from './locate-now.js';
import { type PageLocation, SOURCE_KINDS } from './locate-schema.js';

/** The source item that feeds a page: its source's ID and plugin, and the item of its selected snapshot. */
export interface FeedingItem {
  source: { id: string; plugin: string };
  item: SnapshotItem;
}

type SourceKind = (typeof SOURCE_KINDS)[number];

const DOC_MIME = 'application/vnd.google-apps.document';

/**
 * Whether an item of a Google Drive folder is a Google Docs document (its page file is `….md` too): what the
 * source says now, else the type its sync recorded, else its revision (a document's is its Drive version).
 */
function isGoogleDoc(item: SnapshotItem, now: SourceNow | null): boolean {
  if (now !== null) return now.viewable;
  const recorded = item.observed?.drive_mime;
  if (recorded) return recorded === DOC_MIME;
  return item.revision?.startsWith('version:') === true;
}

/** A Google Drive folder holds Google Docs documents and Markdown files; only a document has a view. */
function kindOf(plugin: string, item: SnapshotItem, now: SourceNow | null): SourceKind {
  if (plugin === 'google-drive-markdown') return isGoogleDoc(item, now) ? 'google-docs' : 'drive-markdown';
  if (plugin === 'google-docs') return 'google-docs';
  if (plugin === 'git-markdown') return 'git';
  return plugin === 'drupal' ? 'drupal' : 'other';
}

const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

function editUrlOf(kind: SourceKind, nativeId: string): string | null {
  if (!DRIVE_ID.test(nativeId)) return null;
  if (kind === 'google-docs') return `https://docs.google.com/document/d/${nativeId}/edit`;
  return kind === 'drive-markdown' ? `https://drive.google.com/file/d/${nativeId}/view` : null;
}

/** The origin of a configured address, or null when there is none (`-`, unset, not a URL). */
export function originOf(address: string | null | undefined): string | null {
  if (!address) return null;
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

const at = (origin: string | null, path: string | null): string | null => (origin && path ? `${origin}${path}` : null);

function channelState(head: ChannelHead | null, pageId: string) {
  const found = head ? findEntry(head.content, pageId) : null;
  return found && head ? { found, state: { release: head.release, generation: head.generation, at: head.at } } : null;
}

/** Whether the source now holds another revision than its last sync read. */
function editedSinceSync(feeding: FeedingItem | null, now: SourceNow | null): boolean {
  if (feeding === null || now === null || now.revision === null) return false;
  return now.revision !== feeding.item.revision;
}

function differsOf(heads: SiteHeads, pageId: string, feeding: FeedingItem | null, now: SourceNow | null) {
  const preview = heads.preview ? findEntry(heads.preview.content, pageId) : null;
  if (editedSinceSync(feeding, now)) return 'source';
  if (feeding && feeding.item.digest !== preview?.entry.source_digest) return 'source';
  if (!preview) return 'none';
  const live = heads.live ? findEntry(heads.live.content, pageId) : null;
  if (!live || live.path !== preview.path) return 'preview';
  const previewDigest = entryDigest(asLiveEntry(preview.entry), heads.preview!.content.html_contract);
  return previewDigest === entryDigest(live.entry, heads.live!.content.html_contract) ? 'none' : 'preview';
}

export interface PageFacts {
  settings: Site;
  org: string;
  heads: SiteHeads;
  pageId: string;
  feeding: FeedingItem | null;
  /** What the source says of the document now; null: not asked, or no answer (the last sync's then). */
  now: SourceNow | null;
  access: PageLocation['access'];
}

function sourceOf(feeding: FeedingItem | null, now: SourceNow | null) {
  if (feeding === null) return null;
  const kind = kindOf(feeding.source.plugin, feeding.item, now);
  return { id: feeding.source.id, plugin: feeding.source.plugin, kind, document: feeding.item.native_id };
}

/** The page's answer. */
export function pageLocation({ settings, org, heads, pageId, feeding, now, access }: PageFacts): PageLocation {
  const preview = channelState(heads.preview, pageId);
  const live = channelState(heads.live, pageId);
  const path = preview?.found.path ?? live?.found.path ?? feeding?.item.path ?? null;
  const title = (preview ?? live)?.found.entry.metadata.title ?? null;
  const source = sourceOf(feeding, now);
  const previewOrigin = originOf(settings.previewUrl);
  const viewable = source?.kind === 'google-docs' && source.plugin === 'google-drive-markdown';
  return {
    site: settings.id,
    org,
    source,
    page: { id: pageId, path, title },
    editUrl: source ? editUrlOf(source.kind, source.document) : null,
    previewUrl: at(previewOrigin, path),
    liveUrl: at(originOf(settings.liveUrl), path),
    viewUrl: viewable && source ? at(previewOrigin, viewPath(source.document)) : null,
    preview: preview?.state ?? null,
    live: live?.state ?? null,
    heads: { preview: heads.preview?.release ?? null, live: heads.live?.release ?? null },
    differs: differsOf(heads, pageId, feeding, now),
    sourceChecked: now !== null,
    access,
    problems: preview?.found.entry.metadata.problems ?? [],
  };
}
