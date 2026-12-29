// The release view names the pages of the preview that show an older version of a file in Media, on a real
// `foliwake admin` over a real site: the dashboard offers «Update preview» for them, though no source has an edit.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { page } from '../catalog/asset-site.js';
import { mediaSites, newRequest, png } from '../core/media-site.js';
import { signIn, startAdmin } from './helpers.js';

const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};

let t;
let admin;
let client;
let core;
let arm;

const wait = (operation) =>
  core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 }).then((done) => {
    assert.equal(done.state, 'succeeded', JSON.stringify([done.error, done.result]));
  });

async function push(pages) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body)).toString('base64'),
  }));
  const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
  await wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
}

async function preview() {
  const now = (await core.sites.status({ site: 'a' })).preview?.site_release ?? null;
  await wait(await core.channels.preview({ site: 'a', pages: null, expect: { preview: now } }));
}

async function release() {
  const answer = await client.get('/api/sites/a/release');
  assert.equal(answer.status, 200, answer.text);
  return answer.json;
}

before(async () => {
  t = await mediaSites({ ids: ['a'], sources: [SOURCE] });
  core = t.operator;
  const file = await t.upload('a', await png(60, 20, { r: 9, g: 9, b: 9 }));
  const input = { site: 'a', request: newRequest(), path: 'signals/arm', file, alt: 'An arm.' };
  arm = (await core.media.create(input)).item;
  await push({ home: 'Hello.', signs: '![](asset:signals/arm)' });
  await preview();
  admin = await startAdmin(t.project.file);
  client = await signIn(admin);
});
after(async () => {
  await admin?.stop();
  await t?.close();
});

test('a new version of a file marks the pages that show the older one; an updated preview clears them', async () => {
  assert.deepEqual((await release()).dataUpdated, []);
  const file = await t.upload('a', await png(50, 50, { r: 1, g: 200, b: 1 }));
  await core.media.addVersion({ site: 'a', request: newRequest(), item: `~${arm.id}`, rev: arm.rev, file });
  const { waiting, dataUpdated } = await release();
  assert.deepEqual([waiting, dataUpdated], [{ pages: 0, sources: [] }, ['signs']]);
  await preview();
  assert.deepEqual((await release()).dataUpdated, []);
});

test('a page that waits for its text already is not named twice', async () => {
  const file = await t.upload('a', await png(40, 40, { r: 1, g: 1, b: 200 }));
  const item = await core.media.get({ site: 'a', item: `~${arm.id}` });
  await core.media.addVersion({ site: 'a', request: newRequest(), item: `~${arm.id}`, rev: item.rev, file });
  await push({ home: 'Hello.', signs: 'Look: ![](asset:signals/arm)' });
  const { waiting, dataUpdated } = await release();
  assert.deepEqual([waiting, dataUpdated], [{ pages: 1, sources: ['content'] }, []]);
});
