// The admin test helper startAdmin(): a `foliwake admin` that does not print
// its login URL in time must fail the caller AND be gone. Before the fix the
// timer only rejected: the admin process kept running, its pipes and child
// handle kept the test file's process alive, and the file never ended (a
// Linux hang seen in test/admin/sources.test.js). The slow start is made
// observable with a preload that never lets the CLI run.
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { folderSite, startAdmin, tempProject, writeConfig } from './helpers.js';

test('startAdmin: a start that misses the deadline kills the admin process before it rejects', async (t) => {
  const p = await tempProject(['alpha']);
  t.after(() => rm(p.dir, { recursive: true, force: true }));
  await writeConfig(p.file, { version: 1, sites: [folderSite('alpha')] });
  const never = path.join(p.dir, 'never-starts.mjs');
  await writeFile(never, 'await new Promise(() => setInterval(() => {}, 60_000));\n');
  const error = await startAdmin(p.file, { env: { NODE_OPTIONS: `--import=${pathToFileURL(never).href}` }, startTimeoutMs: 1000 }).then(
    () => null,
    (e) => e,
  );
  assert.ok(error, 'startAdmin must reject');
  assert.equal(error.timedOut, true, error.message);
  assert.match(error.message, /did not start within 1000 ms; it was killed and has exited/);
  assert.equal(typeof error.pid, 'number');
  assert.throws(() => process.kill(error.pid, 0), { code: 'ESRCH' }, 'no admin process is left behind');
});
