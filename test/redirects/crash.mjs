import '../isolate-ledger.js';
import path from 'node:path';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { open } from '../publish/helpers.js';

const [cwd, preview, event] = process.argv.slice(2);
const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
const publisher = await open(cwd, store, {
  redirects: { supportsFormat: async () => true },
  purger: { kind: 'cloudflare', target: 'cloudflare zone test', singlePurge: true, purge: async () => {} },
  hooks: { [event]: () => process.exit(78) },
});
const out = await publisher.publish({ pages: ['new'], includeRedirects: true, expect: { preview } });
throw new Error('Publication did not reach the requested interruption: ' + JSON.stringify(out));
