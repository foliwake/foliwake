// Another server process that runs a storage reset of a site to its end, or until it is killed (media-process.js).
//   node reset-child.mjs <config file> <site>
import '../isolate-ledger.js';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';

const [configFile, site] = process.argv.slice(2);
const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
const core = createOperatorCaller(runtime);
const { id } = await core.sites.resetStorage({ site, confirm: site, allowWorkingFolder: true });
const done = await core.operations.wait({ site, id, until: 'commit', timeoutMs: 600_000 });
await closeCore(runtime);
process.stdout.write(JSON.stringify(done), () => process.exit(0));
