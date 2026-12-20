// The retained channels of a site, for the retention walk of bindings (src/bindings/retention.ts): every release
// of the committed live chain (the restorable history: a full rollback may go back to any of them), the current
// preview with its evidence, and the operations that are pending, waiting or of unknown outcome: the entries they
// prepared, the release they may commit, and for a migration the reviewed preview it commits from. Read only:
// nothing is deleted. A scan that cannot be complete throws (RetentionIncomplete), never answers in part.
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

/**
 * Thrown when the scan cannot be complete: a record that a reference, a parent or a channel names is not in the
 * store, or the history has a cycle. A collector must then keep everything; it never reads a partial scan as one.
 */
export class RetentionIncomplete extends Error {}

async function json(store: Pick<Store, 'get'>, key: string): Promise<Json | null> {
  const object = await store.get(key);
  return object.status === 'ok' ? (JSON.parse(object.body.toString('utf8')) as Json) : null;
}

/** A record the scan must read: its absence makes the scan incomplete. */
async function required(store: Pick<Store, 'get'>, key: string, why: string): Promise<Json> {
  const record = await json(store, key);
  if (record === null) throw new RetentionIncomplete(`${key} (${why}) is not in the store`);
  return record;
}

async function entriesOf(store: Pick<Store, 'get'>, siteRelease: Json, prefix: KeyPrefix) {
  const key = contentReleaseKey(siteRelease.content_release as never, prefix);
  const cr = await required(store, key, 'the content release of a retained site release');
  return Object.values(cr.entries as Record<string, ContentEntry>);
}

/** A site release of a channel and its entries; `evidence`: a preview release, whose evidence is kept with it. */
async function releaseChannel(store: Pick<Store, 'get'>, id: string, prefix: KeyPrefix, why: string) {
  const sr = await required(store, siteReleaseKey(id as SiteReleaseId, prefix), why);
  const entries = await entriesOf(store, sr, prefix);
  return { sr, channel: prefix === PREVIEW_PREFIX ? { entries, evidence: id } : { entries } };
}

/** Every release of the committed live chain, newest first; a missing release or a cycle stops the scan. */
async function liveChain(store: Pick<Store, 'get'>): Promise<RetainedChannel[]> {
  const channels: RetainedChannel[] = [];
  const ref = await json(store, LIVE_KEY);
  const seen = new Set<string>();
  for (let id = (ref?.site_release as string | undefined) ?? null; id !== null;) {
    if (seen.has(id)) throw new RetentionIncomplete(`the live history has a cycle at ${id}`);
    seen.add(id);
    const { sr, channel } = await releaseChannel(store, id, '', 'a release of the live history');
    channels.push(channel);
    id = (sr.parent as string | null) ?? null;
  }
  return channels;
}

/** States in which an operation has written its target: from then on the target must be in the store. */
const TARGET_WRITTEN = new Set(['prepared', 'commit_pending', 'commit_unknown']);

/**
 * The release an open operation may still commit. Before its target is written (`requested`, `rebasing`), its site
 * release may be absent: then the content release it has written already, if any, is walked directly (a selected
 * preview's target holds entries kept from the base preview, which its prepared entries do not name). From
 * `prepared` on, the target and its content release must be there, or the scan is incomplete.
 */
async function openTarget(store: Pick<Store, 'get'>, intent: PublishIntent): Promise<RetainedChannel[]> {
  const target = intent.target!;
  const prefix: KeyPrefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
  const evidence = prefix === PREVIEW_PREFIX ? { evidence: target.site_release } : {};
  if ((await json(store, siteReleaseKey(target.site_release, prefix))) !== null || TARGET_WRITTEN.has(intent.state)) {
    return [(await releaseChannel(store, target.site_release, prefix, 'the target of an open operation')).channel];
  }
  const written = await json(store, contentReleaseKey(target.content_release, prefix));
  if (written === null) return [];
  return [{ entries: Object.values(written.entries as Record<string, ContentEntry>), ...evidence }];
}

/**
 * An open operation: the entries it prepared, the release it may commit, and for a migration the reviewed preview
 * it commits from, which stays retained even when another preview has replaced it.
 */
async function openOperation(store: Pick<Store, 'get'>, intent: PublishIntent): Promise<RetainedChannel[]> {
  const channels: RetainedChannel[] = [{ entries: (intent.snapshot ?? []).map((item) => item.entry) }];
  if (intent.target?.site_release) channels.push(...(await openTarget(store, intent)));
  const reviewed = intent.migration?.preview ?? null;
  if (reviewed !== null) {
    channels.push((await releaseChannel(store, reviewed, PREVIEW_PREFIX, 'the preview a migration commits')).channel);
  }
  return channels;
}

/** The objects the bindings of a site's retained channels name. `open`: its operations in OPEN_STATES. */
export async function retainedBindingRoots(
  store: Pick<Store, 'get'>,
  open: Iterable<PublishIntent>,
): Promise<BindingRoots> {
  const channels = await liveChain(store);
  const preview = await json(store, PREVIEW_KEY);
  if (typeof preview?.site_release === 'string') {
    channels.push((await releaseChannel(store, preview.site_release, PREVIEW_PREFIX, 'the current preview')).channel);
  }
  for (const intent of open) channels.push(...(await openOperation(store, intent)));
  return bindingRoots(store, channels, { entities: ENTITY_OBJECTS });
}
