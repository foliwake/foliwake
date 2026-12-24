// A process that writes a site's catalog and dies (SIGKILL) inside its lease, at the write of genesis: what a server
// killed while it founds a catalog leaves behind (catalog-write-fence.test.js).
//   node catalog-write-child.mjs <config file> <site> <request JSON> <before|after>
import '../isolate-ledger.js';

import { GENESIS_KEY } from '../../dist/catalog/index.js';
import { delegate } from '../catalog/journal-helpers.js';
import { catalogSiteOf, freshCatalog } from './catalog-write-site.js';

const [file, id, payload, when] = process.argv.slice(2);
const site = await catalogSiteOf(file, id);
const die = () => process.kill(process.pid, 'SIGKILL');
const putCreateOnly = async (key, ...rest) => {
  if (key === GENESIS_KEY && when === 'before') die();
  const written = await site.store.putCreateOnly(key, ...rest);
  if (key === GENESIS_KEY) die();
  return written;
};
const catalog = freshCatalog({ ...site, store: { ...delegate(site.store), putCreateOnly } });
await catalog.write((writer) => writer.commit(JSON.parse(payload)));
