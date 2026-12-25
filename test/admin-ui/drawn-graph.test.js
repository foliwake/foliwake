// What the storage graph screen draws from core's document (admin-ui/src/screens/graph): cards and lines, grouping,
// states, only problems, the layout, the words, and the graph in the address. Pure modules, no browser.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { around, drawnGraph, onlyProblems, usesOf } = await importSource('screens/graph/drawn-graph.ts');
const { CARD_HEIGHT, CARD_WIDTH, layoutColumns, viewWith } = await importSource('screens/graph/layout.ts');
const { reading, resultFor } = await importSource('screens/graph/graph-result.ts');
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
  referencedBy: { reasons: [{ reason: 'live' }], reasonCount: 1, counts: { live: 1 } },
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
      edges: { added: ['entry:one→object:new#lists'], removed: ['x'] },
      baseNodes: [base],
      baseEdges: [{ id: 'x', from: 'entry:one', to: 'object:old', kind: 'lists' }],
    };
    const drawn = drawnGraph(documentOf({ one: ['new'] }, [object('new', 'image-copy')], { diff }));
    assert.equal(cardOf(drawn, 'new').change, 'added');
    assert.equal(cardOf(drawn, 'old').change, 'removed');
    assert.equal(text.cardState(cardOf(drawn, 'old')), 'Used by the version before');
    assert.equal(drawn.cards.find((card) => card.kind === 'entry').change, 'changed');
    assert.deepEqual(
      drawn.lines.filter((line) => line.change === 'removed').map((line) => line.to),
      ['object:old'],
    );
  });
});

// Invariant: what pages use now, what they used before, and what changed between them never mix: in the cards, the
// lines, "Uses" and "Used by". Each case names, for every page, what it used before and what it uses now.
describe('a comparison keeps now and before apart', () => {
  const lists = (page, name) => ({ page, name, id: `entry:${page}→object:${name}#lists` });
  const usesIn = (side) => Object.entries(side).flatMap(([page, names]) => names.map((name) => lists(page, name)));

  /** The document of a comparison between two sets of uses. */
  function compared(before, now, change = (diff) => diff) {
    const [old, current] = [usesIn(before), usesIn(now)];
    const names = (uses) => [...new Set(uses.map((use) => use.name))];
    const missingIn = (uses, others) => uses.filter((use) => !others.some((other) => other.id === use.id));
    const gone = names(old).filter((name) => !names(current).includes(name));
    const added = names(current).filter((name) => !names(old).includes(name));
    const removedEdges = missingIn(old, current);
    const diff = {
      state: 'complete',
      base: 'sr_1',
      target: 'sr_2',
      nodes: {
        added: added.map((name) => `object:${name}`),
        removed: gone.map((name) => `object:${name}`),
        changed: [],
      },
      edges: { added: missingIn(current, old).map((use) => use.id), removed: removedEdges.map((use) => use.id) },
      baseNodes: gone.map((name) => object(name, 'image-copy', { presence: 'unchecked', size: null })),
      baseEdges: removedEdges.map(({ id, page, name }) => ({ id, from: `entry:${page}`, to: `object:${name}` })),
    };
    const objects = names(current).map((name) => object(name, 'image-copy'));
    return drawnGraph(documentOf(now, objects, { diff: change(diff) }));
  }

  /** Every member of every image card, as "name: now / before only". */
  const usersOf = (drawn) =>
    drawn.cards
      .filter((card) => card.column === 2)
      .flatMap((card) => card.members.map((node) => [node.id.slice('object:'.length), card.pages, card.pagesBefore]))
      .sort(([a], [b]) => a.localeCompare(b));
  const linesOf = (drawn, change) =>
    drawn.lines
      .filter((line) => line.change === change && line.from.startsWith('entry:'))
      .flatMap((line) => {
        const { members } = drawn.cards.find((card) => card.id === line.to);
        return members.map((node) => `${line.from.slice(6)}-${node.id.slice(7)}`);
      })
      .sort();

  const CASES = {
    'a shared object loses one of its pages': [
      { a: ['x', 'y'], b: ['x', 'y'] },
      { a: ['x'], b: ['x', 'y'] },
    ],
    'an object that stays gets another page': [
      { a: ['x', 'y'], b: ['x'] },
      { a: ['x', 'y'], b: ['x', 'y'] },
    ],
    'an object goes from one page to the other': [
      { a: ['x', 'y'], b: ['y'] },
      { a: ['y'], b: ['x', 'y'] },
    ],
    'objects are added and removed': [
      { a: ['x', 'y'], b: [] },
      { a: ['x', 'z'], b: ['z'] },
    ],
    'nothing changed': [
      { a: ['x', 'y'], b: ['x', 'y'] },
      { a: ['x', 'y'], b: ['x', 'y'] },
    ],
  };

  for (const [name, [before, now]] of Object.entries(CASES)) {
    test(name, () => {
      const drawn = compared(before, now);
      const objects = [...new Set([...usesIn(before), ...usesIn(now)].map((use) => use.name))].sort();
      const pagesWith = (side, one) => Object.keys(side).filter((page) => side[page].includes(one));
      const expected = objects.map((one) => {
        const users = pagesWith(now, one);
        return [one, users, pagesWith(before, one).filter((page) => !users.includes(page))];
      });
      assert.deepEqual(usersOf(drawn), expected);
      const names = (uses) => uses.map((use) => `${use.page}-${use.name}`).sort();
      const [old, current] = [usesIn(before), usesIn(now)];
      const has = (uses, use) => uses.some((other) => other.id === use.id);
      assert.deepEqual(linesOf(drawn, null), names(current.filter((use) => has(old, use))));
      assert.deepEqual(linesOf(drawn, 'added'), names(current.filter((use) => !has(old, use))));
      assert.deepEqual(linesOf(drawn, 'removed'), names(old.filter((use) => !has(current, use))));
      for (const page of ['a', 'b']) {
        const shown = usesOf(drawn, `page:${page}`);
        const files = (cards) =>
          cards
            .filter((card) => card.column === 2)
            .flatMap((card) => card.members.map((node) => node.id.slice('object:'.length)))
            .sort();
        assert.deepEqual(files(shown.now), [...now[page]].sort(), `${page} uses`);
        const lost = before[page].filter((one) => !now[page].includes(one));
        assert.deepEqual(files(shown.before), lost.sort(), `${page} used only before`);
      }
    });
  }

  test('a comparison that gives only a part of what it lists as removed is not drawn, and said to be left out', () => {
    const drawn = compared(...CASES['a shared object loses one of its pages']);
    assert.ok(drawn.lines.some((line) => line.change === 'removed'));
    const cut = compared(...CASES['a shared object loses one of its pages'], (diff) => ({ ...diff, baseEdges: [] }));
    assert.ok(cut.lines.every((line) => line.change === null));
    assert.ok(cut.cards.every((card) => card.pagesBefore.length === 0 && card.change === null));
    const diff = { state: 'complete', base: 'sr_1', nodes: { added: [], removed: [], changed: [] }, baseNodes: [] };
    const document = { ...EXAMPLE, diff: { ...diff, edges: { added: [], removed: ['x'] }, baseEdges: [] } };
    assert.match(text.noticesOf(document)[0].text, /the comparison is left out/);
  });

  test('a problem leads to the pages that use it now, not to one that no longer does', () => {
    const drawn = compared(...CASES['a shared object loses one of its pages']);
    for (const card of drawn.cards) if (card.members[0].id === 'object:y') card.state = 'missing';
    assert.deepEqual(
      onlyProblems(drawn).cards.map((card) => card.id),
      ['page:b', 'entry:b', 'object:y'],
    );
  });
});

describe('a result belongs to its address', () => {
  test('another address shows none of it; reading the same one again keeps it', () => {
    const live = { key: 'live', graph: EXAMPLE, loading: false, error: null };
    assert.equal(resultFor(live, 'live').graph, EXAMPLE);
    assert.deepEqual(resultFor(live, 'preview'), { key: 'preview', graph: null, loading: true, error: null });
    const failed = { key: 'live', graph: null, loading: false, error: new Error('x') };
    assert.equal(resultFor(failed, 'preview').error, null);
    assert.equal(reading('live', EXAMPLE).graph, EXAMPLE);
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
  test('cards never overlap, the same graph has the same places, a shared card stands between its pages', () => {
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

  test('a card outside the canvas is brought in, no further than needed; one inside moves nothing', () => {
    const canvas = { width: 900, height: 600 };
    const view = { x: 20, y: 20, zoom: 1 };
    const inside = (moved, place) => {
      const [left, top] = [place.x * moved.zoom + moved.x, place.y * moved.zoom + moved.y];
      const right = left + CARD_WIDTH * moved.zoom;
      const bottom = top + CARD_HEIGHT * moved.zoom;
      return left >= 0 && top >= 0 && right <= canvas.width && bottom <= canvas.height;
    };
    assert.equal(viewWith(view, { x: 0, y: 100 }, canvas), view);
    for (const zoom of [0.5, 1, 1.5]) {
      for (const place of [0, 3000, -500].flatMap((x) => [0, 9000, -500].map((y) => ({ x, y })))) {
        assert.ok(inside(viewWith({ ...view, zoom }, place, canvas), place), `${zoom}: ${place.x}, ${place.y}`);
      }
    }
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

  const referencedBy = (counts, reasons = []) => ({
    referencedBy: { reasons, counts, reasonCount: Object.values(counts).reduce((sum, n) => sum + n, 0) },
  });

  test('kept by: each kind once, counted from what core counted; nothing found is never "unused"', () => {
    const operations = ['op_1', 'op_1'].map((operation) => ({ reason: 'operation', operation }));
    const kept = card(referencedBy({ live: 1, preview: 1, operation: 2, history: 40 }, operations));
    assert.deepEqual(text.keptBy(kept), [
      'The live version',
      'The current preview',
      '1 unfinished operation',
      '40 earlier versions',
    ]);
    const capped = card(referencedBy({ operation: 20 }, operations));
    assert.deepEqual(text.keptBy(capped), ['At least 1 unfinished operation']);
    assert.deepEqual(text.keptBy(card(referencedBy({}))), []);
  });

  test('kept by, for a group: a reason of some members is not said of all', () => {
    const counts = [{ live: 1, history: 1 }, { live: 1, history: 4 }, { live: 1 }];
    const copies = counts.map((one, i) => object(`g${i}`, 'image-copy', referencedBy(one)));
    const group = cardOf(drawnGraph(documentOf({ one: ['g0', 'g1', 'g2'] }, copies)), 'g0');
    assert.deepEqual(text.keptBy(group), ['The live version', '1 to 4 earlier versions (2 of these 3)']);
  });

  test('how far "kept by" looked: every part that was not covered is named, with its reason', () => {
    const retention = (over) => ({ ...EXAMPLE.coverage, retention: { ...EXAMPLE.coverage.retention, ...over } });
    const none = { live: null, preview: null, operations: null };
    const history = { state: 'complete', releasesScanned: 3, checkedTo: null, stoppedBy: null };
    const covered = { live: 'covered', preview: 'covered', operations: 'covered', stoppedBy: none, history };
    const scope = (over) => text.keptByScope(retention({ ...covered, ...over }));
    assert.equal(scope({}), 'Looked at the live version, the preview, unfinished operations and 2 earlier versions.');
    const cases = [
      [{ operations: 'unknown' }, /Unfinished operations were not looked at: this server has no list of them\./],
      [
        { operations: 'incomplete', stoppedBy: { ...none, operations: 'database' } },
        /Unfinished operations were not read whole: the list of operations could not be read whole\./,
      ],
      [{ preview: 'incomplete' }, /The preview was not read whole: a record of it cannot be read\./],
      [
        { preview: 'unknown', stoppedBy: { ...none, preview: 'records' } },
        /The preview was not looked at: the limit of records was reached\./,
      ],
      [
        { history: { ...history, state: 'partial', stoppedBy: 'time' } },
        /Not every earlier version was looked at: the time ran out\./,
      ],
    ];
    for (const [over, said] of cases) assert.match(scope(over), said);
  });

  test('the state of a group counts each state; nobody speaks for the others', () => {
    const states = { p: 'present', m: 'missing', f: 'failed', u: 'unchecked' };
    const say = (members) => {
      const copies = [...members].map((one, i) => object(`s${i}`, 'image-copy', { presence: states[one], size: null }));
      const names = copies.map((node) => node.id.slice('object:'.length));
      return text.cardState(cardOf(drawnGraph(documentOf({ one: names }, copies)), 's0'));
    };
    const cases = {
      ppp: '3 of 3 copies',
      ppm: '1 of 3 copies missing',
      uuu: '3 copies · not checked',
      pfuu: '1 of 4 copies · 1 could not be checked · 2 not checked',
      pmfu: '1 of 4 copies · 1 missing · 1 could not be checked · 1 not checked',
    };
    for (const [members, said] of Object.entries(cases)) assert.equal(say(members), said, members);
  });

  test('notices: quiet when all was read; else how much was not checked, and why', () => {
    assert.deepEqual(text.noticesOf(EXAMPLE), []);
    const presence = {
      ...EXAMPLE.coverage.presence,
      state: 'partial',
      checkable: 40,
      completed: 30,
      failed: 1,
      records: { total: 2, present: 0, missing: 0, failed: 1, unchecked: 1 },
      stoppedBy: 'phase-time',
    };
    const slow = text.noticesOf({ ...EXAMPLE, coverage: { ...EXAMPLE.coverage, presence } });
    assert.deepEqual(
      slow.map((one) => one.text),
      [
        '9 of 40 files not checked: the storage answers slowly.',
        '1 of 40 files could not be checked: the storage did not answer.',
        '2 of 2 private uses records could not be read.',
      ],
    );
    const far = text.noticesOf({
      ...EXAMPLE,
      nodes: [],
      coverage: { ...EXAMPLE.coverage, release: 'beyond-capacity' },
    });
    assert.equal(far.length, 1);
    assert.match(far[0].text, /too far back/);
    assert.doesNotMatch(far[0].text, /`/, 'it names no command: there is none to run yet');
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
