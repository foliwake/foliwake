// The store as one lane's call sees it (lanes.ts): every primitive it starts is tracked by the lane, so the lane
// is held until the primitive and everything it opened have settled. A stream's opening is tracked, and so is its
// body: the body counts as settled when it was read to its end, failed, or its cancellation settled. A bounded read
// cancels streams without awaiting them (bounded-body.ts); the wrapper keeps the cancellation's promise, and the lane
// waits for it. Every call takes the build signal.
import type { BoundedReadOptions, StreamResult } from '@foliwake/versioned-repository/store';

import type { Store } from '../store/types.js';
import type { LaneScope } from './lanes.js';

/** What the boundary reads with: metadata calls and bounded reads only; never a write. */
export type ReadPrimitives = Pick<Store, 'get' | 'head' | 'getStream' | 'readBounded'>;

function settledWhenDone(resolve: () => void) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    resolve();
  };
}

/**
 * A stream that reports when its body has settled: read to its end, failed, or its cancellation settled. Once a
 * cancellation is asked for, only its own settlement counts: a read that ends because of it does not. It reads
 * from the store's stream only on demand, so an object refused by its size is cancelled with nothing pulled.
 */
function trackedStream(inner: ReadableStream<Uint8Array>, scope: LaneScope): ReadableStream<Uint8Array> {
  const reader = inner.getReader();
  let settle!: () => void;
  let cancelling = false;
  scope.track(new Promise<void>((resolve) => (settle = settledWhenDone(resolve))));
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (cancelling) return;
          if (!done) return controller.enqueue(value);
          settle();
          controller.close();
        } catch (error) {
          if (cancelling) return;
          settle();
          controller.error(error);
        }
      },
      cancel(reason) {
        cancelling = true;
        const cancelled = reader.cancel(reason);
        cancelled.then(settle, settle);
        return cancelled;
      },
    },
    DEMAND_ONLY,
  );
}

/** No queue of its own: the wrapper pulls a byte only when its reader asks, never before the read admits it. */
const DEMAND_ONLY = { highWaterMark: 0 };

function trackedOpening(opening: Promise<StreamResult>, scope: LaneScope): Promise<StreamResult> {
  const wrapped = opening.then((result) =>
    result.status === 'ok' ? { ...result, stream: trackedStream(result.stream, scope) } : result,
  );
  scope.track(wrapped);
  return wrapped;
}

/**
 * The read primitives of `store` under one lane. Members the store does not have stay absent, so a caller still sees
 * a store without `head` or without streams as such.
 */
export function trackedStore(store: ReadPrimitives, scope: LaneScope): ReadPrimitives {
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    scope.track(work);
    return work;
  };
  const view: ReadPrimitives = { get: (key) => tracked(store.get(key, { signal: scope.signal })) };
  if (store.head) view.head = (key) => tracked(store.head!(key));
  if (store.getStream) {
    view.getStream = (key, options) =>
      trackedOpening(store.getStream!(key, { ...options, signal: scope.signal }), scope);
  }
  if (store.readBounded) {
    view.readBounded = (key, maxBytes, options?: BoundedReadOptions) =>
      tracked(store.readBounded!(key, maxBytes, { ...options, signal: scope.signal }));
  }
  return view;
}
