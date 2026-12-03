// Child process for the concurrent-state tests: one foliwake publisher on a shared state
// directory and a real S3 bucket. argv: <mode> <json options>
//   publish: publishes `help`; before its CAS it writes `atCas` and waits until
//            `go` exists (or forever, to be killed there).
//   recover: runs recover() with `lockWaitMs`.
// Prints one JSON line: { ok, result } or { ok: false, code, message }.
import { access, writeFile } from 'node:fs/promises';

import { createPublisher } from '../../../dist/publish/index.js';
import { createS3Store } from '../../../dist/store/index.js';

const [mode, raw] = process.argv.slice(2);
const opts = JSON.parse(raw);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (file) => access(file).then(() => true, () => false);

const publisher = await createPublisher({
  store: createS3Store(opts.store),
  dbPath: opts.dbPath,
  cwd: opts.ws,
  settleDelayMs: 20,
  lockWaitMs: opts.lockWaitMs ?? 60000,
  hooks: {
    beforeCas: async () => {
      if (mode !== 'publish') return;
      await writeFile(opts.atCas, String(process.pid));
      while (!(await exists(opts.go))) await sleep(20);
    },
  },
});
try {
  const result = mode === 'publish' ? await publisher.publish({ pages: ['help'], requestedBy: 'child-publish' }) : await publisher.recover();
  process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, code: error.code ?? null, message: error.message })}\n`);
} finally {
  publisher.close();
}
