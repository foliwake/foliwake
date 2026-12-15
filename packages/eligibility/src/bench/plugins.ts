// The two pluggable parts of the combined-peak benchmark (MEASUREMENT ONLY), and their defaults. The launcher
// (tools/perf/eligibility-peak.mjs) loads the modules a run names and passes their functions in; nothing here
// loads a module by name.
//
// A store module exports `createStore({ objects, latencyMs })`:
//   objects    Map of key -> Uint8Array, every object the run reads;
//   returns    { open(key) -> Promise<null | { size, read() -> Promise<Uint8Array> }> }.
// `open` must report the size before any byte is materialized (the size-aware read of the design); `read`
// materializes the whole object, as the origin does before it checks a digest. A real store plugs in here:
// write `objects` into it, then open through the read path under test (for a Worker, the broker and the
// streaming adapter).
//
// A decoder module exports `decodeRecord(bytes, { key, digest })`:
//   returns    the verified, parsed record. The default checks the digest and parses JSON. The release-record
//              decoder (with its verification copy) plugs in here once it exists.
import { type Digest, digestBytes } from '@foliwake/versioned-repository/canonical';

/** An object the store has opened: its size is known before any of its bytes are read. */
export interface OpenedObject {
  size: number;
  read(): Promise<Uint8Array>;
}

export interface BenchStore {
  open(key: string): Promise<OpenedObject | null>;
}

export interface StoreOptions {
  objects: ReadonlyMap<string, Uint8Array>;
  latencyMs: number;
}

export type CreateStore = (options: StoreOptions) => BenchStore;

export type DecodeRecord = (bytes: Uint8Array, context: { key: string; digest: Digest }) => unknown;

/** The two figures of a memory reading the benchmark uses. */
export interface MemoryUsage {
  heapUsed: number;
  arrayBuffers: number;
}

/** What a run is given: the store and decoder, and the runtime's memory probe and collection. */
export interface BenchPlugins {
  createStore: CreateStore;
  decodeRecord: DecodeRecord;
  memory(): MemoryUsage;
  collectGarbage?: () => void;
}

const pause = (ms: number) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/** The default store: objects held in memory, a fixed latency per open and per read, a fresh copy per read. */
export function createStore({ objects, latencyMs }: StoreOptions): BenchStore {
  return {
    async open(key) {
      await pause(latencyMs);
      const stored = objects.get(key);
      if (!stored) return null;
      return {
        size: stored.length,
        async read() {
          await pause(latencyMs);
          return Buffer.from(stored);
        },
      };
    },
  };
}

/** The default decoder: the bytes must hash to the digest asked for, then one JSON parse. */
export function decodeRecord(bytes: Uint8Array, { key, digest }: { key: string; digest: Digest }): unknown {
  if (digestBytes(bytes) !== digest) throw new Error(`${key}: bytes do not match their digest`);
  return JSON.parse(new TextDecoder().decode(bytes));
}
