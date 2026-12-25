// A decision of the media API holds at the place in the journal its entry gets (src/core/media/write.ts,
// docs/contracts/ media-catalog.md §3.1, §11). A server is killed after it sent the entry of a change and before its
// root write. The entry is stored already when another change is asked for, or lands after that one looked at the
// catalog; either way the second change adopts it, and must be decided on the state it left. One table over what is
// pending and what is asked next; every row runs in both orders. Killed processes, on the local SeaweedFS behind a
// proxy.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { ENTRY_KEY, ROOT_KEY } from '../catalog/journal-helpers.js';
import { mediaProcess } from './media-process.js';
import { mediaSites, newRequest, png, settled } from './media-site.js';
import { skipStore } from './storage-move-site.js';

/** `pending` and `asked`: a procedure and its input, given the row's item, its folder and a file nothing shows. */
const ROWS = [
  {
    name: 'the same file at the same path',
    pending: ({ at, file }) => ['create', { path: `${at}/one`, file }],
    asked: ({ at, file }) => ['create', { path: `${at}/one`, file }],
    answer: { outcome: 'unchanged', path: 'one' },
  },
  {
    name: 'the same file at another path',
    pending: ({ at, file }) => ['create', { path: `${at}/one`, file }],
    asked: ({ at, file }) => ['create', { path: `${at}/two`, file }],
    answer: { code: 'MEDIA_DUPLICATE', names: 'one' },
  },
  {
    name: 'the same file at another path, asked for twice on purpose',
    pending: ({ at, file }) => ['create', { path: `${at}/one`, file }],
    asked: ({ at, file }) => ['create', { path: `${at}/two`, file, allowDuplicate: true }],
    answer: { outcome: 'created', path: 'two' },
  },
  {
    name: 'a new item over a file that becomes the version of another',
    pending: ({ item, file }) => ['addVersion', { item: item.path, rev: item.rev, file }],
    asked: ({ at, file }) => ['create', { path: `${at}/two`, file }],
    answer: { code: 'MEDIA_DUPLICATE', names: 'item' },
  },
  {
    name: 'a version the item gets already',
    pending: ({ item, file }) => ['addVersion', { item: item.path, rev: item.rev, file }],
    asked: ({ item, file }) => ['addVersion', { item: item.path, rev: item.rev, file }],
    answer: { outcome: 'unchanged', path: 'item' },
  },
  {
    name: 'a path another item moves to',
    pending: ({ at, item }) => ['move', { item: item.path, rev: item.rev, to: `${at}/one` }],
    asked: ({ at, file }) => ['create', { path: `${at}/one`, file }],
    answer: { code: 'CATALOG_NAME_TAKEN' },
  },
  {
    name: 'an edit of a revision another edit takes',
    pending: ({ item }) => ['edit', { item: item.path, rev: item.rev, title: 'One' }],
    asked: ({ item }) => ['edit', { item: item.path, rev: item.rev, title: 'Two' }],
    answer: { code: 'CATALOG_ITEM_CHANGED' },
  },
];

let t;
let number = 0;
const stored = async () => t.upload('s', await png(20, 20, { r: 9, g: number >> 8, b: ++number % 256 }));

/** Where the killed server's entry is when the second change is asked for. */
const ORDERS = {
  'is stored': async (name, input) => {
    const root = t.proxy.hold('PUT', ROOT_KEY);
    const server = mediaProcess(t.project.file, name, input);
    await root.reached;
    await server.kill();
  },
  'lands after the look': async (name, input) => {
    const entry = t.proxy.hold('PUT', ENTRY_KEY);
    const server = mediaProcess(t.project.file, name, input);
    await entry.reached;
    await server.kill();
    t.proxy.rule('PUT', ENTRY_KEY, { before: () => entry.land() });
  },
};

function requireAnswer(got, { outcome, path, code, names }, at) {
  const shown = JSON.stringify(got);
  assert.equal(got.refused?.code ?? got.outcome, code ?? outcome, shown);
  if (path) assert.equal(got.item.path, `${at}/${path}`);
  if (names) assert.ok(got.refused.message.includes(`"${at}/${names}"`), shown);
}

describe('a change asked for while the entry of a killed server is pending', { skip: skipStore }, () => {
  before(async () => {
    t = await mediaSites({ ids: ['s'], faulty: true });
  });
  after(() => t?.close());

  for (const [order, leave] of Object.entries(ORDERS)) {
    for (const [index, row] of ROWS.entries()) {
      test(`${row.name}: the entry ${order}`, { timeout: 120_000 }, async () => {
        const at = `${order.replaceAll(' ', '-')}/row-${index}`;
        const first = { site: 's', request: newRequest(), path: `${at}/item`, file: await stored() };
        const { item } = await t.author.media.create(first);
        const given = { at, item, file: await stored() };
        const [pending, input] = row.pending(given);
        const killed = { ...input, site: 's', request: newRequest() };
        await leave(pending, killed);
        const [asked, next] = row.asked(given);
        const got = await settled(t.author.media[asked]({ ...next, site: 's', request: newRequest() }));
        t.proxy.clear();
        requireAnswer(got, row.answer, at);
        const { state } = await t.author.media.request({ site: 's', request: killed.request });
        assert.equal(state, 'applied', 'the pending change was completed');
      });
    }
  }
});
