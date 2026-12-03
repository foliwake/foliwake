// The pages of the release a channel points at. The records are trusted, as
// everywhere (see TrustedRecords in src/publish/records.ts).
import { type Channel, type SiteRefRecord, trustRecord } from '../publish/records.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

/** A page of the release a channel points at. */
export interface ChannelEntry {
  path: string;
  sourceDigest: string;
}

async function readJson(store: Pick<Store, 'get'>, key: string): Promise<unknown> {
  const result = await store.get(key);
  if (result.status !== 'ok') return null;
  return JSON.parse(result.body.toString('utf8'));
}

/** Entries by page ID, or null when the channel has no release yet. */
export async function channelEntries(store: Pick<Store, 'get'>, channel: Channel): Promise<{ ref: SiteRefRecord; entries: Map<string, ChannelEntry> } | null> {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const found = await readJson(store, `refs/${channel}.json`);
  if (!found) return null;
  const ref = trustRecord('site-ref', found);
  const sr = await readJson(store, `${prefix}site-releases/${ref.site_release}.json`);
  const cr = sr ? await readJson(store, `${prefix}content-releases/${trustRecord('site-release', sr).content_release}.json`) : sr;
  if (!cr) throw new StoreError('unavailable', `release records for ${channel} are unreadable`);
  const entries = new Map<string, ChannelEntry>();
  for (const [pagePath, entry] of Object.entries(trustRecord('content-release', cr).entries)) {
    entries.set(entry.page_id, { path: pagePath, sourceDigest: entry.source_digest });
  }
  return { ref, entries };
}
