// The retained channels of a site, for the retention walk of bindings (src/bindings/retention.ts): every release
// of the committed live chain (the restorable history: a full rollback may go back to any of them), the current
// preview with its evidence, and the operations that are pending, waiting or of unknown outcome, with the entries
// they prepared and the evidence of the preview release they may commit. Read only: nothing is deleted.
import { type BindingRoots, bindingRoots, type RetainedChannel } from '../bindings/retention.js';
import { ENTITY_OBJECTS } from '../collections/entity-objects.js';
import type { Store } from '../store/types.js';
import type { PublishIntent } from './db.js';
import {
  type ContentEntry,
  type KeyPrefix,
  type SiteReleaseId,
  LIVE_KEY,
  PREVIEW_KEY,
  PREVIEW_PREFIX,
  contentReleaseKey,
  siteReleaseKey,
} from './records.js';

/** The states of an operation that may still write or commit. */
export const OPEN_STATES = ['requested', 'prepared', 'rebasing', 'commit_pending', 'commit_unknown'] as const;

type Json = Record<string, unknown>;

async function json(store: Pick<Store, 'get'>, key: string): Promise<Json | null> {
  const object = await store.get(key);
  return object.status === 'ok' ? (JSON.parse(object.body.toString('utf8')) as Json) : null;
}

async function entriesOf(store: Pick<Store, 'get'>, siteRelease: Json, prefix: KeyPrefix) {
  const cr = await json(store, contentReleaseKey(siteRelease.content_release as never, prefix));
  return Object.values((cr?.entries ?? {}) as Record<string, ContentEntry>);
}

/** Every release of the committed live chain, newest first. */
async function liveChain(store: Pick<Store, 'get'>): Promise<RetainedChannel[]> {
  const channels: RetainedChannel[] = [];
  const ref = await json(store, LIVE_KEY);
  let id = (ref?.site_release as SiteReleaseId | undefined) ?? null;
  for (const seen = new Set<string>(); id !== null && !seen.has(id);) {
    seen.add(id);
    const sr = await json(store, siteReleaseKey(id));
    if (sr === null) break;
    channels.push({ entries: await entriesOf(store, sr, '') });
    id = (sr.parent as SiteReleaseId | null) ?? null;
  }
  return channels;
}

/** A preview site release with its evidence; nothing when it is not written (yet). */
async function previewRelease(store: Pick<Store, 'get'>, id: string): Promise<RetainedChannel[]> {
  const sr = await json(store, siteReleaseKey(id as SiteReleaseId, PREVIEW_PREFIX));
  const entries = sr === null ? [] : await entriesOf(store, sr, PREVIEW_PREFIX);
  return [{ entries, evidence: id }];
}

/** An open operation: the entries it prepared, and the preview release it may commit. */
async function openOperation(store: Pick<Store, 'get'>, intent: PublishIntent): Promise<RetainedChannel[]> {
  const channels: RetainedChannel[] = [{ entries: (intent.snapshot ?? []).map((item) => item.entry) }];
  const target = intent.target?.site_release ?? null;
  if (intent.channel === 'preview' && target !== null) channels.push(...(await previewRelease(store, target)));
  return channels;
}

/** The objects the bindings of a site's retained channels name. `open`: its operations in OPEN_STATES. */
export async function retainedBindingRoots(
  store: Pick<Store, 'get'>,
  open: Iterable<PublishIntent>,
): Promise<BindingRoots> {
  const channels = await liveChain(store);
  const preview = await json(store, PREVIEW_KEY);
  if (typeof preview?.site_release === 'string') channels.push(...(await previewRelease(store, preview.site_release)));
  for (const intent of open) channels.push(...(await openOperation(store, intent)));
  return bindingRoots(store, channels, { entities: ENTITY_OBJECTS });
}
