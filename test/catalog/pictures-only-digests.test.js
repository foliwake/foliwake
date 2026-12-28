// A page that names pictures of the media catalog and no files keeps every digest it had before pages could link files
// (docs/contracts/media-catalog.md §7.1, §7.3): the expected values were made by the engine of that time.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { boundAssets } from '../../dist/catalog/index.js';
import { assetBinding } from '../../dist/catalog/asset-binding.js';
import { buildSite } from '../../dist/content/index.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { pageInputDigest } from '../../dist/shared/page-inputs.js';
import { page } from './asset-site.js';

const ARM = `as_${'1'.repeat(20)}`;
const MAP = `as_${'2'.repeat(20)}`;
const version = { n: 1, ext: 'png', bytes: 100, class: 'private' };
const picture = (id, at, digit, alt) => ({
  ...{ id, path: at, kind: 'image', aliases: [], state: 'active', current: 1, fields: { alt } },
  versions: [{ ...version, sha256: digit.repeat(64) }],
});
const items = {
  [ARM]: picture(ARM, 'signals/arm', 'a', { en: 'An arm.' }),
  [MAP]: picture(MAP, 'maps/town', 'b', 'A'),
};

const BODY = [
  '![](asset:signals/arm) and [a page](https://example.com)',
  '```component\nname: hero\ntitle: Hero\nimage:\n  src: asset:maps/town\n  alt: A map.\n```',
  `- ![Mine](asset:~${ARM})\n- ![y][m]`,
  '[m]: asset:maps/town',
].join('\n\n');
const TEXT = page('signs', BODY, 'image: asset:maps/town\n');

let folder;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'files-on-pages-'));
  await mkdir(path.join(folder, 'content'));
  await writeFile(path.join(folder, 'content', 'signs.md'), TEXT);
});
after(() => rm(folder, { recursive: true, force: true }));

const describe = async ({ version: { sha256 } }) => {
  const src = `/media/${sha256}.png`;
  return { ok: true, width: 10, height: 10, src, srcset: [{ width: 10, url: src }] };
};

test('the uses, their record, the source digest and the HTML are byte for byte what they were', async () => {
  const names = async () => null;
  const assets = boundAssets({
    catalog: { read: async () => ({ state: { items } }) },
    names,
    maxBytes: 1000,
    describe,
  });
  const built = await buildSite({ cwd: folder, contentRoot: path.join(folder, 'content'), assets });
  const [signs] = built.pages;
  assert.deepEqual(signs.diagnostics, []);
  assert.deepEqual(
    signs.assets.uses.map(({ occ, use }) => [occ, use]),
    [
      ['front:image', 'image'],
      ['body:image:1', 'image'],
      ['block:1:image-src', 'image'],
      ['body:image:2', 'image'],
      ['body:image:3', 'image'],
    ],
  );
  const digests = {
    uses: assetBinding(signs.assets).binding.uses,
    versions: digestBytes(Buffer.from(JSON.stringify(signs.assets.versions))),
    source: pageInputDigest({ markdownBytes: Buffer.from(TEXT), images: [], assets: signs.assets.items }),
    html: digestBytes(Buffer.from(signs.body)),
  };
  assert.deepEqual(digests, {
    uses: 'sha256:3f1730eec502b5ed99c78ba2f6be5640fb05557d1f7985b7be1fdf4b6d90edb3',
    versions: 'sha256:279dab5229ba4bfb42d74bdfeabad7b778999b4e03d0dd235d9fb3c56d289e10',
    source: 'sha256:53f4702abc4297953777718b95f1c6fc76b9ecbfa544e604d762142fc015fbaf',
    html: 'sha256:7d61c245d31dd6926ee800ea2158dddc42cbb239446c8e0ade3eb397045d7031',
  });
});
