// A view of a store under a key prefix (e.g. one run inside a shared test
// bucket). Tokens, outcomes and errors pass through unchanged.
import {
  type BoundedReadOptions,
  type MultipartStore,
  type Store,
  type StreamPutOptions,
  hasMultipart,
} from './types.js';

type StreamOptions = { range?: string };

export interface PrefixedStore extends Store {
  readonly prefix: string;
}

function streamUnder(prefix: string, store: Store, getStream: NonNullable<Store['getStream']>) {
  return (key: string, options?: StreamOptions) => getStream.call(store, prefix + key, options);
}

function streamedPutUnder(prefix: string, store: Store, putStream: NonNullable<Store['putStreamCreateOnly']>) {
  return (key: string, body: ReadableStream<Uint8Array>, options: StreamPutOptions) =>
    putStream.call(store, prefix + key, body, options);
}

function boundedUnder(prefix: string, store: Store, bounded: NonNullable<Store['readBounded']>) {
  return (key: string, maxBytes: number, options?: BoundedReadOptions) =>
    bounded.call(store, prefix + key, maxBytes, options);
}

// The multipart members of `store`, under the prefix; none when it has none.
function multipartUnder(prefix: string, store: Store): Partial<MultipartStore> {
  if (!hasMultipart(store)) return {};
  return {
    createMultipart: (key, options) => store.createMultipart(prefix + key, options),
    putPart: (key, id, n, body, options) => store.putPart(prefix + key, id, n, body, options),
    completeMultipartCreateOnly: (key, id, parts) => store.completeMultipartCreateOnly(prefix + key, id, parts),
    abortMultipart: (key, id) => store.abortMultipart(prefix + key, id),
    multipartCreateOnly: () => store.multipartCreateOnly(),
  };
}

/** The store and prefix of each view this module made: one place in a store, whatever handle names it. */
const views = new WeakMap<Store, { base: Store; prefix: string }>();

/** The store a view was made over and its prefix; null for a store that is no view of this module. */
export function prefixedPlace(store: Store): { base: Store; prefix: string } | null {
  return views.get(store) ?? null;
}

export function createPrefixedStore(store: Store, prefix: string): PrefixedStore {
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/$/.test(prefix) || /(^|\/)\.\.?\//.test(prefix)) {
    throw new TypeError(`Invalid store prefix ${JSON.stringify(prefix)}; use segments like "runs/abc/", no . or ..`);
  }
  const conditional = store.getIfNoneMatch;
  const head = store.head;
  const getStream = store.getStream;
  const held = store.heldByStream;
  const bounded = store.readBounded;
  const putStream = store.putStreamCreateOnly;
  const throttleDelay = store.throttleDelay;
  const view: PrefixedStore = {
    kind: store.kind,
    prefix,
    get: (key, options) => store.get(prefix + key, options),
    ...(conditional
      ? { getIfNoneMatch: (key: string, etag: string) => conditional.call(store, prefix + key, etag) }
      : {}),
    ...(head ? { head: (key: string) => head.call(store, prefix + key) } : {}),
    ...(getStream ? { getStream: streamUnder(prefix, store, getStream) } : {}),
    ...(held ? { heldByStream: (key: string) => held.call(store, prefix + key) } : {}),
    ...(bounded ? { readBounded: boundedUnder(prefix, store, bounded) } : {}),
    putCreateOnly: (key, bytes, contentType, options) => store.putCreateOnly(prefix + key, bytes, contentType, options),
    ...(putStream ? { putStreamCreateOnly: streamedPutUnder(prefix, store, putStream) } : {}),
    ...(throttleDelay ? { throttleDelay: (attempt: number) => throttleDelay.call(store, attempt) } : {}),
    putIfMatch: (key, bytes, token, contentType, options) =>
      store.putIfMatch(prefix + key, bytes, token, contentType, options),
    ...multipartUnder(prefix, store),
  };
  views.set(view, { base: store, prefix });
  return view;
}
