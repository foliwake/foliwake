// Long runs of combining marks (src/unicode.ts): a text whose marks are out of order is refused in linear time, and the
// answer is the one NFC gives for every text: the early check never refuses or accepts anything else.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalJson } from '@foliwake/indexed-file';

const T = { timeout: 60_000 };
const NOT_NFC = /a string that is not in NFC/;

/** Marks of many combining classes, some that NFC replaces, some of class 0, and a few letters that marks join. */
const MARKS = [0x300, 0x301, 0x308, 0x30a, 0x316, 0x323, 0x327, 0x328, 0x334, 0x338, 0x340, 0x344, 0x345, 0x5b0, 0x5bc]
  .concat([0x64b, 0x651, 0x93c, 0x93e, 0x94d, 0x9be, 0x9c7, 0xe38, 0xe48, 0xf71, 0xf72, 0xf73, 0xf74, 0xf81, 0x1037])
  .concat([0x302a, 0x3099, 0x1d165, 0x1d16e, 0x1dc0, 0x20d0, 0xfb1e]);
const LETTERS = [0x61, 0x41, 0x1ea5, 0x1ead, 0x3b1, 0x1f80, 0x9b0, 0xf40, 0x304b];

/** A small fixed generator, so a failure repeats. */
function randomOf(seed) {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

const accepts = (text) => {
  try {
    canonicalJson(text);
    return true;
  } catch (error) {
    assert.match(error.message, NOT_NFC);
    return false;
  }
};

test('random runs of marks are accepted exactly when they are in NFC', T, () => {
  const random = randomOf(7);
  const pick = (list) => String.fromCodePoint(list[random(list.length)]);
  const counts = { accepted: 0, refused: 0 };
  for (let round = 0; round < 6000; round += 1) {
    const few = Array.from({ length: 1 + random(3) }, () => pick(MARKS));
    let text = pick(LETTERS);
    for (let i = 0; i < 20 + random(60); i += 1) text += few[random(few.length)];
    for (const each of [text, text.normalize('NFC'), text.normalize('NFD')]) {
      const isNfc = each.normalize('NFC') === each;
      assert.equal(accepts(each), isNfc, JSON.stringify([...each].map((c) => c.codePointAt(0).toString(16))));
      counts[isNfc ? 'accepted' : 'refused'] += 1;
    }
  }
  assert.ok(counts.accepted > 1000 && counts.refused > 1000, JSON.stringify(counts));
});

test('a megabyte of marks out of order is refused at once', T, () => {
  const runs = ['́'.repeat(250_000) + '̖'.repeat(250_000), 'ཱི'.repeat(300_000)];
  for (const run of runs) {
    const started = performance.now();
    assert.throws(() => canonicalJson(`a${run}`), NOT_NFC);
    assert.ok(performance.now() - started < 10_000, 'sorting the run takes minutes');
  }
});
