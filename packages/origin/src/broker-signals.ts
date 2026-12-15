// The caller's cancellation inside the read broker. A read's signal reaches every store request the broker
// makes for it, its authorization reads included, without being passed through each function: it is the
// context of the read (AsyncLocalStorage, which the Workers runtime has with nodejs_compat). A record read that
// requests share is not ended by one of them: it runs under its own signal, aborted when the last waiter has
// left, and a waiter that leaves ends at once.
import { AsyncLocalStorage } from 'node:async_hooks';

import type { BoundedReadOptions, GetResult } from '@foliwake/versioned-repository/store';

const readSignals = new AsyncLocalStorage<AbortSignal>();

/** Runs `read` with `signal` as the cancellation of every store request it makes. */
export function withReadSignal<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  return signal ? readSignals.run(signal, read) : read();
}

/** The store's whole read, under the current read's signal when the store can take one. */
export function signalledGet(store: { get(key: string, options?: BoundedReadOptions): Promise<GetResult> }) {
  return { get: (key: string) => store.get(key, { signal: readSignals.getStore() }) };
}

interface Shared<T> {
  promise: Promise<T>;
  reading: AbortController;
  waiters: number;
  /** The read has settled: nothing is left to abort. */
  isDone: boolean;
}

/** Reads shared by key: one at a time per key, each ended only when every request waiting for it has left. */
export function createSharedReads<T>() {
  const inFlight = new Map<string, Shared<T>>();

  function begin(key: string, start: () => Promise<T>): Shared<T> {
    const reading = new AbortController();
    const promise = readSignals.run(reading.signal, start);
    const shared: Shared<T> = { reading, waiters: 0, promise, isDone: false };
    const forget = () => {
      shared.isDone = true;
      if (inFlight.get(key) === shared) inFlight.delete(key);
    };
    shared.promise.then(forget, forget);
    inFlight.set(key, shared);
    return shared;
  }

  /** A waiter's one way out: counted down once, and the read aborted when nobody waits for it any more. */
  function leaving(key: string, shared: Shared<T>, signal: AbortSignal | undefined, onAbort: () => void) {
    let hasLeft = false;
    return (): void => {
      if (hasLeft) return;
      hasLeft = true;
      signal?.removeEventListener('abort', onAbort);
      shared.waiters -= 1;
      if (shared.waiters > 0 || shared.isDone) return;
      if (inFlight.get(key) === shared) inFlight.delete(key);
      shared.reading.abort();
    };
  }

  /** The shared read of `key`, started by `start` when none runs; ended for this caller by its own signal. */
  return function sharedRead(key: string, start: () => Promise<T>): Promise<T> {
    const shared = inFlight.get(key) ?? begin(key, start);
    shared.waiters += 1;
    const signal = readSignals.getStore();
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        leave();
        reject(signal?.reason);
      };
      const leave = leaving(key, shared, signal, onAbort);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const settled = (value: T) => {
        leave();
        resolve(value);
      };
      const failed = (error: unknown) => {
        leave();
        reject(error);
      };
      shared.promise.then(settled, failed);
    });
  };
}
