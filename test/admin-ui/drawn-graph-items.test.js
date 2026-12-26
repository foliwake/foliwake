// Invariants of catalog pictures in the storage graph screen: a version and its private original are one card, whoever
// uses it; the state of the card is that of the original, and what is wrong says what it means; what the release bound
// and what the catalog says now are never mixed. Pure modules, no browser.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { drawnGraph, onlyProblems } = await importSource('screens/graph/drawn-graph.ts');
const text = await importSource('screens/graph/graph-text.ts');
const { nowText, versionChange } = await importSource('screens/graph/graph-item-text.ts');
const EXAMPLE = JSON.parse(await readFile(new URL('../fixtures/inspect/graph-example.json', import.meta.url), 'utf8'));

const ID = 'as_00000000000000000001';
const LIVE = { reasons: [{ reason: 'live' }], reasonCount: 1, counts: { live: 1 } };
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

const AGAIN = /cannot be published again until it is previewed anew/;
const FIRST = /replace the picture on the Media page first/;
const gone = { presence: 'missing', size: null, problems: [{ code: 'OBJECT_MISSING' }] };
const other = { size: 7, problems: [{ code: 'OBJECT_SIZE_DIFFERS' }] };
const now = (n) => ({ now: { title: 'Arm', path: 'signals/arm', version: n } });
const ORIGINALS = {
  present: [{}, {}, 'ok', 'Original: present', []],
  'gone, the current version': [gone, now(2), 'missing', 'Original: missing', [AGAIN, FIRST]],
  'gone, a former version': [gone, now(3), 'missing', 'Original: missing', [AGAIN]],
  'gone, the catalog unread': [gone, {}, 'missing', 'Original: missing', [AGAIN, /If this is still/]],
  'another file': [other, now(3), 'replaced', 'Original: other file in its place', [AGAIN]],
  'not checked': [{ presence: 'unchecked', size: null }, {}, 'unchecked', 'Original: not checked', []],
  'no answer': [{ presence: 'failed', size: null }, {}, 'failed', 'Original: check failed', []],
};
for (const [what, [over, item, state, said, meaning]] of Object.entries(ORIGINALS)) {
  test(`an original: ${what}`, () => {
    const [node, file] = [version(2, item), original('a', over)];
    const drawn = drawnGraph(documentOf([node, file], { lines: [joined(node, file)] }));
    const card = cardOf(drawn, node.id);
    assert.equal(card.state, state);
    assert.ok(text.cardState(card).startsWith(said), text.cardState(card));
    const problems = text.problemTexts(card).join(' ');
    for (const part of meaning) assert.match(problems, part);
    if (!meaning.includes(FIRST) && what.includes('former')) assert.doesNotMatch(problems, FIRST);
    const isProblem = ['missing', 'replaced', 'failed'].includes(state);
    assert.equal(onlyProblems(drawn).cards.includes(card), isProblem);
  });
}

test('a uses record of pictures that is gone says what it means; one of collections speaks for itself', () => {
  const missing = { presence: 'missing', size: null, problems: [{ code: 'RECORD_MISSING' }] };
  const cardFor = (node) => cardOf(drawnGraph(documentOf([version(2), node])), node.id);
  const pictures = cardFor(uses(missing));
  assert.deepEqual([pictures.kind, pictures.state], ['asset-uses', 'missing']);
  assert.match(text.problemTexts(pictures)[0], AGAIN);
  const key = 'bindings/v1/entities/uses/abc.json';
  const entries = cardFor(uses({ ...missing, id: `object:${key}`, key }));
  assert.equal(entries.kind, 'uses');
  assert.doesNotMatch(text.problemTexts(entries)[0], AGAIN);
});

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
