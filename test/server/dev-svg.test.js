// SVG pictures in `foliwake dev` (docs/contracts/media-catalog.md §6.2, §6.3, §8.3): a picture of the catalog and a
// draft are sent as they are, at one address, under the policy of every SVG; a draft that may not be shown is an error
// with its line.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createDevServer } from '../../dist/server/server.js';
import { draft, itemOf, linkTo, writePage } from '../catalog/draft-site.js';
import { SAFE, svgHeaders, svgSign } from '../helpers/svg.js';

const T = { timeout: 60_000 };
const STOP = svgSign('#c00');
const MINE = svgSign('#0c0', { size: 'viewBox="0 0 30 60"' });

let cwd;
let server;
let cacheBefore;
before(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-dev-svg-'));
  cacheBefore = process.env.FOLIWAKE_CACHE_DIR;
  process.env.FOLIWAKE_CACHE_DIR = path.join(cwd, 'cache');
  await mkdir(path.join(cwd, 'content'), { recursive: true });
  await writePage(cwd, 'a', '![Stop](asset:signs/stop)');
  await writePage(cwd, 'b', '![Mine](asset:signs/mine)');
  await writePage(cwd, 'c', '![Hostile](asset:signs/hostile)');
  await draft(cwd, 'signs/mine.svg', MINE);
  await draft(cwd, 'signs/hostile.svg', svgSign('#000', { inside: '<g onload="alert(1)"/>' }));
  const stop = itemOf([STOP], { at: 'signs/stop', width: 60 });
  stop.told.version.ext = 'svg';
  stop.told.size.height = 40;
  const assetSource = linkTo({ items: { 'signs/stop': stop } });
  server = createDevServer({ cwd, assetSource, log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (cacheBefore === undefined) delete process.env.FOLIWAKE_CACHE_DIR;
  else process.env.FOLIWAKE_CACHE_DIR = cacheBefore;
  await rm(cwd, { recursive: true, force: true });
});

const getFrom = (at) => fetch(`http://127.0.0.1:${server.address().port}${at}`);
const imageOf = (html) => /<img[^>]*>/.exec(html)?.[0].replaceAll('&amp;', '&');

for (const [what, { page, bytes, size }] of Object.entries({
  'a picture of the catalog': { page: '/a', bytes: STOP, size: 'width="60" height="40"' },
  'a draft': { page: '/b', bytes: MINE, size: 'width="30" height="60"' },
})) {
  test(`${what} is sent as it is, before and after it is here`, T, async () => {
    for (const time of ['first', 'second']) {
      const image = imageOf(await (await getFrom(page)).text());
      assert.ok(image.includes(size), `${time}: ${image}`);
      assert.doesNotMatch(image, /srcset|sizes/);
      const [, src] = /src="([^"]+)"/.exec(image);
      const answer = await getFrom(src);
      assert.equal(answer.status, 200, src);
      assert.deepEqual(svgHeaders(answer.headers), SAFE);
      assert.ok(Buffer.from(await answer.arrayBuffer()).equals(bytes));
      assert.equal((await getFrom(src.replace(/w=\d+/, 'w=480'))).status, 404, 'it has no other widths');
    }
  });
}

test('a draft with a script is an error of its page, with the line', T, async () => {
  const html = await (await getFrom('/c')).text();
  assert.match(html, /CONTENT_ASSET_DRAFT/);
  assert.match(html, /it has a script \(onload\) \(line 4\)/);
});
