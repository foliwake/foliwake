// A server that is killed while it creates a site: run as a process of its own by site-create-again.test.js.
// Arguments: the configuration file, the request as JSON, and where to stop: `storage` (before a bucket is
// made), `open` (before the publisher opens: bucket and checkout made, nothing bound) or `init` (bindings
// written, release 1 not begun).
import '../isolate-ledger.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { createCaller } from '../../dist/core/index.js';
import { asRole } from './helpers.js';

const [file, request, where] = process.argv.slice(2);
const die = () => process.kill(process.pid, 'SIGKILL');
const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
const open = runtime.openPublisher.bind(runtime);
runtime.openPublisher = async (...args) => {
  if (where === 'open') die();
  const publisher = await open(...args);
  return { ...publisher, init: die };
};
if (where === 'storage') runtime.siteRegistry.createsBuckets = die;
const core = createCaller(runtime, { grant: asRole('acme', 'admin') });
const input = JSON.parse(request);
const accepted = await core.sites.create(input);
await core.operations.wait({ site: input.site, id: accepted.id, until: 'commit', timeoutMs: 60_000 });
