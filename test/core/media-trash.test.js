// The trash of the media catalog through core (src/core/media/trash.ts, docs/contracts/media-catalog.md §11): what an
// item in it is to lists, names and changes; when a trash is refused; and what becomes of pages, before and after, over
// a real folder store, journal and publisher.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { inUse } from '../../dist/core/media/trash.js';
import { liveSyncInputs } from '../../dist/operations/site-content.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { accessTestHooks } from '../../dist/core/media/access.js';
import { openStore } from '../../dist/store/index.js';
import { entriesAt, page } from '../catalog/asset-site.js';
import { writeCandidate } from '../catalog/journal-helpers.js';
import { mediaSites, newRequest, png, refusedWith } from './media-site.js';

const T = { timeout: 180_000 };
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};

let t;
let core;
let store;
let colour = 0;

before(async () => {
  t = await mediaSites({ ids: ['a'], sources: [SOURCE] });
  core = t.operator;
  store = openStore((await t.runtime.siteSettings('a')).store);
});
after(() => t?.close());

const stored = async () => t.upload('a', await png(60, 20, { r: 5, g: 9, b: (colour += 1) }));
async function created(path, more = {}) {
  const file = await stored();
  const { item } = await core.media.create({ site: 'a', request: newRequest(), path, file, ...more });
  return { item, file };
}
const change = ({ id, rev }) => ({ site: 'a', request: newRequest(), item: `~${id}`, rev });
const trashed = async (item) => (await core.media.trash(change(item))).item;
const list = async (more = {}) => (await core.media.list({ site: 'a', ...more })).items.map(({ path }) => path);
const codeOf = async (work) => (await refusedWith(work)).code;

const wait = (operation) => core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 });
const ok = (operation) =>
  assert.equal(operation.state, 'succeeded', JSON.stringify([operation.error, operation.result]));
/** Syncs the whole site as these pages: page id → body. */
async function push(pages) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body)).toString('base64'),
  }));
  const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
  return wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
}
const releases = async () => {
  const { preview, live } = await core.sites.status({ site: 'a' });
  return { preview: preview?.site_release ?? null, live: live?.site_release ?? null };
};
const preview = async (pages = null) =>
  wait(await core.channels.preview({ site: 'a', pages, expect: { preview: (await releases()).preview } }));
const publish = async (pages) =>
  wait(await core.channels.publish({ site: 'a', pages, expect: { preview: (await releases()).preview } }));
/** Every problem an operation tells, whatever stage it stopped at. */
const problemsIn = (operation) => JSON.stringify([operation.error, operation.result]);

describe('an item in the trash', () => {
  let arm;
  let file;
  before(async () => {
    const made = await created('list/old-arm', { tags: ['only-arm'], alt: 'An arm.' });
    file = made.file;
    arm = (await core.media.move({ ...change(made.item), to: 'list/arm' })).item;
    await created('list/leg');
    arm = await trashed(arm);
  });

  test('says so, keeps all it had, and is found by every name', async () => {
    assert.deepEqual(
      [arm.state, arm.trashed.by, arm.aliases, arm.rev],
      ['trashed', 'operator:cli', ['list/old-arm'], 4],
    );
    for (const item of ['list/arm', 'list/old-arm', `~${arm.id}`]) {
      assert.deepEqual(await core.media.get({ site: 'a', item }), arm);
    }
  });

  test('is in no list, folder, tag or suggestion, and in the list of the trash', async () => {
    assert.deepEqual(await list({ folder: 'list' }), ['list/leg']);
    assert.deepEqual(await list({ query: 'arm' }), []);
    assert.deepEqual(await list({ trashed: true }), ['list/arm']);
    assert.deepEqual((await core.media.tags({ site: 'a' })).tags, []);
    assert.equal((await core.media.tree({ site: 'a', folder: 'list' })).items, 1);
    const { names } = await core.media.resolve({ site: 'a', names: ['list/arn', 'list/old-arm'] });
    assert.ok(!names[0].near.some((name) => name.includes('arm')), names[0].near.join());
    assert.deepEqual([names[1].item.id, names[1].item.state], [arm.id, 'trashed']);
  });

  test('takes no edit, move or version, by any of its names', async () => {
    for (const item of ['list/arm', 'list/old-arm', `~${arm.id}`]) {
      const input = () => ({ ...change(arm), item });
      assert.equal(await codeOf(core.media.edit({ ...input(), title: 'New' })), 'CATALOG_ITEM_TRASHED');
      assert.equal(await codeOf(core.media.move({ ...input(), to: 'list/new' })), 'CATALOG_ITEM_TRASHED');
      const version = { ...input(), file: await stored() };
      assert.equal(await codeOf(core.media.addVersion(version)), 'CATALOG_ITEM_TRASHED');
    }
    assert.deepEqual(await core.media.get({ site: 'a', item: 'list/arm' }), arm);
  });

  test('keeps its names from others, whatever their file; the plan and the refusals tell where they are', async () => {
    const leg = await core.media.get({ site: 'a', item: 'list/leg' });
    for (const path of ['list/arm', 'list/old-arm']) {
      for (const taken of [file, await stored()]) {
        const plan = await core.media.createPlan({ site: 'a', files: [{ path, file: taken }] });
        const met = { id: arm.id, path: 'list/arm' };
        assert.deepEqual(plan.files, [{ outcome: 'trashed', item: met, problem: null }]);
        const refused = await refusedWith(core.media.create({ site: 'a', request: newRequest(), path, file: taken }));
        assert.equal(refused.code, 'MEDIA_NAME_TRASHED');
        assert.match(refused.message, /"list\/arm", which is in the trash/);
      }
      assert.equal(await codeOf(core.media.move({ ...change(leg), to: path })), 'MEDIA_NAME_TRASHED');
    }
  });

  test('is no duplicate: its file may be another picture', async () => {
    const plan = await core.media.createPlan({ site: 'a', files: [{ path: 'list/again', file }] });
    assert.equal(plan.files[0].outcome, 'new');
    const input = { site: 'a', request: newRequest(), path: 'list/again', file };
    assert.equal((await core.media.create(input)).outcome, 'created');
  });

  test('comes back as it was', async () => {
    const { item, outcome } = await core.media.restore(change(arm));
    assert.equal(outcome, 'changed');
    assert.deepEqual(item, { ...arm, state: 'active', trashed: null, rev: arm.rev + 1 });
    assert.ok((await list()).includes('list/arm'));
    assert.deepEqual(await list({ trashed: true }), []);
  });
});

test('the trash lists what was put there last first, a page at a time', async () => {
  for (const name of ['trash/a', 'trash/b', 'trash/c']) await trashed((await created(name)).item);
  const first = { site: 'a', trashed: true, folder: 'trash', order: 'newest', limit: 2 };
  const page = await core.media.list(first);
  const rest = await core.media.list({ ...first, cursor: page.cursor });
  const all = [...page.items, ...rest.items];
  const byTime = [...all].sort((a, b) => (a.trashed.at === b.trashed.at ? 0 : a.trashed.at > b.trashed.at ? -1 : 1));
  assert.deepEqual([all, all.length, page.total], [byTime, 3, 3]);
  const elsewhere = { ...first, trashed: undefined, cursor: page.cursor };
  assert.equal(await codeOf(core.media.list(elsewhere)), 'CURSOR_INVALID');
});

describe('requests', () => {
  test('the same request has its first answer, also after a restore; a new one changes nothing twice', async () => {
    const { item } = await created('ask/one');
    const input = change(item);
    const first = await core.media.trash(input);
    assert.deepEqual([first.outcome, first.item.rev], ['changed', item.rev + 1]);
    assert.deepEqual(await core.media.trash(input), first);
    for (const rev of [item.rev, first.item.rev]) {
      const again = await core.media.trash({ ...change(item), rev });
      assert.deepEqual([again.outcome, again.item], ['unchanged', first.item]);
    }
    const back = await core.media.restore(change(first.item));
    assert.deepEqual((await core.media.restore(change(item))).outcome, 'unchanged');
    assert.deepEqual(await core.media.trash(input), first, 'its record, not a second trash');
    assert.deepEqual(await core.media.get({ site: 'a', item: 'ask/one' }), back.item);
  });

  test('another revision is refused, and an input without one', async () => {
    const { item } = await created('ask/two');
    const { item: edited } = await core.media.edit({ ...change(item), title: 'Later' });
    assert.equal(await codeOf(core.media.trash(change(item))), 'CATALOG_ITEM_CHANGED');
    const { rev: _, ...without } = change(edited);
    assert.equal(await codeOf(core.media.trash(without)), 'INVALID_INPUT');
    const { rev } = await trashed(edited);
    assert.equal(await codeOf(core.media.restore({ ...change(edited), rev: rev - 1 })), 'CATALOG_ITEM_CHANGED');
  });

  test('a change saved before the trash is still answered by its request', async () => {
    const { item } = await created('ask/three');
    const input = { ...change(item), title: 'Before' };
    const first = await core.media.edit(input);
    await trashed(first.item);
    assert.deepEqual(await core.media.edit(input), first);
  });

  test('only who may change the item puts it in the trash; one that may not be read is unknown', async () => {
    const { item } = await created('ask/locked');
    const refuse = (action) => (place, asked) => place.path === 'ask/locked' && (action === 'read' || asked === action);
    try {
      for (const procedure of ['trash', 'restore']) {
        accessTestHooks.refuses = refuse('write');
        assert.equal(await codeOf(core.media[procedure](change(item))), 'ROLE_FORBIDS');
        accessTestHooks.refuses = refuse('read');
        assert.equal(await codeOf(core.media[procedure](change(item))), 'MEDIA_ITEM_UNKNOWN');
      }
    } finally {
      accessTestHooks.refuses = undefined;
    }
    await trashed(item);
    accessTestHooks.refuses = refuse('read');
    try {
      assert.ok(!(await list({ trashed: true })).includes('ask/locked'));
      const input = { site: 'a', request: newRequest(), path: 'ask/locked', file: await stored() };
      assert.equal(await codeOf(core.media.create(input)), 'ROLE_FORBIDS');
    } finally {
      accessTestHooks.refuses = undefined;
    }
  });
});

describe('pages', { concurrency: 1 }, () => {
  let arm;
  let leg;
  const boundTo = async (channel, id) =>
    Object.keys((await entriesAt(store, channel))[id].metadata.assets?.versions ?? {});

  before(async () => {
    arm = (await created('signs/arm')).item;
    leg = (await created('signs/former-leg')).item;
    leg = (await core.media.move({ ...change(leg), to: 'signs/leg' })).item;
  });

  test('a trash is refused while the preview or the live site shows the item, and names the pages', T, async () => {
    ok(await push({ home: 'Hello.', one: '![x](asset:signs/arm)' }));
    ok(await preview());
    const shown = await refusedWith(core.media.trash(change(arm)));
    assert.deepEqual([shown.code, shown.category], ['MEDIA_ITEM_IN_USE', 'conflict']);
    assert.match(shown.message, /A page shows it: \/one \(preview\)\./);
    ok(await publish(['one', 'home']));
    ok(await push({ home: 'Hello.', one: 'No picture.' }));
    ok(await preview());
    assert.match((await refusedWith(core.media.trash(change(arm)))).message, /\/one \(live\)/);
    assert.equal((await core.media.get({ site: 'a', item: 'signs/arm' })).state, 'active');
    ok(await publish(['one']));
    arm = await trashed(arm);
    assert.equal(arm.state, 'trashed');
  });

  const NAMES = { path: () => 'signs/leg', 'former path': () => 'signs/former-leg', id: () => `~${leg.id}` };
  for (const [by, nameOf] of Object.entries(NAMES)) {
    test(`a page synced before the trash, by ${by}: no preview, check or later sync takes it`, T, async () => {
      ok(await push({ home: 'Hello.', one: 'No picture.', two: `![x](asset:${nameOf()})` }));
      leg = await trashed(leg);
      const before = await releases();
      const stopped = await preview(['two']);
      assert.notEqual(stopped.state, 'succeeded');
      assert.match(problemsIn(stopped), /CONTENT_ASSET_TRASHED/);
      const typed = by === 'id' ? `'${nameOf()}'` : nameOf(); // a shell would take ~ for a folder
      assert.ok(problemsIn(stopped).includes(`foliwake asset restore ${typed}\``), problemsIn(stopped));
      assert.deepEqual(await releases(), before);
      const { diagnostics } = await core.content.validate({ site: 'a', input: { kind: 'workspace' } });
      assert.ok(
        diagnostics.some(({ code }) => code === 'CONTENT_ASSET_TRASHED'),
        'page check',
      );
      const synced = await push({ home: 'Hello, again.', one: 'No picture.', two: `![x](asset:${nameOf()})` });
      assert.equal(synced.state, 'failed');
      assert.match(problemsIn(synced), /CONTENT_ASSET_TRASHED/);
      leg = (await core.media.restore(change(leg))).item;
      ok(await push({ home: 'Hello.', one: 'No picture.', two: `![x](asset:${nameOf()})` }));
      ok(await preview(['two']));
      assert.deepEqual(await boundTo('preview', 'two'), [`${leg.id}@1`]);
      ok(await push({ home: 'Hello.', one: 'No picture.' }));
      ok(await preview());
    });
  }

  test('a picture put in the trash while a sync runs is not selected; the same sync again tells it', T, async () => {
    const { item } = await created('signs/during');
    const site = await t.runtime.siteSettings('a');
    const pushed = { home: 'Hello.', five: 'Text.\n\n![x](asset:signs/during)' };
    // Its files are there; the sync that brought them is made again, with a change between its reading and selection.
    ok(await push(pushed));
    const before = (await core.sources.list({ site: 'a' })).sources[0].selected;
    const inputs = liveSyncInputs(site);
    let reads = 0;
    const { read } = inputs.assets.catalog;
    const assets = { ...inputs.assets, catalog: { read: () => ((reads += 1), read()) } };
    const registry = await loadRegistry();
    const syncing = (beforeSelect) =>
      syncSource(site, 'content', { ...inputs, assets, registry, env: process.env, hooks: { beforeSelect } });
    const raced = await syncing(async () => {
      assert.equal(reads, 1);
      await trashed(item);
    });
    assert.deepEqual([raced.accepted, raced.status, raced.code], [false, 'rejected', 'CONTENT_ASSET_TRASHED']);
    assert.equal(reads, 2, 'one read inside the selection');
    const [problem] = raced.diagnostics.filter(({ code }) => code === 'CONTENT_ASSET_TRASHED');
    assert.match(problem.fix, /foliwake asset restore signs\/during/);
    assert.deepEqual((await core.sources.list({ site: 'a' })).sources[0].selected, before);
    await core.media.restore(change(await core.media.get({ site: 'a', item: 'signs/during' })));
    assert.equal((await syncing()).accepted, true);
  });

  test('a revision that is still to come does not pass by the uses', T, async () => {
    const { item } = await created('signs/ahead');
    ok(await push({ home: 'Hello.', seven: '![x](asset:signs/ahead)' }));
    ok(await preview(['seven']));
    const ahead = { ...change(item), rev: item.rev + 1 };
    assert.equal(await codeOf(core.media.trash(ahead)), 'MEDIA_ITEM_IN_USE');
    const { item: free } = await created('signs/ahead-free');
    assert.equal(await codeOf(core.media.trash({ ...change(free), rev: free.rev + 1 })), 'CATALOG_ITEM_CHANGED');
  });

  test('an entry that lands late: the refusal for uses settles nothing, another revision does', T, async () => {
    const { item } = await created('signs/slow');
    ok(await push({ home: 'Hello.', six: '![x](asset:signs/slow)' }));
    ok(await preview(['six']));
    // The first try stopped before anybody saw its entry; the picture is on a page since.
    const input = { site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev };
    assert.equal(await codeOf(core.media.trash(input)), 'MEDIA_ITEM_IN_USE');
    assert.equal((await core.media.request({ site: 'a', request: input.request })).state, 'unknown');
    const changes = [{ op: 'item.trash', item: item.id, expect: { rev: item.rev } }];
    await writeCandidate(store, { org: 'default', site: 'a' }, changes, { id: input.request, by: 'operator:cli' });
    assert.equal((await core.media.request({ site: 'a', request: input.request })).state, 'pending');
    assert.deepEqual((await core.media.trash(input)).item.state, 'trashed');
    const back = (await core.media.restore(change(await core.media.get({ site: 'a', item: 'signs/slow' })))).item;
    assert.equal(await codeOf(core.media.trash({ ...change(back), rev: item.rev })), 'CATALOG_ITEM_CHANGED');
  });

  test('a trash sent before a crash ends after a preview that shows the item, and the page goes on', T, async () => {
    const { item } = await created('signs/late');
    ok(await push({ home: 'Hello.', one: 'No picture.', three: '![x](asset:signs/late)' }));
    // What a server leaves that asked for the uses, stored the entry and stopped before the root.
    const request = newRequest();
    const changes = [{ op: 'item.trash', item: item.id, expect: { rev: item.rev } }];
    await writeCandidate(store, { org: 'default', site: 'a' }, changes, { id: request, by: 'operator' });
    ok(await preview());
    assert.deepEqual(await boundTo('preview', 'three'), [`${item.id}@1`]);
    const reviewed = (await releases()).preview;

    await created('signs/next'); // adopts it
    const now = await core.media.get({ site: 'a', item: 'signs/late' });
    assert.equal(now.state, 'trashed');
    const answer = await core.media.trash({ site: 'a', request, item: `~${item.id}`, rev: item.rev });
    assert.deepEqual([answer.outcome, answer.item], ['changed', now], 'asked again: its record, not the uses');
    assert.equal((await core.media.trash(change(now))).outcome, 'unchanged');

    ok(await wait(await core.channels.publish({ site: 'a', pages: ['three'], expect: { preview: reviewed } })));
    assert.deepEqual(await boundTo('live', 'three'), [`${item.id}@1`], 'the reviewed page went live as reviewed');
    assert.equal((await core.media.uses({ site: 'a', item: 'signs/late' })).live.pages, 1);
    assert.match(problemsIn(await preview(['three'])), /CONTENT_ASSET_TRASHED/, 'a new preview binds it no more');
  });

  test('a rollback to a release that shows an item in the trash works, and says where it stands', T, async () => {
    const { item } = await created('signs/back');
    ok(await push({ home: 'Hello.', four: '![x](asset:signs/back)' }));
    ok(await preview(['four']));
    ok(await publish(['four']));
    const to = (await releases()).live;
    ok(await push({ home: 'Hello.', four: 'No picture.' }));
    ok(await preview(['four']));
    ok(await publish(['four']));
    const gone = await trashed(item);
    const { live } = await releases();
    ok(await wait(await core.channels.rollback({ site: 'a', to, expect: { live } })));
    assert.deepEqual(await boundTo('live', 'four'), [`${item.id}@1`]);
    const { live: shown } = await core.media.uses({ site: 'a', item: 'signs/back' });
    assert.equal(shown.pages, 1);
    assert.equal((await core.media.trash(change(gone))).outcome, 'unchanged');
    // The revision a restore on its way would make: the item is active then, and the page shows it.
    const ahead = { ...change(gone), rev: gone.rev + 1 };
    assert.equal(await codeOf(core.media.trash(ahead)), 'MEDIA_ITEM_IN_USE');
    const back = await core.media.restore(change(gone));
    assert.equal(await codeOf(core.media.trash(change(back.item))), 'MEDIA_ITEM_IN_USE');
  });
});

test('a refusal names each page by the path of the channel that shows it', () => {
  const on = (path, shared = null) => ({ path, shared, versions: [1], link: null });
  const page = (more) => ({ id: 'p', title: null, path: '/new', shared: null, source: 'has', ...more });
  const said = (...pages) => inUse({ pages, total: pages.length }).coreError.message;
  assert.match(said(page({ live: on('/old'), preview: null })), /shows it: \/old \(live\)\./);
  assert.match(said(page({ live: on('/old'), preview: on('/new') })), /: \/old \(live\), \/new \(preview\)\./);
  assert.match(said(page({ live: on('/new'), preview: on('/new') })), /: \/new \(live and preview\)\./);
  const header = page({ shared: 'header', live: on('/parts/a', 'header'), preview: on('/parts/b', 'header') });
  assert.match(said(header), /: the header of the site \(live and preview\)\./);
  const became = page({ shared: 'header', live: on('/new'), preview: null });
  assert.match(said(became), /: \/new \(live\)\./, 'on the live site it is a page of its own');
});
