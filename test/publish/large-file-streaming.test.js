// File-layer slice 4b acceptance: a 150 MB MP3 previews and publishes with flat memory. The site raises
// `files.limits.audio` (and `maxReleaseBytes`) to 200 MB through the 4a limit layers; no default changes. Preview
// streams the file from the pinned copy to the store once; publishing the reviewed preview sends none of it. Each
// run is a child process (large-file-memory.mjs) that measures JavaScript heap plus buffers and the resident set.
// SeaweedFS: unreachable → the S3 case FAILS; FOLIWAKE_SKIP_STORE=1 → it skips.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { s3Environment } from '../store/helpers.js';

const MB = 1024 * 1024;
const FILE_MEGABYTES = 150;
/** Far below the file: the file is never held whole (a whole read alone would add 150 MB). */
const FLAT_HEAP_MEGABYTES = 64;
const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), 'large-file-memory.mjs');
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-large-file-')));
after(() => rmSync(base, { recursive: true, force: true }));
const env = await s3Environment();

async function run(mode) {
  const folder = mkdtempSync(path.join(base, `${mode}-`));
  const args = ['--expose-gc', probe, mode, String(FILE_MEGABYTES), folder];
  const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 240_000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  console.log(`# ${mode}: ${JSON.stringify(result.memory)}`);
  return result;
}

function assertStreamed(result) {
  const size = FILE_MEGABYTES * MB;
  assert.equal(result.preview.state, 'done', JSON.stringify(result.preview));
  assert.equal(result.publish.state, 'committed', JSON.stringify(result.publish));
  assert.equal(result.preview.sent, size, 'the preview streams the file once');
  assert.equal(result.publish.sent, 0, 'the publish of the reviewed preview sends none of it');
  assert.deepEqual(result.record, {
    bytes: size,
    ext: 'mp3',
    kind: 'audio',
    sha256: result.sha256,
    type: 'audio/mpeg',
  });
  assert.equal(result.stored.size, size);
  for (const operation of ['preview', 'publish']) {
    const { heap } = result.memory[operation];
    assert.ok(heap < FLAT_HEAP_MEGABYTES, `${operation}: heap and buffers grew by ${heap} MB`);
  }
}

test('a 150 MB MP3 previews and publishes with flat memory on a local folder store', { timeout: 300_000 }, async () => {
  assertStreamed(await run('local'));
});

test(
  'a 150 MB MP3 previews and publishes with flat memory on SeaweedFS',
  { skip: env.skip, timeout: 300_000 },
  async () => {
    if (env.unreachable) throw new Error(env.unreachable);
    assertStreamed(await run('s3'));
  },
);
