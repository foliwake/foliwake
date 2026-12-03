// A Drive file that is still being saved (a preview once failed with SOURCE_CHANGED on
// «1. Полив огорода.md» while it was edited). The connector reads such a file again after a pause,
// compares md5Checksum + headRevisionId (never the size alone), and reports one that does not settle as
// that page's retryable error with a clear message, never as the whole scan's failure.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import { DriveTree, PNG, makeOp, openSession, page, readPage, scanAll } from './helpers.js';

const md5 = (text) => createHash('md5').update(text).digest('hex');
const tree3 = () => new DriveTree({
  '1. Полив огорода.md': page('lights', 'Полив огорода', 'Утром — лейка.\n\n![Лейка](images/light.png)'),
  'tools.md': page('tools', 'Tools', 'Garden tools.'),
  'images/light.png': PNG,
});
const downloadsOf = (drive, id) => drive.requests.filter((r) => r.url.includes(`/files/${id}?alt=media`)).length;

describe('google-drive-markdown: a file still being saved', () => {
  test('flapping: the first download disagrees with the listing, a retry reads the saved version under its own revision', async () => {
    const tree = tree3();
    const path = '1. Полив огорода.md';
    const id = tree.idOf(path);
    const saved = page('lights', 'Полив огорода', 'Утром — лейка. Днём — тень.');
    // The listing was taken before the save; Drive serves the new bytes from the first download on.
    tree.onRequest = (req) => {
      if (req.url.includes(`/files/${id}?alt=media`) && downloadsOf(drive, id) === 1) tree.set(path, saved);
    };
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const lights = items.find((i) => i.nativeId === 'lights');
    assert.equal(lights.revision, `md5:${md5(saved)}`, 'the listed revision is the settled one, never the stale listing');
    const r = await readPage(session, handle, lights, op);
    assert.equal(r.kind, 'ready');
    assert.equal(Buffer.from(r.markdown).toString('utf8'), saved);
    assert.equal(downloadsOf(drive, id), 2);
    // The retry read the metadata before and after its download (md5Checksum + headRevisionId).
    assert.equal(drive.requests.filter((q) => q.url.includes(`/files/${id}?fields=`) && q.url.includes('headRevisionId')).length, 2);
  });

  test('a save during the retry (headRevisionId moves between the two readings) is not accepted; the next attempt is', async () => {
    const tree = tree3();
    const path = 'tools.md';
    const id = tree.idOf(path);
    const final = page('tools', 'Tools', 'Garden tools, final.');
    let metaReads = 0;
    tree.files[id].sha256 = '0'.repeat(64); // the listing is stale
    tree.onRequest = (req) => {
      if (!req.url.includes(`/files/${id}?fields=`)) return;
      metaReads += 1;
      if (metaReads === 1) tree.files[id].sha256 = undefined; // the first retry's first reading: consistent…
      if (metaReads === 2) tree.set(path, final); // …but a save lands before its second reading
    };
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    const tools = items.find((i) => i.nativeId === 'tools');
    const r = await readPage(session, handle, tools, op);
    assert.equal(r.kind, 'ready');
    assert.equal(Buffer.from(r.markdown).toString('utf8'), final);
    assert.equal(tools.revision, `md5:${md5(final)}`);
    assert.equal(downloadsOf(drive, id), 3, 'listing download, the rejected retry, the accepted retry');
  });

  test('partial update: a file that never settles is its own retryable error with the clear message; the other pages and images are read', async () => {
    const tree = tree3();
    const id = tree.idOf('1. Полив огорода.md');
    tree.files[id].sha256 = 'f'.repeat(64); // listing and bytes never agree
    const { session, drive, sessionLogs } = await openSession({ tree });
    const { op, logs } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    assert.deepEqual(items.map((i) => i.nativeId).sort(), ['lights', 'tools'], 'listed under the id its latest bytes carry');
    const lights = items.find((i) => i.nativeId === 'lights');
    assert.equal(lights.fingerprint, null);
    const r = await readPage(session, handle, lights, op);
    assert.equal(r.kind, 'error');
    assert.equal(r.retryable, true);
    assert.equal(r.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(r.diagnostic.message, '1. Полив огорода.md is still being saved to Google Drive; wait a moment, then update the preview again');
    assert.match(r.diagnostic.fix, /finished saving the file/);
    assert.equal(downloadsOf(drive, id), 3, 'three attempts, then the page error');
    assert.ok([...logs, ...sessionLogs].some((l) => /still differ after 3 attempt/.test(l)));
    assert.equal((await readPage(session, handle, items.find((i) => i.nativeId === 'tools'), op)).kind, 'ready');
  });

  test('an image whose sha256Checksum moves while its md5Checksum stays (stale or colliding MD5) is never served under the listed revision', async () => {
    const tree = tree3();
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    await readPage(session, handle, items.find((i) => i.nativeId === 'lights'), op);
    const image = tree.idOf('images/light.png');
    const listedMd5 = tree.meta(image).md5Checksum;
    tree.set('images/light.png', Buffer.concat([Buffer.from(PNG), Buffer.from('newer')]));
    tree.files[image].md5 = listedMd5; // Drive's MD5 is stale; its sha256Checksum is the new one
    const r = await session.readMedia({ scanId: handle.scanId, nativeId: 'lights', handle: 'images/light.png' }, op);
    assert.equal(r.kind, 'error', 'the retry settled on newer bytes: they do not match the listed sha256Checksum');
    assert.equal(r.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(r.retryable, true);
  });

  test('an image saved again after the listing: readMedia reads it again, and one newer than the listing is a retryable "still being saved"', async () => {
    const tree = tree3();
    const { session, drive } = await openSession({ tree });
    const { op } = makeOp(drive.fetch);
    const { handle, items } = await scanAll(session, op);
    await readPage(session, handle, items.find((i) => i.nativeId === 'lights'), op);
    const image = tree.idOf('images/light.png');
    tree.set('images/light.png', Buffer.concat([Buffer.from(PNG), Buffer.from('more')]));
    const r = await session.readMedia({ scanId: handle.scanId, nativeId: 'lights', handle: 'images/light.png' }, op);
    assert.equal(r.kind, 'error');
    assert.equal(r.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(r.retryable, true);
    assert.match(r.diagnostic.message, /images\/light\.png is still being saved to Google Drive/);
    assert.ok(downloadsOf(drive, image) >= 2, 'read again before giving up');
  });
});
