// Public lookup lives outside page delivery. Only the publisher and author preview use the Preview reader.
import { KEY, type Projected } from '@foliwake/tabular-core';
import type { Store } from '../store/types.js';
import { buildPublicRelease, type CollectionPreviewInput, indexedProjection, rowId } from './release-projection.js';
import {
  COLLECTION_NAME,
  type CollectionChannel,
  CollectionLookupError,
  type CollectionReleaseId,
  isScope,
  LOOKUP_LANGUAGE,
  LOOKUP_RELEASE,
  objectOf,
  type PublicVersion,
  releaseStorage,
  type ReleasedCollections,
} from './release-storage.js';

export { CollectionLookupError } from './release-storage.js';
export type { CollectionPreviewInput } from './release-projection.js';
export type { CollectionReleaseId, PublicVersion } from './release-storage.js';

const MAX_KEYS = 100;
const REQUEST_BYTES = 16 * 1024;
const RESPONSE_BYTES = 2 * 1024 * 1024;
const LOOKUP_PATH = '/v1/collections/lookup';

export interface SiteCollectionStore {
  store: Store;
  site: string;
}
export interface CollectionLookup {
  collection: string;
  scope?: string;
  keys: readonly string[];
  language?: string;
}

export interface CollectionLookupResult {
  release: CollectionReleaseId;
  version: PublicVersion;
  found: Array<{ key: string; fields: Projected } | null>;
}

function lookupOf(input: unknown) {
  if (
    !objectOf(input) ||
    Object.keys(input).some((field) => !['collection', 'scope', 'keys', 'language'].includes(field))
  ) {
    throw new CollectionLookupError('invalid', 'Invalid collection lookup request.');
  }
  const { collection, scope = '', keys, language } = input;
  if (
    typeof collection !== 'string' ||
    !COLLECTION_NAME.test(collection) ||
    !isScope(scope) ||
    !Array.isArray(keys) ||
    keys.length < 1 ||
    keys.length > MAX_KEYS ||
    !keys.every((key) => typeof key === 'string' && KEY.test(key)) ||
    (language !== undefined && (typeof language !== 'string' || !LOOKUP_LANGUAGE.test(language)))
  ) {
    throw new CollectionLookupError('invalid', 'Invalid collection, language, scope, or keys.');
  }
  return { collection, scope, keys: keys as string[], language };
}

function reader({ store, site }: SiteCollectionStore, channel: CollectionChannel) {
  const storage = releaseStorage(store, site);
  return {
    async pin(options: { release?: string; signal?: AbortSignal } = {}) {
      if (Object.hasOwn(options, 'channel'))
        throw new CollectionLookupError('invalid', 'Channel is assigned by the reader.');
      const { release, record } = await storage.pin(channel, options.release, options.signal);
      return {
        release,
        async read(input: CollectionLookup, signal?: AbortSignal): Promise<CollectionLookupResult> {
          const { collection, scope, keys, language } = lookupOf(input);
          const projection = Object.hasOwn(record.collections, collection) ? record.collections[collection] : undefined;
          if (!projection) throw new CollectionLookupError('missing', 'Collection has no published lookup projection.');
          const locale = language ?? projection.defaultLanguage;
          if (!Object.hasOwn(projection.artifacts, locale) || projection.scoped !== (scope !== '')) {
            throw new CollectionLookupError('invalid', 'This collection does not accept that language or scope.');
          }
          const artifact = projection.artifacts[locale]!;
          const indexed = indexedProjection(await storage.loadArtifact(artifact, signal), projection);
          const found = keys.map((key) => {
            const fields = indexed.get(rowId(scope, key));
            return fields === undefined ? null : { key, fields };
          });
          return { release, version: projection.version, found };
        },
      };
    },
  };
}

/** Reader for published public fields. No channel argument can select a preview. */
export const createCollectionReleaseReader = (options: SiteCollectionStore) => reader(options, 'live');

/** Trusted authoring integration only. The HTTP lookup below never constructs this reader. */
export const createCollectionPreviewReader = (options: SiteCollectionStore) => reader(options, 'preview');

/** Derives and previews collections, publishes a reviewed preview, and rolls back a committed Live release. */
export function createCollectionReleasePublisher({ store, site }: SiteCollectionStore) {
  const storage = releaseStorage(store, site);
  const requireExpectedLive = (expected: string | null | undefined, live: string | null) => {
    if (expected !== undefined && expected !== null && !LOOKUP_RELEASE.test(expected)) {
      throw new CollectionLookupError('invalid', 'Invalid expected collection release ID.');
    }
    if (expected !== undefined && expected !== live) {
      throw new CollectionLookupError('conflict', 'Live collection release has changed.');
    }
  };
  async function verify(collections: ReleasedCollections) {
    for (const collection of Object.values(collections)) {
      for (const artifact of Object.values(collection.artifacts)) {
        indexedProjection(await storage.loadArtifact(artifact), collection);
      }
    }
  }
  return {
    async preview(input: CollectionPreviewInput) {
      const base = await storage.head('preview');
      const collections = await buildPublicRelease(storage, input);
      return storage.commit('preview', base, collections);
    },
    async publish({ preview, expectedLive }: { preview: string; expectedLive?: string | null }) {
      if (!LOOKUP_RELEASE.test(preview))
        throw new CollectionLookupError('invalid', 'A reviewed Preview release is required.');
      const [selected, base] = await Promise.all([storage.pin('preview'), storage.head('live')]);
      if (selected.release !== preview)
        throw new CollectionLookupError('conflict', 'Review the current collection preview before publishing.');
      requireExpectedLive(expectedLive, base?.value.release ?? null);
      const { collections } = selected.record;
      await verify(collections);
      return storage.commit('live', base, collections, { reviewed: selected.release });
    },
    async rollback({ release, expectedLive }: { release: string; expectedLive?: string | null }) {
      const base = await storage.head('live');
      requireExpectedLive(expectedLive, base?.value.release ?? null);
      const target = await storage.pin('live', release);
      const { collections } = target.record;
      await verify(collections);
      return storage.commit('live', base, collections, { rollbackTo: target.release });
    },
  };
}

async function lookupBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new CollectionLookupError('invalid', 'Expected a JSON lookup request.');
  try {
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > REQUEST_BYTES) throw new CollectionLookupError('limit', 'Collection lookup request is too large.');
      parts.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, bytes)));
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof CollectionLookupError) throw error;
    throw new CollectionLookupError('invalid', 'Expected a JSON lookup request.');
  } finally {
    reader.releaseLock();
  }
}

function reply(body: unknown, status: number, extra?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

/** Live-only endpoint for an application's trusted backend to mount. Authentication belongs to that backend. */
export function createLiveCollectionLookup(options: SiteCollectionStore) {
  const live = createCollectionReleaseReader(options);
  return async function fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== LOOKUP_PATH) return reply({ error: 'not_found' }, 404);
    if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return reply({ error: 'invalid_request' }, 415);
    }
    try {
      const input = await lookupBody(request);
      if (!objectOf(input)) return reply({ error: 'invalid_request' }, 400);
      const { release, ...rest } = input;
      if (release !== undefined && typeof release !== 'string') return reply({ error: 'invalid_request' }, 400);
      lookupOf(rest);
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
      const pinned = await live.pin({ release, signal });
      const result = await pinned.read(rest as unknown as CollectionLookup, signal);
      if (Buffer.byteLength(JSON.stringify(result)) > RESPONSE_BYTES) return reply({ error: 'lookup_limit' }, 413);
      return reply(result, 200);
    } catch (error) {
      if (error instanceof CollectionLookupError) {
        if (error.code === 'invalid') return reply({ error: 'invalid_request' }, 400);
        if (error.code === 'missing') return reply({ error: 'not_found' }, 404);
        if (error.code === 'limit') return reply({ error: 'lookup_limit' }, 413);
      }
      return reply({ error: 'unavailable' }, 503);
    }
  };
}
