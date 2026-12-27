// The rules of the viewer and of the words about where a picture stands, without a browser.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { FIT, boxOf, canMove, frameOf, isFit, moved, percentOf, resized, zoomed } = await importSource(
  'screens/media/viewer/view-math.ts',
);
const { inWindow, mainOf, next } = await importSource('screens/media/viewer/shown-model.ts');
const { pairFor, versionBeside } = await importSource('screens/media/viewer/version-pair.ts');
const { reducedText, spokenState } = await importSource('screens/media/viewer/viewer-words.ts');
const words = await importSource('screens/media/uses-words.ts');

const STAGE = { width: 1000, height: 500 };
const size = (width, height) => ({ width, height });
/** The frame of a picture that is alone in the window. */
const alone = (width, height, most = Math.max(width, height)) =>
  frameOf(size(width, height), [size(width, height)], STAGE, most);

test('a picture fits whole, in the middle, and a small one is not enlarged', () => {
  assert.deepEqual(boxOf(FIT, alone(2000, 1000)), { width: 1000, height: 500, left: 0, top: 0 });
  assert.deepEqual(boxOf(FIT, alone(100, 50)), { width: 100, height: 50, left: 450, top: 225 });
  assert.equal(percentOf(FIT, alone(100, 50)), 100);
  assert.equal(percentOf(FIT, alone(2000, 1000)), 50);
});

test('a smaller version fits at the size of the largest one, so that both lie on each other', () => {
  const small = alone(400, 200, 1600);
  assert.deepEqual(boxOf(FIT, small), boxOf(FIT, alone(1600, 800, 1600)));
  assert.equal(percentOf(FIT, small), 250, 'and its zoom says that it is enlarged');
  assert.equal(boxOf(resized(FIT, small, 400), small).width, 400, 'real size');
});

test('a zoom keeps what is under the pointer, and a picture never leaves the window', () => {
  const frame = alone(2000, 1000);
  const at = { x: 250, y: -125 };
  const view = zoomed(FIT, frame, 4, at);
  const box = boxOf(view, frame);
  // The point three quarters across and a quarter down was under the pointer.
  assert.deepEqual([box.left + box.width * 0.75, box.top + box.height * 0.25], [750, 125]);
  const far = boxOf(moved(view, frame, { x: 1e6, y: -1e6 }), frame);
  assert.deepEqual([far.left, far.top + far.height], [0, STAGE.height]);
});

test('the zoom ends at eight times the pixels and at the whole picture', () => {
  const frame = alone(2000, 1000);
  assert.equal(percentOf(zoomed(FIT, frame, 1000), frame), 800);
  assert.deepEqual(zoomed(zoomed(FIT, frame, 3), frame, 0.01), FIT);
  assert.equal(moved(FIT, frame, { x: 10, y: 10 }), FIT);
  assert.deepEqual([canMove(FIT, frame), canMove(zoomed(FIT, frame, 2), frame)], [false, true]);
});

test('a view keeps to the limits of the version it is used for', () => {
  const [large, small] = [alone(1600, 800, 1600), alone(400, 200, 1600)];
  const closest = zoomed(FIT, large, 1000);
  assert.equal(percentOf(closest, large), 800);
  assert.equal(percentOf(closest, small), 800, 'not 3200');
  assert.ok(percentOf(zoomed(closest, small, 0.5), small) < 800, 'and zooming out makes it smaller');
  assert.equal(percentOf(zoomed(closest, small, 1.5), small), 800, 'zooming in never makes it smaller');
  assert.equal(percentOf(closest, large), 800, 'the larger version is as it was');
  const real = resized(FIT, small, 400);
  assert.equal(isFit(real, large), true, 'smaller than whole is whole');
  const tiny = alone(20, 10, 1600);
  assert.equal(percentOf(FIT, tiny), 800, 'also what fits is no larger');
});

test('two versions in one window are as large as each other, and the larger one tells how far they zoom', () => {
  const pictures = [size(100, 50), size(1600, 900)];
  const [small, large] = pictures.map((picture) => frameOf(picture, pictures, STAGE, 1600));
  const long = (view, frame) => boxOf(view, frame).width;
  for (const view of [FIT, zoomed(FIT, large, 3), zoomed(FIT, large, 1000), resized(FIT, small, 1)]) {
    assert.ok(Math.abs(long(view, small) - long(view, large)) < 0.001);
    assert.ok(percentOf(view, large) <= 800);
  }
  assert.equal(percentOf(resized(FIT, large, 1600), large), 100, 'the real size of the one');
  assert.equal(percentOf(resized(FIT, small, 100), small), 100, 'and of the other');
  assert.equal(percentOf(resized(FIT, large, 1600), small), 1600, 'whose number says how much it is enlarged then');
});

const itemWith = (...numbers) => ({ current: numbers.at(-1), versions: numbers.map((n) => ({ n })) });

test('a comparison is the version and the one before; the first one is compared with the current', () => {
  assert.deepEqual(pairFor(itemWith(1, 2, 3), 3), { left: 2, right: 3 });
  assert.deepEqual(pairFor(itemWith(1, 2, 3), 1), { left: 1, right: 3 });
  assert.equal(pairFor(itemWith(1), 1), null);
  assert.deepEqual([versionBeside(itemWith(1, 2), 2, 1), versionBeside(itemWith(1, 2), 2, -1)], [null, 1]);
});

const rows = { a: itemWith(1, 2, 3), b: itemWith(1, 2) };
const opened = (asked, id) => ({ kind: 'open', asked, id, n: rows[id].current });
const read = (asked, id) => ({ kind: 'read', asked, item: rows[id] });
const after = (steps, from = { asked: 0, id: 'a', item: rows.a, failure: null, n: 3, pair: null }) =>
  steps.reduce(next, from);

test('an answer counts only for the question asked last', () => {
  const back = [opened(1, 'b'), opened(2, 'a'), opened(3, 'b')];
  const chosen = after([...back, read(3, 'b'), { kind: 'choose', n: 1 }]);
  assert.deepEqual([chosen.id, chosen.n], ['b', 1]);
  assert.equal(next(chosen, read(1, 'b')), chosen, 'the first answer for b comes late');
  assert.equal(next(chosen, { kind: 'failed', asked: 1, failure: { code: 'X', message: 'x' } }), chosen);
  assert.equal(after([...back, read(2, 'a')]).item, null, 'nor is another picture shown');
});

test('the main version is the one on the right, on a phone the one in the window', () => {
  const pair = after([{ kind: 'compare', isNarrow: true }]);
  assert.deepEqual([pair.pair, inWindow(pair, true), inWindow(pair, false)], [{ left: 2, right: 3 }, [3], [2, 3]]);
  const turned = next(pair, { kind: 'choose', n: 2 });
  assert.deepEqual([mainOf(turned, true), mainOf(turned, false)], [2, 3], 'also when the window gets wider');
  const ended = next(turned, { kind: 'compare', isNarrow: false });
  assert.deepEqual([ended.pair, ended.n], [null, 3], 'what was named the main one stays');
  assert.equal(next(turned, { kind: 'compare', isNarrow: true }).n, 2);
  const picked = after([{ kind: 'pick', pane: 0, n: 1 }], turned);
  assert.deepEqual([picked.pair, mainOf(picked, false)], [{ left: 1, right: 3 }, 3]);
  assert.equal(mainOf(next(picked, { kind: 'pick', pane: 1, n: 2 }), false), 2);
});

test('a picture that could not be loaded is said to be one, not to be loading', () => {
  const state = { title: 'a', versions: [2], percent: null, isFit: false, hasFailed: false, place: 1, total: 9 };
  assert.equal(spokenState(state), 'a, picture 1 of 9, version 2, loading');
  assert.equal(spokenState({ ...state, hasFailed: true }), 'a, picture 1 of 9, version 2, could not be loaded');
});

test('a reduced copy says so, also when nobody knows the size of the original', () => {
  const copy = { width: 1600, height: 800 };
  const text = (width, height, of = copy) => reducedText({ n: 2, width, height }, of);
  assert.match(text(3200, 1600), /Version 2 is shown reduced to 1600 × 800; the original has 3200 × 1600/);
  assert.equal(text(1600, 800), null);
  assert.match(text(null, null), /the original may be larger/);
  assert.equal(text(null, null, { width: 700, height: 300 }), null);
});

const channel = (...versions) => ({
  pages: versions.reduce((sum, [, pages]) => sum + pages, 0),
  versions: versions.map(([n, pages]) => ({ n, pages })),
});
const STEPS = [
  ['every page shows the current version', channel([2, 3]), channel([2, 3]), null],
  ['the preview is behind', channel([2, 3]), channel([2, 1], [1, 2]), /The preview still has an earlier one/],
  ['live is behind', channel([1, 3]), channel([2, 3]), /The live site still has an earlier one/],
  ['live is behind, the preview shows it elsewhere', channel([1, 1]), channel([2, 1]), /The live site still has/],
  ['both are behind', channel([1, 3]), channel([1, 3]), /The live site and the preview still have an earlier one/],
  ['no release at all', null, null, null],
];
for (const [name, live, preview, expected] of STEPS) {
  test(`what is left to do: ${name}`, () => {
    const step = words.nextStep({ live, preview }, 2);
    if (expected === null) return assert.equal(step, null);
    assert.match(step.state, expected);
    assert.equal(step.todo, 'Preview and publish the pages that use it.');
  });
}

const from = ({ has = 0, gone = 0, unknown = 0 }, onlyLive = 0, pages = []) => ({
  live: null,
  preview: { pages: has + gone + unknown, versions: [] },
  sources: { has, gone, unknown },
  total: has + gone + unknown + onlyLive,
  pages,
});
const REACHES = [
  [from({}), words.NOWHERE],
  [
    from({ has: 1 }),
    '1 page in the preview shows it and is still in the source. Preview and publish it to change the picture there.',
  ],
  [
    from({ has: 2, gone: 1 }),
    '2 pages in the preview show it and are still in the source. Preview and publish them to change the picture ' +
      'there. 1 page is no longer in its source: a new preview does not change it.',
  ],
  [from({ unknown: 3 }), '3 pages in the preview show it. Preview and publish them to change the picture there.'],
  [from({ gone: 2 }), '2 pages are no longer in their source: a new preview does not change them.'],
  [from({}, 2), '2 pages show it on the live site only, not in the preview.'],
  [{ ...from({}, 1), preview: null }, '1 page shows it on the live site only, not in the preview.'],
];
test('where a new version is needed, counted by what a preview can change', () => {
  for (const [uses, expected] of REACHES) assert.equal(words.reachText(uses), expected);
  const on = (path, shared = null) => ({ path, shared, versions: [1], link: null });
  const reach = (live, preview) => words.reachText(from({ has: 1 }, 0, [{ shared: 'header', live, preview }]));
  assert.match(reach(null, on('/h', 'header')), /A header or footer is among them/);
  assert.match(reach(on('/h', 'footer'), on('/h')), /A header or footer is among them/);
  assert.doesNotMatch(reach(on('/h'), null), /header or footer/, 'where it shows the picture it is an ordinary page');
});

test('a page is named as each channel has it, and once only when both agree', () => {
  const on = (path, shared = null) => ({ path, shared, versions: [1], link: null });
  const named = (live, preview) => words.pageNames({ path: '/x', shared: 'header', live, preview });
  assert.deepEqual(named(on('/a'), on('/a')), ['/a']);
  assert.deepEqual(named(on('/a'), null), ['/a']);
  assert.deepEqual(named(on('/a'), on('/b')), ['Live: /a', 'Preview: /b']);
  assert.deepEqual(named(on('/a'), on('/a', 'header')), ['Live: /a', 'Preview: Header of other pages (/a)']);
  assert.deepEqual(named(on('/a', 'footer'), on('/a', 'footer')), ['Footer of other pages']);
  const parts = ['Live: Footer of other pages (/a)', 'Preview: Footer of other pages (/b)'];
  assert.deepEqual(named(on('/a', 'footer'), on('/b', 'footer')), parts);
});

test('the versions of a channel, in words', () => {
  assert.equal(words.channelText(null, 'nothing yet'), 'nothing yet');
  assert.equal(words.channelText(channel(), ''), 'on no page');
  assert.equal(words.channelText(channel([3, 2]), ''), '2 pages, version 3');
  assert.equal(words.channelText(channel([3, 2], [1, 1]), ''), '3 pages: version 3 on 2, version 1 on 1');
});

test('a picture that a page shows is said to stay, and what to do first', () => {
  assert.match(words.trashText({ total: 0 }), /^No page of the live site or the preview shows it\. Not known here:/);
  const [one, two] = [1, 2].map((total) => words.trashText({ total }));
  assert.equal(
    one,
    '1 page shows it, so it cannot go to the trash now. Take it off that page, then preview and publish.',
  );
  assert.equal(
    two,
    '2 pages show it, so it cannot go to the trash now. Take it off those pages, then preview and publish.',
  );
});

test('a page only the live site shows it on has no title of the preview, and never its path', () => {
  const on = (path) => ({ path, shared: null, versions: [1], link: null });
  const called = (live, preview, title = 'New title') => words.pageLabel({ title, path: '/new', live, preview });
  assert.equal(called(on('/old'), null), '/old');
  assert.equal(called(on('/old'), null, null), '/old');
  assert.equal(called(on('/old'), on('/new')), 'New title');
  assert.equal(called(on('/old'), on('/new'), null), '/new');
});
