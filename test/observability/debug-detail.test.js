// Debug detail (CoreRuntime.logDetail) is gated per runtime: `foliwake server` runs a CLI runtime
// without --debug and the admin's runtime, which always writes its detail, in one process. The
// admin turning its detail on must not make the CLI runtime print raw exception text.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { adminRuntime } from '../../dist/admin/code-rollout.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { configureLogging } from '../../dist/observability/logging.js';

after(() => configureLogging());

test('a CLI runtime without --debug writes no detail, whichever runtime starts first; the admin and a --debug runtime do', () => {
  const lines = [];
  configureLogging({ format: 'text', write: (line) => lines.push(line) });
  const before = createCliRuntime({ configFile: undefined, contentFolder: null, debug: false });
  const admin = adminRuntime(async () => []);
  const later = createCliRuntime({ configFile: undefined, contentFolder: null, debug: false });
  const debug = createCliRuntime({ configFile: undefined, contentFolder: null, debug: true });
  before.logDetail('cli detail before');
  admin.logDetail('admin detail');
  later.logDetail('cli detail later');
  debug.logDetail('cli detail with --debug');
  assert.deepEqual(lines, ['[admin] admin detail\n', 'cli detail with --debug\n']);
});
