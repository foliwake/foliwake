// The retention walk of bindings (src/bindings/retention.ts) over the retained channels of a site
// (retained-channels.ts): every release of the committed live chain, the current preview with its evidence, and the
// open operations. Read only: nothing is deleted. A scan that cannot be complete throws (RetentionIncomplete), never
// answers in part: the channels are taken fail-closed, and all of them are read before any binding is walked.
import { type BindingRoots, bindingRoots, type RetainedChannel } from '../bindings/retention.js';
import { ASSET_OBJECTS } from '../catalog/index.js';
import { ENTITY_OBJECTS } from '../collections/entity-objects.js';
import type { Store } from '../store/types.js';
import type { PublishIntent } from './db.js';
import type { ContentEntry } from './records.js';
import { FAIL_CLOSED, retainedChannels } from './retained-channels.js';

export { RetentionIncomplete } from './retained-channels.js';

/** The states of an operation that may still write or commit. */
export const OPEN_STATES = ['requested', 'prepared', 'rebasing', 'commit_pending', 'commit_unknown'] as const;

async function listOf(entries: AsyncIterable<ContentEntry>): Promise<ContentEntry[]> {
  const list: ContentEntry[] = [];
  for await (const entry of entries) list.push(entry);
  return list;
}

/** Every retained channel, read whole and in order before the walk starts. */
async function bindingChannels(store: Pick<Store, 'get'>, open: Iterable<PublishIntent>) {
  const channels: RetainedChannel[] = [];
  for await (const channel of retainedChannels(store, open, FAIL_CLOSED)) {
    channels.push({ entries: await listOf(channel.entries()), evidence: channel.evidence });
  }
  return channels;
}

/** The objects the bindings of a site's retained channels name. `open`: its operations in OPEN_STATES. */
export async function retainedBindingRoots(
  store: Pick<Store, 'get'>,
  open: Iterable<PublishIntent>,
): Promise<BindingRoots> {
  const channels = await bindingChannels(store, open);
  return bindingRoots(store, channels, { entities: ENTITY_OBJECTS, assets: ASSET_OBJECTS });
}
