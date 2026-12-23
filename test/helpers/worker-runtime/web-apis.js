// The Web APIs of the Workers runtime that Node lacks, as the delivery Worker uses them (register.js).

/** `caches`: named caches in memory, each a map from URL to a stored response. */
export function installCaches() {
  const named = new Map();
  const cacheOf = (name) => {
    if (!named.has(name)) named.set(name, new Map());
    const entries = named.get(name);
    return {
      async match(url) {
        const found = entries.get(String(url));
        return found ? new Response(found.body, { status: found.status, headers: found.headers }) : undefined;
      },
      async put(url, response) {
        const body = Buffer.from(await response.arrayBuffer());
        entries.set(String(url), { status: response.status, headers: [...response.headers], body });
      },
      async delete(url) {
        return entries.delete(String(url));
      },
    };
  };
  globalThis.caches = { open: async (name) => cacheOf(name), entriesOf: (name) => named.get(name) ?? new Map() };
}

/** `FixedLengthStream`: passes its bytes through and fails when they are not the length it was given. */
export function installFixedLengthStream() {
  globalThis.FixedLengthStream = class FixedLengthStream extends TransformStream {
    constructor(length) {
      let seen = 0;
      super({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          controller.enqueue(chunk);
        },
        flush(controller) {
          if (seen !== length) controller.error(new Error(`${seen} bytes, not ${length}`));
        },
      });
    }
  };
}
