// Invariants of catalog pictures in the storage graph screen: a version and its private original are one card, whoever
// uses it; the state of the card is that of the original, and what is wrong says what it means; what the release bound
// and what the catalog says now are never mixed. Pure modules, no browser.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { drawnGraph, onlyProblems, picturesOf } = await importSource('screens/graph/drawn-graph.ts');
const text = await importSource('screens/graph/graph-text.ts');
const { nowText, versionChange } = await importSource('screens/graph/graph-item-text.ts');
const EXAMPLE = JSON.parse(await readFile(new URL('../fixtures/inspect/graph-example.json', import.meta.url), 'utf8'));

const ID = 'as_00000000000000000001';
const LIVE = { reasons: [{ reason: 'live' }], reasonCount: 1, counts: { live: 1 } };
const LIVE_AND_PREVIEW = { reasons: [], reasonCount: 2, counts: { live: 1, preview: 1 } };
const USES_KEY = 'bindings/v1/assets/uses/abc.json';

const version = (n, item = {}, over = {}) => ({
  id: `item:${ID}@${n}`,
  kind: 'item',
  column: 2,
  item: { id: ID, version: n, kind: 'image', ext: 'png', bytes: 501_220, ...item },
  names: [`asset:~${ID}`, 'asset:signals/arm-left'],
  nameCount: 2,
  presence: 'not-applicable',
  ...over,
});
const original = (file, over = {}) => ({
  id: `object:private/${file}.png`,
  kind: 'object',
  column: 3,
  roles: ['original'],
  key: `private/${file}.png`,
  presence: 'present',
  size: 501_220,
  referencedBy: LIVE,
  ...over,
});
const uses = (over = {}) => ({
  id: `object:${USES_KEY}`,
  kind: 'object',
  column: 3,
  roles: ['uses'],
  key: USES_KEY,
  presence: 'present',
  size: 300,
  referencedBy: LIVE,
  ...over,
});
const gone = { presence: 'missing', size: null, problems: [{ code: 'OBJECT_MISSING' }] };
const line = (from, to, kind) => ({ id: `${from}→${to}#${kind}`, from, to, kind });

const pageNodes = (id) => [
  { id: `page:${id}`, kind: 'page', column: 0, label: id, path: `/${id}`, inRelease: true, presence: 'not-applicable' },
  { id: `entry:${id}`, kind: 'entry', column: 1, presence: 'not-applicable' },
];

/** Pages bound to the first version of `nodes`; `lines`: more lines. */
function documentOf(nodes, { pages = ['one', 'two'], lines = [], ...over } = {}) {
  const bound = nodes.find((node) => node.item);
  const edges = pages.flatMap((id) => [
    line(`page:${id}`, `entry:${id}`, 'record'),
    line(`entry:${id}`, bound.id, 'binds'),
  ]);
  return { ...EXAMPLE, nodes: [...pages.flatMap(pageNodes), ...nodes], edges: [...edges, ...lines], ...over };
}
const joined = (item, file) => line(item.id, file.id, 'original');
const cardOf = (drawn, id) => drawn.cards.find((card) => card.id === id);

test('a version and its original are one card, with a line from every page that uses it', () => {
  const [item, file] = [version(2), original('a')];
  const drawn = drawnGraph(documentOf([item, file], { lines: [joined(item, file)] }));
  const card = cardOf(drawn, item.id);
  assert.deepEqual(card.members, [item, file]);
  assert.ok(!drawn.cards.some(({ kind }) => kind === 'original'));
  assert.deepEqual(card.pages, ['one', 'two']);
  assert.equal(drawn.lines.filter(({ to }) => to === item.id).length, 2);
  assert.equal(text.cardTitle(card), 'signals/arm-left', 'a path tells more than an ID');
  assert.equal(text.cardOverline(card), 'Catalog picture · version 2');
  assert.equal(text.cardState(card), 'Original: present · 501 kB');
  assert.deepEqual(text.keptBy(card), ['The live version']);
});

test('two versions with the same bytes both show their original', () => {
  const [two, four, file] = [version(2), version(4), original('a', { presence: 'missing', size: null })];
  const drawn = drawnGraph(documentOf([two, four, file], { lines: [joined(two, file), joined(four, file)] }));
  assert.deepEqual([cardOf(drawn, two.id).state, cardOf(drawn, four.id).state], ['missing', 'missing']);
});

test('one version with two originals, as two records say: both are in the card, whichever is missing', () => {
  const [item, one, two] = [version(2, {}, { problems: [{ code: 'MERGE_CONFLICT' }] }), original('a'), original('b')];
  for (const [first, second] of [
    [{ ...one, ...gone }, two],
    [one, { ...two, ...gone }],
  ]) {
    const drawn = drawnGraph(documentOf([item, first, second], { lines: [joined(item, first), joined(item, second)] }));
    const card = cardOf(drawn, item.id);
    assert.deepEqual([card.members.length, card.state], [3, 'missing']);
    assert.equal(text.cardState(card), 'Original: missing');
  }
});

test('more than five pictures of the same pages share a card; one that is missing is told by name', () => {
  const many = (count) =>
    Array.from({ length: count }, (_, i) => {
      const id = `as_${String(i + 10).padStart(20, '0')}`;
      const item = { ...version(1, { id }), id: `item:${id}@1`, names: [`asset:p/${i}`] };
      return [item, original(`f${i}`, i === 2 ? gone : {})];
    });
  const drawnOf = (pairs) => {
    const nodes = pairs.flat();
    const lines = pairs.flatMap(([item, file]) => [joined(item, file), line('entry:one', item.id, 'binds')]);
    return drawnGraph(documentOf(nodes, { pages: ['one'], lines }));
  };
  assert.equal(drawnOf(many(5)).cards.filter(({ kind }) => kind === 'item').length, 5);
  const [card, ...more] = drawnOf(many(6)).cards.filter(({ kind }) => kind === 'item');
  assert.deepEqual([more.length, card.members.length, card.state], [0, 12, 'missing']);
  assert.equal(text.cardTitle(card), 'Catalog pictures');
  assert.equal(text.cardState(card), '1 of 6 originals missing');
  assert.deepEqual(text.keptBy(card), ['The live version']);
});

test('many pictures: each has its own state, key and advice, and the group says none of them', () => {
  const versions = [1, 2, 3, 4, 5, 6].map((i) => `as_${String(i).padStart(20, '0')}`);
  const pairs = versions.map((id, i) => {
    const current = { now: { title: id, path: `p/${i}`, version: i === 0 ? 2 : 1 } };
    const item = { ...version(1, { id, ...current }), id: `item:${id}@1`, names: [`asset:p/${i}`] };
    return [item, original(`f${i}`, { referencedBy: LIVE_AND_PREVIEW, ...(i === 0 || i === 4 ? gone : {}) })];
  });
  const lines = pairs.flatMap(([item, file]) => [joined(item, file), line('entry:one', item.id, 'binds')]);
  const graph = documentOf(pairs.flat(), { pages: ['one'], lines });
  const card = drawnGraph(graph).cards.find(({ kind }) => kind === 'item');
  assert.deepEqual(text.problemTexts(card, graph), []);
  const pictures = picturesOf(card, graph);
  assert.deepEqual(
    pictures.map(({ members }) => members.map(({ id }) => id)),
    [0, 4, 1, 2, 3, 5].map((i) => pairs[i].map(({ id }) => id)),
    'those with a problem first, each with its own file',
  );
  const said = pictures.map((picture) => text.problemTexts(picture, graph).join(' '));
  assert.match(said[0], AGAIN);
  assert.doesNotMatch(said[0], /Media page/, 'a newer version is current: nothing to replace');
  assert.match(said[1], FIRST);
  assert.deepEqual(said.slice(2), ['', '', '', '']);
});

// Item A is version 2 in both releases, with another file in each; `other`: an item of now that uses the former file.
for (const formerIsUsed of [false, true]) {
  test(`one version with another file before${formerIsUsed ? ', which another picture uses now' : ''}`, () => {
    const id = 'as_00000000000000000009';
    const [item, other] = [version(2), { ...version(1, { id }), id: `item:${id}@1` }];
    const [file, former] = [original('y'), original('x', formerIsUsed ? gone : { presence: 'unchecked', size: null })];
    const lines = [joined(item, file), ...(formerIsUsed ? [joined(other, former)] : [])];
    const baseEdges = [joined(item, former)];
    const diff = {
      state: 'complete',
      nodes: {
        added: [file.id],
        removed: formerIsUsed ? [] : [former.id],
        changed: [{ id: item.id, fields: ['assets'] }],
      },
      edges: { added: [lines[0].id], removed: [baseEdges[0].id] },
      baseNodes: formerIsUsed ? [] : [former],
      baseEdges,
    };
    const nodes = formerIsUsed ? [item, file, other, former] : [item, file];
    const drawn = drawnGraph(documentOf(nodes, { lines, diff }));
    assert.deepEqual(cardOf(drawn, item.id).members, [item, file]);
    assert.equal(cardOf(drawn, item.id).state, 'ok');
    if (formerIsUsed) assert.equal(cardOf(drawn, other.id).state, 'missing');
    else assert.equal(cardOf(drawn, former.id).change, 'removed');
  });
}

const AGAIN = /cannot be published before a new preview/;
const FIRST = /so replace the picture on the Media page first/;
const other = { size: 7, problems: [{ code: 'OBJECT_SIZE_DIFFERS' }] };
const now = (n) => ({ now: { title: 'Arm', path: 'signals/arm', version: n } });
const ORIGINALS = {
  present: [{}, {}, 'ok', 'Original: present', []],
  'gone, the current version': [gone, now(2), 'missing', 'Original: missing', [AGAIN, FIRST]],
  'gone, a former version': [gone, now(3), 'missing', 'Original: missing', [AGAIN]],
  'gone, the catalog unread': [gone, {}, 'missing', 'Original: missing', [AGAIN, /If it is still/]],
  'another file': [other, now(3), 'replaced', 'Original: other file in its place', [AGAIN]],
  'not checked': [{ presence: 'unchecked', size: null }, {}, 'unchecked', 'Original: not checked', []],
  'no answer': [{ presence: 'failed', size: null }, {}, 'failed', 'Original: check failed', []],
};
for (const [what, [over, item, state, said, meaning]] of Object.entries(ORIGINALS)) {
  test(`an original: ${what}`, () => {
    const [node, file] = [version(2, item), original('a', { referencedBy: LIVE_AND_PREVIEW, ...over })];
    const graph = documentOf([node, file], { lines: [joined(node, file)] });
    const drawn = drawnGraph(graph);
    const card = cardOf(drawn, node.id);
    assert.equal(card.state, state);
    assert.ok(text.cardState(card).startsWith(said), text.cardState(card));
    const problems = text.problemTexts(card, graph).join(' ');
    for (const part of meaning) assert.match(problems, part);
    if (!meaning.includes(FIRST) && what.includes('former')) assert.doesNotMatch(problems, FIRST);
    const isProblem = ['missing', 'replaced', 'failed'].includes(state);
    assert.equal(onlyProblems(drawn).cards.includes(card), isProblem);
  });
}

test('a uses record of pictures that is gone says what it means; one of collections speaks for itself', () => {
  const missing = { presence: 'missing', size: null, problems: [{ code: 'RECORD_MISSING' }] };
  const graphOf = (node) => documentOf([version(2), node]);
  const cardFor = (node) => cardOf(drawnGraph(graphOf(node)), node.id);
  const textsOf = (node) => text.problemTexts(cardFor(node), graphOf(node)).join(' ');
  const record = uses({ ...missing, referencedBy: LIVE_AND_PREVIEW });
  const pictures = cardFor(record);
  assert.deepEqual([pictures.kind, pictures.state], ['asset-uses', 'missing']);
  assert.match(textsOf(record), AGAIN);
  const key = 'bindings/v1/entities/uses/abc.json';
  const entries = uses({ ...missing, id: `object:${key}`, key, referencedBy: LIVE_AND_PREVIEW });
  assert.equal(cardFor(entries).kind, 'uses');
  assert.doesNotMatch(textsOf(entries), AGAIN);
});

// Only what the graph knows: a new preview is needed when the present release is shown and the present preview uses
// the very file; the copies are called present when each of them was found.
const live = { ...EXAMPLE.release, current: true };
const SHOWN = {
  'live, and the preview uses it': [{ release: live }, LIVE_AND_PREVIEW, true],
  'live, and the preview uses another': [{ release: live }, LIVE, false],
  'an earlier release': [{ release: { ...live, current: false } }, LIVE_AND_PREVIEW, false],
  'the preview': [{ channel: 'preview' }, LIVE, true],
};
for (const [what, [over, referencedBy, isNeeded]] of Object.entries(SHOWN)) {
  test(`a missing original, shown in ${what}: a new preview is ${isNeeded ? '' : 'not '}called for`, () => {
    const [node, file] = [version(2, now(2)), original('a', { ...gone, referencedBy })];
    const copyOf = (presence) => ({ ...original('c'), id: 'object:media/c.webp', roles: ['image-copy'], presence });
    for (const presence of ['present', 'missing', 'unchecked']) {
      const lines = [joined(node, file), line('entry:one', 'object:media/c.webp', 'lists')];
      const graph = documentOf([node, file, copyOf(presence)], { lines, ...over });
      const said = text.problemTexts(cardOf(drawnGraph(graph), node.id), graph).join(' ');
      assert.equal(AGAIN.test(said), isNeeded, said);
      assert.equal(FIRST.test(said), isNeeded, said);
      assert.equal(/copies in this release are present/.test(said), presence === 'present', said);
      assert.doesNotMatch(said, /[Vv]isitors/);
    }
  });
}

test('version 3 in the place of version 2: two cards, each names the other version', () => {
  const [before, after] = [version(2, {}, { names: undefined }), version(3)];
  const [old, file] = [original('a', { presence: 'unchecked', size: null }), original('b')];
  const baseEdges = [line('entry:one', before.id, 'binds'), joined(before, old)];
  const lines = [joined(after, file)];
  const diff = {
    state: 'complete',
    base: 'sr_1',
    target: 'sr_2',
    nodes: {
      added: [after.id, file.id],
      removed: [before.id, old.id],
      changed: [{ id: 'entry:one', fields: ['rendering', 'assets'] }],
    },
    edges: { added: [`entry:one→${after.id}#binds`, lines[0].id], removed: baseEdges.map(({ id }) => id) },
    baseNodes: [before, old],
    baseEdges,
  };
  const graph = documentOf([after, file], { pages: ['one'], lines, diff });
  const drawn = drawnGraph(graph);
  const [was, is] = [cardOf(drawn, before.id), cardOf(drawn, after.id)];
  assert.deepEqual([was.change, is.change, cardOf(drawn, 'entry:one').change], ['removed', 'added', 'changed']);
  assert.equal(versionChange(is, graph), 'Used here before: version 2 of this picture.');
  assert.equal(versionChange(was, graph), 'Used here now: version 3 of this picture.');
  assert.equal(text.cardTitle(was), ID, 'no reference was read, and none is made up');
  assert.deepEqual([was.pages, was.pagesBefore, is.pages], [[], ['one'], ['one']]);
});

test('what the catalog says now has words of its own, whatever it says', () => {
  const { item } = version(2);
  assert.match(nowText({ ...item, ...now(2) }, 'read'), /This version is the current one/);
  assert.match(nowText({ ...item, ...now(5) }, 'read'), /Version 5 is current/);
  assert.match(nowText(item, 'read'), /does not show this picture/);
  assert.match(nowText(item, 'unread'), /could not be read/);
  assert.match(nowText(item, 'not-allowed'), /Your role/);
  const renamed = { ...item, now: { title: 'New title', path: 'new/path', version: 2 } };
  const drawn = drawnGraph(documentOf([{ ...version(2), item: renamed }]));
  assert.equal(text.cardTitle(cardOf(drawn, version(2).id)), 'signals/arm-left', 'the card stays what was bound');
});
