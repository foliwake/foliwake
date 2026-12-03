// A content-source plugin whose connection check and scan never answer on their own:
// it waits until the engine aborts the operation (op.signal) and then writes
// "aborted <ISO time>" into settings.marker, so the dashboard tests can prove
// that a timed-out check is really aborted, not abandoned. Imports nothing
// from the engine.
import { writeFile } from 'node:fs/promises';

export const descriptor = {
  id: 'fixture-hang',
  displayName: 'Fixture hanging source',
  packageVersion: 'ignored: the registry reads package.json',
  apiVersion: 1,
  normalizationVersion: 'fixture-hang/1',
  configSchema: {
    type: 'object',
    title: 'Hanging source',
    properties: { marker: { type: 'string', title: 'Marker file', kind: 'server-path' } },
    required: ['marker'],
  },
  credentialSchema: [],
  capabilities: { readMode: 'observed-current', media: false, originKinds: ['file'], preservesLayout: false },
  help: { summary: 'Test fixture: never answers a check.', links: [], supported: [], unsupported: ['everything'] },
};

export function createPlugin() {
  return {
    descriptor,
    validateConfig: () => ({ ok: true }),
    async create(settings) {
      // Settles only through op.signal. The listener is attached before anything
      // else happens, and a signal that is already aborted counts too.
      const never = (op) =>
        new Promise((_resolve, reject) => {
          const onAbort = () => {
            writeFile(settings.marker, `aborted ${new Date().toISOString()}\n`).finally(() => reject(Object.assign(new Error('aborted by the engine'), { code: 'SOURCE_CANCELLED' })));
          };
          if (op.signal.aborted) onAbort();
          else op.signal.addEventListener('abort', onAbort, { once: true });
        });
      return {
        checkConnection: never,
        // A sync that never finishes on its own (cancel / deadline tests); "<marker>.started" tells the test the scan began.
        // The abort listener is attached BEFORE "<marker>.started" is written. The file
        // appears on disk before writeFile() resolves, so a test that cancels as soon as it sees the
        // file could abort before a listener attached afterwards existed: the abort was lost and the
        // marker never written (the ENOENT flake of operations.test.js "a hanging sync").
        beginScan: async (_scope, op) => {
          const hanging = never(op);
          hanging.catch(() => {}); // an abort during the write below is not an unhandled rejection; the caller still gets it
          await writeFile(`${settings.marker}.started`, `started ${new Date().toISOString()}\n`);
          return hanging;
        },
        async listItems() {
          return { items: [], next: null, complete: true };
        },
        async readPage(request) {
          return { kind: 'missing', nativeId: request.nativeId, diagnostic: null };
        },
        async readMedia() {
          throw new Error('no media');
        },
        async close() {},
      };
    },
  };
}
