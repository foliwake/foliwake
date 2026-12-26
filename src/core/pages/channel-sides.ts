// The pages of the preview and of live, with the chrome of the preview's code, as every answer about pages reads them.
// Kept by the releases they come from (view-cache.ts), so each release record is read once.
import { readChrome } from '../../operations/shell-chrome.js';
import type { Store } from '../../store/types.js';
import type { CoreRuntime } from '../runtime.js';
import { type Refs, type Side, readSide } from './release-sides.js';
import { keptOr } from './view-cache.js';

export interface ChannelSides {
  preview: Side | null;
  live: Side | null;
  /** Null without a preview, or when its code cannot be read. */
  chrome: Awaited<ReturnType<typeof readChrome>>;
}

async function readSides(store: Store, refs: Refs): Promise<ChannelSides> {
  const [preview, live] = await Promise.all([
    refs.preview ? readSide(store, 'preview', refs.preview) : null,
    refs.live ? readSide(store, 'live', refs.live) : null,
  ]);
  const chrome = preview ? await readChrome(store, preview.code).catch(() => null) : null;
  return { preview, live, chrome };
}

export function sidesOf(runtime: CoreRuntime, site: string, store: Store, refs: Refs): Promise<ChannelSides> {
  const key = JSON.stringify(['sides', refs.preview, refs.live]);
  return keptOr(runtime, site, key, () => readSides(store, refs));
}
