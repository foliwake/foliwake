// The pages of the preview and of live, and the header and footer their code gives them, as every answer about pages
// reads them. Each is kept by the release it comes from (view-cache.ts); a read that fails is not kept.
import { requireChrome } from '../../operations/shell-chrome.js';
import type { Store } from '../../store/types.js';
import type { CoreRuntime } from '../runtime.js';
import { type Refs, type Side, readSide } from './release-sides.js';
import { keptOr } from './view-cache.js';

export type Chrome = Awaited<ReturnType<typeof requireChrome>>;

export interface ChannelSides {
  preview: Side | null;
  live: Side | null;
}

/** A site and its store, as one request reads them. */
export interface SiteReads {
  runtime: CoreRuntime;
  site: string;
  store: Store;
}

export type SiteChannel = keyof ChannelSides;

/** The pages of the site release `release` of a channel; null without one. Rejects when they cannot be read. */
export function sideOf(
  { runtime, site, store }: SiteReads,
  channel: SiteChannel,
  release: string | null,
): Promise<Side | null> {
  if (release === null) return Promise.resolve(null);
  return keptOr(runtime, site, JSON.stringify(['side', channel, release]), () => readSide(store, channel, release));
}

export async function sidesOf(reads: SiteReads, refs: Refs): Promise<ChannelSides> {
  const [preview, live] = await Promise.all([sideOf(reads, 'preview', refs.preview), sideOf(reads, 'live', refs.live)]);
  return { preview, live };
}

/** The header and footer of the code of a side; null when it has none. Rejects when they cannot be read. */
export function chromeOf({ runtime, site, store }: SiteReads, side: Side | null): Promise<Chrome> {
  if (side === null || side.code === null) return Promise.resolve(null);
  const { code } = side;
  return keptOr(runtime, site, JSON.stringify(['chrome', code]), () => requireChrome(store, code));
}
