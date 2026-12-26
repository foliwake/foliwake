// Preparing a code release that is already in the store (`code deploy` of the live revision, a second
// `code prepare`): its files are checked first, not sent again; a missing file is sent; a file holding
// other bytes is still an integrity failure. Both prepares run in this test process: the second uses a
// fresh publisher over the same state database, with the first one closed and the in-process caches
// of verified releases and content ETags cleared (production 2026-11-13: 428 create-only PUTs, 20 s on R2,
// for a release that already existed).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';

import { forgetContentEtags } from '@foliwake/versioned-repository/store';
import { forgetVerifiedArtifacts } from '../../dist/publish/code.js';
import { createS3Store } from '../../dist/store/index.js';
import { fakeS3 } from '../store/fake-s3.js';
import { cleanupAll, makeWorkspace, open } from './helpers.js';

after(cleanupAll);
beforeEach(() => {
  forgetVerifiedArtifacts();
  forgetContentEtags();
});

async function preparedTwice(t, between = () => {}) {
  const fake = fakeS3({ md5Etags: true });
  const ws = await makeWorkspace();
  const first = await open(ws, createS3Store(fake.options));
  const prepared = await first.prepareCode({ requestedBy: 'test' });
  first.close();
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const files = [...fake.objects.keys()].filter((key) => key.startsWith(`code/${prepared.codeRelease}/`));
  assert.ok(files.length > 3, 'the release has files');
  between(fake, files);
  forgetVerifiedArtifacts();
  forgetContentEtags(); // nothing known of the bytes: every check goes to the store
  const from = fake.state.log.length;
  const second = await open(ws, createS3Store(fake.options));
  t.after(() => second.close());
  const again = await second.prepareCode({ requestedBy: 'test' });
  const ofFiles = fake.state.log.slice(from).filter((r) => r.key.startsWith(`code/${prepared.codeRelease}/`));
  const sent = ofFiles.filter((r) => r.method === 'PUT').map((r) => r.key);
  const reads = ofFiles.filter((r) => r.method === 'GET');
  return { again, prepared, files, sent, reads };
}

test('the same release prepared again: no file is sent again, each is checked without its bytes', async (t) => {
  const { again, prepared, files, sent, reads } = await preparedTwice(t);
  assert.equal(again.state, 'done', JSON.stringify(again));
  assert.equal(again.codeRelease, prepared.codeRelease);
  assert.deepEqual(sent, []);
  // Exactly one conditional read per file, each answered 304 (the ETag proved the bytes; none were sent back).
  assert.deepEqual(reads.map((r) => r.key).sort(), [...files].sort());
  assert.deepEqual([...new Set(reads.map((r) => r.status))], [304]);
});

test('a file missing from the stored release is sent; the others are not', async (t) => {
  let removed;
  const { again, sent } = await preparedTwice(t, (fake, files) => {
    removed = files[0];
    fake.objects.delete(removed);
  });
  assert.equal(again.state, 'done', JSON.stringify(again));
  assert.deepEqual(sent, [removed]);
});

test('a stored file holding other bytes is still an integrity failure', async (t) => {
  const { again } = await preparedTwice(t, (fake, files) => {
    const body = Buffer.concat([fake.objects.get(files[0]).body, Buffer.from('tampered')]);
    fake.objects.set(files[0], { body, etag: `"${createHash('md5').update(body).digest('hex')}"` }); // a real store's ETag follows its bytes
  });
  assert.notEqual(again.state, 'done', JSON.stringify(again));
  assert.match(JSON.stringify(again), /holds a missing or unexpected record/);
});
