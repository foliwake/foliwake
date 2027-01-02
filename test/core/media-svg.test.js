// SVG pictures in the media catalog of a site, through the API (docs/contracts/media-catalog.md §8.3): added as pictures
// with their size, one or a folder of them; refused with the line that is in the way; downloaded under their own name
// and never shown by the address of a version; and apart from the SVG files that are only downloaded.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { svgSign } from '../helpers/svg.js';
import { fileOf, mediaSites, newRequest, placed, refusedWith } from './media-site.js';

const T = { timeout: 60_000 };
let t;
before(async () => {
  t = await mediaSites({ ids: ['a'] });
});
after(() => t?.close());

const create = (at, file, more = {}) =>
  t.author.media.create({ site: 'a', request: newRequest(), path: at, file, ...more });
const headers = () => ({ authorization: `Bearer ${t.key}` });
const put = (bytes, { ext = 'svg', route = 'media/files' } = {}) =>
  fetch(`${t.api.base}/api/sites/a/${route}/${fileOf(bytes, ext).sha256}.${ext}`, {
    method: 'PUT',
    headers: headers(),
    body: bytes,
  });

test('an SVG is a picture with its size, by either way of an upload', T, async () => {
  for (const [route, colour] of [
    ['files', '#111'],
    ['media/files', '#222'],
  ]) {
    const file = await t.upload('a', svgSign(colour), 'svg', route);
    const { item } = await create(`signs/${route.replace('/', '-')}`, file);
    assert.equal(item.kind, 'image');
    const [{ ext, width, height, original }] = item.versions;
    assert.deepEqual({ ext, width, height, original }, { ext: 'svg', width: 60, height: 40, original: null });
  }
  const { items } = await t.author.media.list({ site: 'a', kind: 'image' });
  assert.equal(items.length, 2);
});

test('a folder of drawings goes in one by one, and the plan knows those that are there', T, async () => {
  const drawings = Array.from({ length: 30 }, (_, n) => svgSign(`#0000${String(n + 10)}`));
  for (const [n, bytes] of drawings.entries()) await create(`folder/sign-${n}`, await t.upload('a', bytes, 'svg'));
  const { total } = await t.author.media.list({ site: 'a', folder: 'folder' });
  assert.equal(total, 30);
  const again = { path: 'folder/sign-3', file: fileOf(drawings[3], 'svg') };
  const copy = { path: 'other/sign', file: fileOf(drawings[3], 'svg') };
  const { files } = await t.author.media.createPlan({ site: 'a', files: [again, copy] });
  assert.deepEqual(
    files.map(({ outcome }) => outcome),
    ['unchanged', 'duplicate'],
  );
});

test('what may not be shown is refused at the upload, with the line, and nothing of it is stored', T, async () => {
  const cases = [
    [svgSign('#333', { inside: '<script>alert(1)</script>' }), /it has a script \(line 4\)/],
    [svgSign('#333', { inside: '<image href="https://example.com/a.png"/>' }), /names something outside the file/],
    [Buffer.from('<!doctype html><p>x</p>'), /cannot be a picture/],
    [svgSign('#333', { size: '' }), /gives no size/],
    [Buffer.from(`\ufeff${svgSign()}`, 'utf16le'), /UTF-16/],
  ];
  for (const [bytes, why] of cases) {
    for (const route of ['files', 'media/files']) {
      const response = await put(bytes, { route });
      const { error } = await response.json();
      assert.deepEqual([response.status, error.code], [422, 'CONTENT_DATA_INVALID'], String(why));
      assert.match(error.message, why);
    }
    const { refused } = await refusedOf(create('signs/refused', fileOf(bytes, 'svg')));
    assert.equal(refused, 'MEDIA_FILE_NOT_STORED');
  }
});

const refusedOf = async (work) => ({ refused: (await refusedWith(work)).code });

test('over 5 MB it is refused before a byte is sent', T, async () => {
  const file = { sha256: 'a'.repeat(64), bytes: 5 * 1024 * 1024 + 1, ext: 'svg' };
  const { files } = await t.author.media.createPlan({ site: 'a', files: [{ path: 'signs/large', file }] });
  assert.deepEqual([files[0].outcome, files[0].problem.code], ['refused', 'CONTENT_DATA_TOO_LARGE']);
  assert.match(files[0].problem.message, /a \.svg picture is at most 5 MB/);
});

test('the file of a version is a download, as every original is', T, async () => {
  const bytes = svgSign('#444');
  const { item } = await create('signs/kept', await t.upload('a', bytes, 'svg'));
  const response = await fetch(`${t.api.base}/api/sites/a/media/items/${item.id}/versions/1`, { headers: headers() });
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="kept-v1.svg"');
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes));
  const byHash = await fetch(`${t.api.base}/api/sites/a/files/${fileOf(bytes).sha256}.svg`, { headers: headers() });
  assert.notEqual(byHash.status, 200, 'never by its hash alone');
});

test('an SVG that is only downloaded stays one, and takes no version that is a picture', T, async () => {
  const bytes = svgSign('#555');
  const { id } = await placed(t, 'files/old', bytes, { original: 'svg' });
  const item = await t.author.media.get({ site: 'a', item: `~${id}` });
  assert.deepEqual([item.kind, item.versions[0].original], ['file', 'svg']);
  const file = await t.upload('a', bytes, 'svg');
  const change = { site: 'a', request: newRequest(), item: `~${id}`, rev: item.rev, file };
  assert.equal((await refusedWith(t.author.media.addVersion(change))).code, 'CATALOG_KIND_DIFFERS');
  const added = await create('signs/old', file, { allowDuplicate: true });
  assert.equal(added.item.kind, 'image');
});
