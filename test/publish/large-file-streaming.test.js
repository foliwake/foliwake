// File-layer slice 4b acceptance: a 150 MB MP3 previews and publishes with flat memory. The site raises
// `files.limits.audio` (and `maxReleaseBytes`) to 200 MB through the 4a limit layers; no default changes. Preview
// streams the file from the pinned copy to the store once; publishing the reviewed preview sends none of it. Each
// run is a child process (large-file-memory.mjs) that measures JavaScript heap plus buffers and the resident set; it
// also previews again with stored files read back (verify mode) and publishes a second file directly. A 50 MB run
// on the local folder store shows that memory does not grow with the file.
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
/** The resident set may hold buffers the allocator keeps; still well under the file (a whole read alone is 1×). */
const FLAT_RSS_SHARE = 0.75;
/** A file three times larger may not cost more than this in heap and buffers (sampling noise, GC timing). */
const SCALING_MEGABYTES = 24;
const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), 'large-file-memory.mjs');
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-large-file-')));
after(() => rmSync(base, { recursive: true, force: true }));
const env = await s3Environment();

async function run(mode, megabytes = FILE_MEGABYTES) {
  const folder = mkdtempSync(path.join(base, `${mode}-`));
  const args = ['--expose-gc', probe, mode, String(megabytes), folder];
  const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 280_000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  console.log(`# ${mode}, ${megabytes} MB: ${JSON.stringify(result.memory)}`);
  return result;
}

function assertOutcomes(result, megabytes) {
  const size = megabytes * MB;
  assert.equal(result.preview.state, 'done', JSON.stringify(result.preview));
  assert.equal(result.publish.state, 'committed', JSON.stringify(result.publish));
  assert.equal(result.verified.state, 'done', JSON.stringify(result.verified));
  assert.equal(result.direct.state, 'committed', JSON.stringify(result.direct));
  assert.equal(result.preview.sent, size, 'the preview streams the file once');
  assert.equal(result.publish.sent, 0, 'the publish of the reviewed preview sends none of it');
  assert.equal(result.verified.sent, 0, 'a preview that reads the stored file back sends none of it');
  assert.equal(result.direct.sent, size, 'a direct publish streams its new file once');
  const record = { bytes: size, ext: 'mp3', kind: 'audio', sha256: result.sha256, type: 'audio/mpeg' };
  assert.deepEqual(result.record, record);
  assert.equal(result.stored.size, size);
}

/** Every operation grows heap and buffers far less than the file, and the resident set less than the file. */
function assertFlat(result, megabytes) {
  for (const [operation, { heap, rss }] of Object.entries(result.memory)) {
    assert.ok(heap < FLAT_HEAP_MEGABYTES, `${operation}: heap and buffers grew by ${heap} MB`);
    assert.ok(rss < megabytes * FLAT_RSS_SHARE, `${operation}: the resident set grew by ${rss} MB`);
  }
}

test('a 150 MB MP3 previews and publishes with flat memory on a local folder store', { timeout: 600_000 }, async () => {
  const large = await run('local');
  assertOutcomes(large, FILE_MEGABYTES);
  assertFlat(large, FILE_MEGABYTES);
  const third = await run('local', FILE_MEGABYTES / 3);
  assertOutcomes(third, FILE_MEGABYTES / 3);
  for (const operation of Object.keys(large.memory)) {
    const growth = large.memory[operation].heap - third.memory[operation].heap;
    assert.ok(growth < SCALING_MEGABYTES, `${operation}: 100 MB more file, ${growth} MB more heap and buffers`);
  }
});

test(
  'a 150 MB MP3 previews and publishes with flat memory on SeaweedFS',
  { skip: env.skip, timeout: 300_000 },
  async () => {
    if (env.unreachable) throw new Error(env.unreachable);
    const result = await run('s3');
    assertOutcomes(result, FILE_MEGABYTES);
    assertFlat(result, FILE_MEGABYTES);
  },
);
