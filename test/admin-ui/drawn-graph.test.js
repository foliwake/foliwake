// What the storage graph screen draws from core's document (admin-ui/src/screens/graph): cards and lines, grouping,
// states, only problems, the layout, the words, and the graph in the address. Pure modules, no browser.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { around, drawnGraph, onlyProblems } = await importSource('screens/graph/drawn-graph.ts');
const { CARD_HEIGHT, layoutColumns } = await importSource('screens/graph/layout.ts');
const text = await importSource('screens/graph/graph-text.ts');
const { graphHash, parseRoute } = await importSource('routes.ts');

const EXAMPLE = JSON.parse(await readFile(new URL('../fixtures/inspect/graph-example.json', import.meta.url), 'utf8'));

const object = (name, role, over = {}) => ({
  id: `object:${name}`,
  kind: 'object',
  column: 2,
  roles: [role],
  key: `media/${name}`,
  presence: 'present',
  size: 1000,
  referencedBy: { reasons: [{ reason: 'live' }], reasonCount: 1 },
  ...over,
});
const missing = { presence: 'missing', size: null, problems: [{ code: 'OBJECT_MISSING' }] };

/** A document of pages, each with the objects it uses. */
function documentOf(uses, objects, over = {}) {
  const nodes = [];
  const edges = [];
  const line = (from, to, kind) => edges.push({ id: `${from}→${to}#${kind}`, from, to, kind });
  for (const [id, names] of Object.entries(uses)) {
    nodes.push({
      id: `page:${id}`,
      kind: 'page',
      column: 0,
      label: id,
      path: `/${id}`,
      inRelease: true,
      presence: 'not-applicable',
    });
    nodes.push({ id: `entry:${id}`, kind: 'entry', column: 1, presence: 'not-applicable' });
    line(`page:${id}`, `entry:${id}`, 'record');
    for (const name of names) line(`entry:${id}`, `object:${name}`, 'lists');
  }
  return { ...EXAMPLE, nodes: [...nodes, ...objects], edges, ...over };
}

const cardOf = (drawn, name) => drawn.cards.find((card) => card.members.some((node) => node.id === `object:${name}`));

describe('cards and lines', () => {
  test('the example document: page, record, body, release record and one copy; lines run left to right', () => {
    const drawn = drawnGraph(EXAMPLE);
    assert.deepEqual(
      drawn.cards.map((card) => [card.kind, card.column]),
      [
        ['page', 0],
        ['entry', 1],
        ['record', 1],
        ['body', 1],
        ['image-copy', 2],
      ],
    );
    const column = new Map(drawn.cards.map((card) => [card.id, card.column]));
    assert.equal(drawn.lines.length, 4);
    for (const line of drawn.lines) assert.ok(column.get(line.from) < column.get(line.to), line.id);
  });

  test('copies the same pages use are one card with a line from each page; other copies are not mixed in', () => {
    const copies = ['a1', 'a2', 'a3', 'b1', 'b2'].map((name) => object(name, 'image-copy'));
    const drawn = drawnGraph(documentOf({ one: ['a1', 'a2', 'a3', 'b1', 'b2'], two: ['a1', 'a2', 'a3'] }, copies));
    const shared = cardOf(drawn, 'a1');
    assert.equal(shared.members.length, 3);
    assert.deepEqual(shared.pages, ['one', 'two']);
    assert.equal(drawn.lines.filter((line) => line.to === shared.id).length, 2);
    assert.deepEqual(cardOf(drawn, 'b1').pages, ['one']);
    assert.equal(text.cardState(shared), '3 of 3 copies · 3.0 kB');
    assert.equal(text.cardOverline(shared), 'Used by 2 pages here');
    const record = drawn.cards.find((card) => card.kind === 'entry');
    assert.equal(text.cardTitle(record), 'one', 'a page record is named by its page');
  });

  test('one missing copy makes the card a problem, and says how many', () => {
    const copies = [object('a1', 'image-copy'), object('a2', 'image-copy', missing)];
    const card = cardOf(drawnGraph(documentOf({ one: ['a1', 'a2'] }, copies)), 'a1');
    assert.equal(card.state, 'missing');
    assert.equal(text.cardState(card), '1 of 2 copies missing');
  });

  test('files are named one by one until there are five of them', () => {
    const files = (count) =>
      Array.from({ length: count }, (_, i) => object(`f${i}`, 'data-file', { names: [`data/f${i}.csv`] }));
    const names = (list) => list.map((node) => node.id.slice('object:'.length));
    const few = drawnGraph(documentOf({ one: names(files(4)) }, files(4)));
    assert.equal(few.cards.filter((card) => card.kind === 'data-file').length, 4);
    assert.equal(text.cardTitle(cardOf(few, 'f0')), 'f0.csv');
    const many = drawnGraph(documentOf({ one: names(files(5)) }, files(5)));
    assert.equal(cardOf(many, 'f0').members.length, 5);
    assert.equal(text.cardTitle(cardOf(many, 'f0')), 'Data files');
  });

  test('a comparison: added, changed and removed; a removed object is never missing', () => {
    const base = object('old', 'image-copy', { presence: 'unchecked', size: null });
    const diff = {
      state: 'complete',
      base: 'sr_1',
      target: 'sr_2',
      nodes: { added: ['object:new'], removed: ['object:old'], changed: [{ id: 'entry:one', fields: ['rendering'] }] },
      baseNodes: [base],
      baseEdges: [{ id: 'x', from: 'entry:one', to: 'object:old', kind: 'lists' }],
    };
    const drawn = drawnGraph(documentOf({ one: ['new'] }, [object('new', 'image-copy')], { diff }));
    assert.equal(cardOf(drawn, 'new').change, 'added');
    assert.equal(cardOf(drawn, 'old').change, 'removed');
    assert.equal(text.cardState(cardOf(drawn, 'old')), 'Used by the version before');
    assert.equal(drawn.cards.find((card) => card.kind === 'entry').change, 'changed');
    assert.deepEqual(
      drawn.lines.filter((line) => line.removed).map((line) => line.to),
      ['object:old'],
    );
  });
});

describe('only problems', () => {
  test('the problem with the pages and records that lead to it, and nothing else', () => {
    const objects = [object('ok.svg', 'reference-image'), object('gone.svg', 'reference-image', missing)];
    const drawn = onlyProblems(drawnGraph(documentOf({ one: ['ok.svg'], two: ['gone.svg'] }, objects)));
    assert.deepEqual(
      drawn.cards.map((card) => card.id),
      ['page:two', 'entry:two', 'object:gone.svg'],
    );
    assert.equal(drawn.lines.length, 2);
  });

  test('an object that was not checked is no problem, and a graph without problems is empty', () => {
    const unchecked = object('a.svg', 'reference-image', { presence: 'unchecked', size: null });
    assert.deepEqual(onlyProblems(drawnGraph(documentOf({ one: ['a.svg'] }, [unchecked]))).cards, []);
  });
});

describe('layout', () => {
  test('cards of a column never overlap; the same graph has the same places; a shared card stands between its pages', () => {
    const names = Array.from({ length: 9 }, (_, i) => `f${i}.svg`);
    const objects = names.map((name) => object(name, 'reference-image'));
    const uses = { a: names.slice(0, 3), b: names.slice(3, 6), c: names.slice(6) };
    const drawn = drawnGraph(documentOf(uses, objects));
    const places = layoutColumns(drawn);
    assert.deepEqual(layoutColumns(drawn), places);
    for (const column of [0, 1, 2]) {
      const rows = drawn.cards.filter((card) => card.column === column).map((card) => places.get(card.id).y);
      rows.sort((a, b) => a - b).forEach((y, i) => i > 0 && assert.ok(y - rows[i - 1] >= CARD_HEIGHT));
    }
    const y = (name) => places.get(name).y;
    assert.ok(y('page:a') < y('page:b') && y('page:b') < y('page:c'));
  });

  test('what a card belongs to: up to its pages, down to its files, not across', () => {
    const { lines } = drawnGraph(EXAMPLE);
    assert.equal(around(lines, 'page:guide-start').lines.size, 4);
    const body = lines.find((line) => line.to.includes('blobs/')).to;
    assert.deepEqual([...around(lines, body).cards].sort(), [body, 'page:guide-start'].sort());
    assert.equal(around(lines, null).cards.size, 0);
  });
});

describe('words', () => {
  const card = (over) =>
    cardOf(drawnGraph(documentOf({ one: ['a.svg'] }, [object('a.svg', 'reference-image', over)])), 'a.svg');

  test('kept by: each kind once; nothing found is said as "looked at", never as unused', () => {
    const reasons = [{ reason: 'live' }, { reason: 'preview' }, { reason: 'operation', operation: 'op_1' }];
    const history = ['sr_1', 'sr_2'].map((siteRelease) => ({ reason: 'history', siteRelease }));
    const kept = card({ referencedBy: { reasons: [...reasons, ...history], reasonCount: 5 } });
    assert.deepEqual(text.keptBy(kept), [
      'The live version',
      'The current preview',
      '1 unfinished operation',
      '2 earlier versions',
    ]);
    const more = card({ referencedBy: { reasons: history, reasonCount: 40 } });
    assert.deepEqual(text.keptBy(more), ['More than 2 earlier versions']);
    assert.deepEqual(text.keptBy(card({ referencedBy: { reasons: [], reasonCount: 0 } })), []);
    const scope = text.keptByScope(EXAMPLE.coverage);
    assert.equal(scope, 'Looked at the live version and the preview. Older versions were not looked at.');
  });

  test('notices: quiet when all was read; else how much was not checked, and why', () => {
    assert.deepEqual(text.noticesOf(EXAMPLE), []);
    const presence = {
      ...EXAMPLE.coverage.presence,
      state: 'partial',
      checkable: 40,
      completed: 30,
      failed: 1,
      stoppedBy: 'phase-time',
    };
    const slow = text.noticesOf({ ...EXAMPLE, coverage: { ...EXAMPLE.coverage, presence } });
    assert.deepEqual(
      slow.map((one) => one.text),
      ['9 of 40 files not checked: the storage answers slowly.'],
    );
    const far = text.noticesOf({
      ...EXAMPLE,
      nodes: [],
      coverage: { ...EXAMPLE.coverage, release: 'beyond-capacity' },
    });
    assert.equal(far.length, 1);
    assert.match(far[0].text, /too far back/);
  });

  test('sizes and stored names', () => {
    assert.deepEqual([999, 1000, 9120, 84_000, 1_250_000].map(text.sizeText), [
      '999 B',
      '1.0 kB',
      '9.1 kB',
      '84 kB',
      '1.3 MB',
    ]);
    assert.equal(text.shortKey(`media/${'5'.repeat(64)}.webp`), '55555555….webp');
    assert.equal(text.shortKey(`content-releases/cr_${'1'.repeat(64)}.json`), '11111111….json');
  });
});

describe('the address', () => {
  const at = `sr_${'2'.repeat(32)}`;

  test('a graph is a route of Pages and survives the round trip', () => {
    const graph = { pages: ['home', 'boats'], channel: 'live', at, diff: true };
    const hash = graphHash('learn', graph);
    assert.equal(hash, `#/sites/learn/pages?graph=home,boats&at=${at}&diff=1`);
    const { route, canonical } = parseRoute(hash);
    assert.deepEqual(route, { kind: 'site', siteId: 'learn', section: 'pages', sub: null, graph });
    assert.equal(canonical, null);
  });

  test('what does not belong is dropped: a sixth page, a wrong ID, a release of the preview', () => {
    const { route, canonical } = parseRoute(
      `#/sites/learn/pages?graph=a,b,a,Bad!,c,d,e,f&channel=preview&at=${at}&x=1`,
    );
    assert.deepEqual(route.graph, { pages: ['a', 'b', 'c', 'd', 'e'], channel: 'preview', at: null, diff: false });
    assert.equal(canonical, '#/sites/learn/pages?graph=a,b,c,d,e&channel=preview');
    assert.equal(parseRoute('#/sites/learn/pages?graph=').canonical, '#/sites/learn/pages');
    assert.equal(parseRoute('#/sites/learn/code?graph=a').route.graph, undefined);
  });
});
