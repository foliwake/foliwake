// Drafts of pictures are for `foliwake dev` alone (docs/contracts/media-catalog.md §6.3): with a folder full of them,
// `page check`, a preview, a publication and the capture of site code are what they are without it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';

import { LocalAssets, ownAssets } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { captureRevision } from '../../dist/publish/git.js';
import { T, assetSite, codeOf, done, picture, previewed } from './asset-site.js';
import { DRAFTS, draft, sha256 } from './draft-site.js';

const BODY = '![](asset:signs/arm)';
const NEW = 'signs/new';

let site;
let mine;
before(async () => {
  site = await assetSite({ pages: { plain: 'No pictures.' } });
  await site.editor.create('signs/arm', await picture(60, 40, { r: 200, g: 0, b: 0 }), 'An arm.');
  mine = await picture(70, 40, { r: 0, g: 0, b: 200 });
  await site.write('arm', BODY);
});
after(() => site?.close());

/** What the pages of the preview are, and the keys of the whole store. */
async function outcome() {
  await previewed(site);
  const { arm } = await site.entries('preview');
  return { digest: arm.body, media: arm.media, assets: arm.metadata.assets };
}

test('a preview and a publication show the catalog, and nothing of the draft is stored', T, async () => {
  const without = await outcome();
  await draft(site.workspace.cwd, 'signs/arm.png', mine);
  assert.deepEqual(await outcome(), without);
  done(await site.publisher.publish({ requestedBy: 'test', pages: ['arm'] }));
  const { arm } = await site.entries('live');
  assert.deepEqual(arm.metadata.assets, without.assets);
  const stored = JSON.stringify(await site.entries('live')) + JSON.stringify(await site.entries('preview'));
  assert.ok(!stored.includes(sha256(mine)));
  assert.equal((await site.store.get(`private/${sha256(mine)}.png`)).status, 'missing');
});

test('a name that only a draft has is unknown to a preview and to page check', T, async () => {
  await draft(site.workspace.cwd, `${NEW}.png`, mine);
  await site.write('new', `![x](asset:${NEW})`);
  try {
    const refused = await site.publisher.preview({ requestedBy: 'test' });
    assert.match(`${codeOf(refused)} ${JSON.stringify(refused)}`, /CONTENT_ASSET_UNKNOWN/);
    const own = ownAssets({ catalog: site.editor.catalog, maxBytes: 1e6, suggest: true });
    const assets = new LocalAssets({ source: async () => ({ kind: 'server', server: own }) });
    const contentRoot = site.workspace.file('content');
    const { diagnostics } = await buildSite({ cwd: site.workspace.cwd, contentRoot, assets });
    assert.deepEqual(
      diagnostics.map(({ code }) => code),
      ['CONTENT_ASSET_UNKNOWN'],
    );
  } finally {
    await site.write('new', 'No picture.');
  }
});

test('the capture of site code takes no draft, also one that Git tracks', T, async () => {
  const { cwd } = site.workspace;
  await draft(cwd, 'signs/arm.png', mine);
  execFileSync('git', ['add', '-f', DRAFTS], { cwd });
  await site.workspace.commit('drafts by mistake');
  const { files } = await captureRevision({ cwd });
  assert.ok(files.size > 0);
  assert.deepEqual(
    [...files.keys()].filter((file) => file.includes('drafts')),
    [],
  );
});
