// Immutable writes of the existing Foliwake storage layout (R3 plan §4 P7).
//
// Each helper writes with putImmutable (create-only; an existing key must already hold the same
// bytes) at today's key, with today's bytes (canonical JSON for records) and content type. They add
// no read, retry or validation of their own and return what was written, so a caller can keep its
// own receipts (src/publish/index.ts binds provenance digests to them).
import type { Digest } from '../canonical.js';
import { canonicalBytes } from '../canonical.js';
import { putImmutable } from '../store/immutable.js';
import type { Store } from '../store/types.js';
import {
  type Channel,
  type CodeReleaseId,
  type CodeReleaseRecord,
  type ContentReleaseId,
  type ContentReleaseRecord,
  type SiteReleaseId,
  type SiteReleaseRecord,
  JSON_TYPE,
  channelPrefix,
  codeReleaseKey,
  contentReleaseKey,
  siteReleaseKey,
} from './records.js';

/** One immutable write: the key, the exact bytes sent, their digest and whether this call created the object. */
export interface ImmutableWrite {
  key: string;
  bytes: Buffer;
  digest: Digest;
  created: boolean;
}

async function write(store: Store, key: string, bytes: Uint8Array, contentType: string): Promise<ImmutableWrite> {
  const { digest, created } = await putImmutable(store, key, bytes, contentType);
  return { key, bytes: Buffer.from(bytes), digest, created };
}

/** [preview/]content-releases/<id>.json, canonical JSON. */
export const putContentRelease = (store: Store, channel: Channel, id: ContentReleaseId, record: ContentReleaseRecord): Promise<ImmutableWrite> =>
  write(store, contentReleaseKey(id, channelPrefix(channel)), canonicalBytes(record), JSON_TYPE);

/** [preview/]site-releases/<id>.json, canonical JSON. */
export const putSiteRelease = (store: Store, channel: Channel, id: SiteReleaseId, record: SiteReleaseRecord): Promise<ImmutableWrite> =>
  write(store, siteReleaseKey(id, channelPrefix(channel)), canonicalBytes(record), JSON_TYPE);

/** code-releases/<id>.json (shared by both channels), canonical JSON. */
export const putCodeRelease = (store: Store, id: CodeReleaseId, record: CodeReleaseRecord): Promise<ImmutableWrite> => write(store, codeReleaseKey(id), canonicalBytes(record), JSON_TYPE);

/** Any other immutable object at its existing key (page bodies, media, Markdown, code files), bytes as given. */
export const putEntryObject = (store: Store, key: string, bytes: Uint8Array, contentType: string): Promise<ImmutableWrite> => write(store, key, bytes, contentType);

/** Any other immutable JSON record at its existing key (code provenance, branch selections), canonical JSON. */
export const putRecordAt = (store: Store, key: string, record: unknown): Promise<ImmutableWrite> => write(store, key, canonicalBytes(record), JSON_TYPE);
