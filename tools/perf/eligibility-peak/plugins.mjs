// The two pluggable parts of the combined-peak benchmark (MEASUREMENT ONLY), and their defaults.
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
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const pause = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/** The default store: objects held in memory, a fixed latency per open and per read, a fresh copy per read. */
export function createStore({ objects, latencyMs }) {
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
export function decodeRecord(bytes, { key, digest }) {
  if (digestBytes(bytes) !== digest) throw new Error(`${key}: bytes do not match their digest`);
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** The exports of a plugin module given on the command line, or the defaults above. */
export async function loadPlugin(modulePath, name) {
  if (!modulePath) return name === 'createStore' ? createStore : decodeRecord;
  const loaded = await import(pathToFileURL(path.resolve(modulePath)).href);
  if (typeof loaded[name] !== 'function') throw new Error(`${modulePath} does not export ${name}()`);
  return loaded[name];
}
