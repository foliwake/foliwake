// The rules of the viewer and of the words about where a picture stands, without a browser.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { FIT, boxOf, canMove, fitSide, moved, percentOf, resized, zoomed } = await importSource(
  'screens/media/viewer/view-math.ts',
);
const { pairFor, versionBeside } = await importSource('screens/media/viewer/version-pair.ts');
const { reducedText } = await importSource('screens/media/viewer/viewer-words.ts');
const words = await importSource('screens/media/uses-words.ts');

const STAGE = { width: 1000, height: 500 };
const frameOf = (width, height, most = Math.max(width, height)) => ({
  picture: { width, height },
  stage: STAGE,
  most,
});

test('a picture fits whole, in the middle, and a small one is not enlarged', () => {
  assert.deepEqual(boxOf(FIT, frameOf(2000, 1000)), { width: 1000, height: 500, left: 0, top: 0 });
  assert.deepEqual(boxOf(FIT, frameOf(100, 50)), { width: 100, height: 50, left: 450, top: 225 });
  assert.equal(percentOf(FIT, frameOf(100, 50)), 100);
  assert.equal(percentOf(FIT, frameOf(2000, 1000)), 50);
});

test('a smaller version fits at the size of the largest one, so that both lie on each other', () => {
  assert.deepEqual(boxOf(FIT, frameOf(400, 200, 1600)), boxOf(FIT, frameOf(1600, 800, 1600)));
  assert.equal(percentOf(FIT, frameOf(400, 200, 1600)), 250, 'and its zoom says that it is enlarged');
  assert.equal(boxOf(resized(FIT, frameOf(400, 200, 1600), 400), frameOf(400, 200, 1600)).width, 400, 'real size');
});

test('a zoom keeps what is under the pointer, and a picture never leaves the window', () => {
  const frame = frameOf(2000, 1000);
  const at = { x: 250, y: -125 };
  const view = zoomed(FIT, frame, 4, at);
  const box = boxOf(view, frame);
  // The point three quarters across and a quarter down was under the pointer.
  assert.deepEqual([box.left + box.width * 0.75, box.top + box.height * 0.25], [750, 125]);
  const far = boxOf(moved(view, frame, { x: 1e6, y: -1e6 }), frame);
  assert.deepEqual([far.left, far.top + far.height], [0, STAGE.height]);
});

test('the zoom ends at eight times the pixels and at the whole picture', () => {
  const frame = frameOf(2000, 1000);
  assert.equal(percentOf(zoomed(FIT, frame, 1000), frame), 800);
  assert.deepEqual(zoomed(zoomed(FIT, frame, 3), frame, 0.01), FIT);
  assert.equal(moved(FIT, frame, { x: 10, y: 10 }), FIT);
  assert.deepEqual([canMove(FIT, frame), canMove(zoomed(FIT, frame, 2), frame)], [false, true]);
  assert.equal(fitSide(frameOf(500, 1000)), 500);
});

const itemWith = (...numbers) => ({ current: numbers.at(-1), versions: numbers.map((n) => ({ n })) });

test('a comparison is the version and the one before; the first one is compared with the current', () => {
  assert.deepEqual(pairFor(itemWith(1, 2, 3), 3), { left: 2, right: 3 });
  assert.deepEqual(pairFor(itemWith(1, 2, 3), 1), { left: 1, right: 3 });
  assert.equal(pairFor(itemWith(1), 1), null);
  assert.deepEqual([versionBeside(itemWith(1, 2), 2, 1), versionBeside(itemWith(1, 2), 2, -1)], [null, 1]);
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
const using = (live, preview, total, pages = []) => ({ live, preview, total, pages });

const STEPS = [
  ['all pages show it', channel([2, 3]), channel([2, 3]), null],
  ['the preview is behind', channel([1, 3]), channel([2, 1], [1, 2]), /Preview the pages again/],
  ['only live is behind', channel([1, 3]), channel([2, 3]), /after you publish/],
  ['live is behind, and the preview shows it nowhere', channel([1, 3]), channel(), /previewed and published/],
  ['no release at all', null, null, null],
];
for (const [name, live, preview, expected] of STEPS) {
  test(`what is left to do: ${name}`, () => {
    const step = words.nextStep({ live, preview }, 2);
    if (expected === null) assert.equal(step, null);
    else assert.match(step.todo, expected);
  });
}

const REACHES = [
  [using(null, null, 0), words.NOWHERE],
  [using(null, channel([1, 1]), 1), 'It stands on 1 page. It changes when you preview and publish.'],
  [using(channel([1, 2]), channel([1, 3]), 3), 'It stands on 3 pages. They change when you preview and publish.'],
  [using(channel([1, 2]), null, 2), 'It stands on 2 pages. They change when you preview and publish.'],
  [using(channel([1, 2]), channel([1, 3]), 4), /3 pages[.].* 1 more, only on the live site, keeps its version/],
  [using(channel([1, 2]), channel(), 2), /2 pages of the live site only: the version there stays/],
  [using(null, channel([1, 1]), 1, [{ shared: 'header' }]), /A header or footer is among them/],
];
test('what a new version will reach', () => {
  for (const [uses, expected] of REACHES) {
    if (typeof expected === 'string') assert.equal(words.reachText(uses), expected);
    else assert.match(words.reachText(uses), expected);
  }
});

test('the versions of a channel, in words', () => {
  assert.equal(words.channelText(null, 'nothing yet'), 'nothing yet');
  assert.equal(words.channelText(channel(), ''), 'on no page');
  assert.equal(words.channelText(channel([3, 2]), ''), '2 pages, version 3');
  assert.equal(words.channelText(channel([3, 2], [1, 1]), ''), '3 pages: version 3 on 2, version 1 on 1');
});
