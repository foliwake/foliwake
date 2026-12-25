// Another server process that calls one procedure of `media.*` (media-process.js): prints its answer, or the core
// error it was refused with, as JSON.
//   node media-child.mjs <config file> <procedure> <input JSON>
import '../isolate-ledger.js';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';

const [configFile, name, input] = process.argv.slice(2);
const grant = {
  principal: 'test:author',
  installation: false,
  memberships: [{ org: 'default', role: 'author', live: false, sites: null }],
};
const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
const answer = await createCaller(runtime, { grant })
  .media[name](JSON.parse(input))
  .catch((error) => ({ refused: error.coreError ?? { code: String(error) } }));
await closeCore(runtime);
process.stdout.write(JSON.stringify(answer), () => process.exit(0));
