// Reuse of verified code releases (src/publish/code-artifact.ts): the steps that only read a
// release (rebuild, review) may reuse a recent verification; the release that makes code live checks
// every file again, and any integrity failure the store shows forgets what was remembered of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';

import { forgetContentEtags, putImmutable } from '@foliwake/versioned-repository/store';
import { forgetVerifiedArtifacts, verifyCodeArtifact } from '../../dist/publish/code.js';
import { createS3Store } from '../../dist/store/index.js';
import { fakeS3 } from '../store/fake-s3.js';
import { cleanupAll, commitCode, editFile, makeWorkspace, open, readJson } from './helpers.js';

after(cleanupAll);
beforeEach(() => {
  forgetVerifiedArtifacts();
  forgetContentEtags();
});

const md5 = (bytes) => `"${createHash('md5').update(bytes).digest('hex')}"`;
const FILE = 'styles/styles.css'; // listed, and not parsed by the verification

/** A live site, new code prepared and every page rebuilt against it (the rebuild verified the release). */
async function rebuiltSite(t) {
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'help', 'questions'], requestedBy: 'test' })).state));
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const rebuilt = await publisher.prepareMigration({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
  assert.equal(rebuilt.state, 'done', JSON.stringify(rebuilt));
  return { fake, store, publisher, code: prepared.codeRelease, preview: rebuilt.siteRelease, key: `code/${prepared.codeRelease}/${FILE}` };
}

async function releaseRefused(site) {
  const before = await readJson(site.store, 'refs/live.json');
  const result = await site.publisher.commitMigration({ preview: site.preview, requestedBy: 'test' }).catch((error) => ({ state: 'threw', error }));
  assert.ok(!['committed', 'done'].includes(result.state), JSON.stringify(result));
  assert.match(JSON.stringify(result.message ?? result.error?.message ?? result), /CODE_RELEASE_INVALID|missing|does not match its digest/);
  assert.deepEqual(await readJson(site.store, 'refs/live.json'), before, 'live is unchanged');
}

test('a code file deleted after the rebuild: the release checks every file again and refuses', async (t) => {
  const site = await rebuiltSite(t);
  assert.ok(site.fake.objects.delete(site.key));
  await releaseRefused(site);
});

test('a code file altered after the rebuild: the release refuses', async (t) => {
  const site = await rebuiltSite(t);
  const other = Buffer.from('/* other bytes */');
  site.fake.objects.set(site.key, { body: other, etag: md5(other) });
  await releaseRefused(site);
});

test('reuse serves read-only steps, and an integrity failure of the store forgets it', async (t) => {
  const site = await rebuiltSite(t);
  const requests = site.fake.state.requests;
  await verifyCodeArtifact(site.store, site.code);
  assert.equal(site.fake.state.requests, requests, 'a recent verification is reused: no request');

  // putImmutable finds other bytes at an existing key of this store: an integrity failure.
  const original = site.fake.objects.get(site.key).body;
  await assert.rejects(putImmutable(site.store, site.key, Buffer.concat([original, Buffer.from('!')])), (error) => error.kind === 'integrity');
  site.fake.objects.delete(site.key);
  await assert.rejects(verifyCodeArtifact(site.store, site.code), /missing/, 'nothing of the store is reused after the failure');
});
