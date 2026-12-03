// Regression: the media binding compared the SET of stored byte hashes with the
// SET of current byte hashes, and the {file uuid, alt} pairs separately. Two files that exchanged
// bytes during the read (and were restored before the proof read) passed: the page showed the
// images in the wrong places under a proof saying they were right. The binding now maps every image
// of the stored document, through the connector's record (observed.files: name → file uuid, role),
// to the bytes Drupal reports for that same file.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { BindingMismatch, BindingUnmappable, bindArticle, mediaFingerprint } from '../../dist/integration/binding.js';
import { A, B, createHarness, skipReason as skip } from './harness.js';

const hash = (x) => createHash('sha256').update(x).digest('hex');

// The reproducer of the finding, with the connector's file record.
async function bindSynthetic({ roles, swapped, withFiles = true }) {
  const root = await mkdtemp(path.join(tmpdir(), 'media-swap-'));
  try {
    const title = 'Article';
    const body = 'two images';
    const media = [
      { uuid: 'm-a', role: roles[0], alt: 'A', file_uri: 'public://a.jpg', mime: 'image/jpeg', file_uuid: 'file-a', alt_raw: 'A', sha256: hash('image-A') },
      { uuid: 'm-b', role: roles[1], alt: 'B', file_uri: 'public://b.jpg', mime: 'image/jpeg', file_uuid: 'file-b', alt_raw: 'B', sha256: hash('image-B') },
    ];
    const files = JSON.stringify([[roles[0], 'file-a', 'file-a.jpg'], [roles[1], 'file-b', 'file-b.jpg']]);
    const observed = { v: '2', changed: '1000', title_sha256: hash(title), body_sha256: hash(body), body_format: 'basic_html', media: mediaFingerprint(media), ...(withFiles ? { files } : {}) };
    await writeFile(path.join(root, 'page.md'), '# Article\n\n![A](file-a.jpg)\n\n![B](file-b.jpg)\n');
    const stored = swapped ? { 'file-a.jpg': media[1].sha256, 'file-b.jpg': media[0].sha256 } : { 'file-a.jpg': media[0].sha256, 'file-b.jpg': media[1].sha256 };
    const view = { snapshot: 'test', filesDir: root, prefix: () => '', manifest: { items: [{ native_id: 'node:en', path: '/a', document: 'page.md', revision: 'n1.1000', observed }], files: Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, `sha256:${v}`])) } };
    const proof = { uuid: 'node', langcode: 'en', inputs: { v: 2, node: { nid: 1, vid: 1, alias: '/a', changed: 1000, title_sha256: hash(title), body_sha256: hash(body), body_format: 'basic_html' }, links: [], media } };
    return await bindArticle(view, proof).then(() => 'accepted', (error) => error);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('media binding: file → bytes association (unit, reproducer)', () => {
  for (const roles of [['lead', 'embedded'], ['embedded', 'embedded']]) {
    test(`${roles.join(' + ')}: two files with swapped bytes, same hash set and same uuid/alt pairs → BindingMismatch naming the file`, async () => {
      const result = await bindSynthetic({ roles, swapped: true });
      assert.ok(result instanceof BindingMismatch, `expected a mismatch, got ${result}`);
      assert.match(result.message, /file file-a holds other bytes/);
    });
    test(`${roles.join(' + ')}: the right bytes under the right files are accepted`, async () => {
      assert.equal(await bindSynthetic({ roles, swapped: false }), 'accepted');
    });
  }
  test('a connector that recorded no file list → BindingUnmappable (CANNOT_VERIFY)', async () => {
    const result = await bindSynthetic({ roles: ['lead', 'embedded'], swapped: false, withFiles: false });
    assert.ok(result instanceof BindingUnmappable, String(result));
  });
});

describe('Drupal editor integration: two files exchange bytes during the read, restored before the proof read', { skip }, () => {
  let h;
  before(async () => {
    // The swapped bytes must actually be downloaded (W5 media evidence would keep the right ones without a read).
    h = await createHarness({ evidence: false });
  });
  after(async () => {
    await h?.close();
  });

  const attempts = (cmd) => cmd.events.filter((e) => /^sync drupal \(attempt \d\)$/.test(e.stage ?? '')).length;
  const html = async (cmd, uuid) => (await h.previewBlob(cmd.reviewTarget.pages.find((p) => p.uuid === uuid).bodySha256)).toString('utf8');

  // The first sync reads the swapped bytes; the files are back before P2 of that attempt.
  async function swapDuringRead(page, swap) {
    const consistent = await h.update([page]);
    assert.equal(consistent.state, 'preview-ready', JSON.stringify(consistent.error));
    const expected = await html(consistent, page.uuid);
    assert.equal((expected.match(/<img /g) ?? []).length, 2, expected);
    await h.writeConnector((uuid) => (uuid === page.uuid ? swap(h.drupal.get(uuid)) : {}));
    let seen = 0;
    h.fresh.onRequest = async (id) => {
      if (id !== page.uuid) return;
      seen += 1;
      if (seen === 2) await h.writeConnector(); // restored before the proof read P2
    };
    let result;
    try {
      result = await h.update([page]);
    } finally {
      h.fresh.onRequest = null;
      await h.writeConnector();
    }
    assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
    assert.equal(attempts(result), 2, 'the swapped read was refused and the sync ran again');
    assert.equal(await html(result, page.uuid), expected, 'the target shows each image in its place');
  }

  test('lead image + embedded file exchange bytes → the swapped read is never kept', async () => {
    await h.save(A.uuid, { embeds: [{ file: 'e0000000-0000-4000-8000-0000000000e1', bytes: 'other.jpg', alt: 'Other', sha256: h.otherSha }] });
    await swapDuringRead(A, (a) => ({ image: { file: a.image.file, bytes: 'other.jpg', alt: a.image.alt }, embeds: [{ file: a.embeds[0].file, bytes: 'road.jpg', alt: a.embeds[0].alt }] }));
  });

  test('two embedded files exchange bytes → the swapped read is never kept', async () => {
    await h.save(B.uuid, {
      embeds: [
        { file: 'e0000000-0000-4000-8000-0000000000b1', bytes: 'road.jpg', alt: 'Road', sha256: h.roadSha },
        { file: 'e0000000-0000-4000-8000-0000000000b2', bytes: 'other.jpg', alt: 'Other', sha256: h.otherSha },
      ],
    });
    await swapDuringRead(B, (b) => ({ embeds: [{ ...b.embeds[0], bytes: 'other.jpg', sha256: undefined }, { ...b.embeds[1], bytes: 'road.jpg', sha256: undefined }] }));
  });
});
