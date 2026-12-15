// The load-test bench's generator and pure helpers (tools/bench): one seed gives one plan, the plan reaches
// the profile's depth with its reserved events in place, every push fits one `sources.push`, rollbacks have
// valid targets, and percentiles are reported only from enough samples. No Docker here: the bench's runs
// are by hand (tools/bench/README.md).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { largestPush, pngOf, pushFilesOf } from '../../tools/bench/lib/content.mjs';
import { NEW_PAGES, RESERVED, generatePlan } from '../../tools/bench/lib/generate.mjs';
import { folderAfter } from '../../tools/bench/lib/plan-model.mjs';
import { summary } from '../../tools/bench/lib/stats.mjs';

const BENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/bench');
const profileOf = (name) => JSON.parse(readFileSync(path.join(BENCH, 'profiles', `${name}.json`), 'utf8'));

test('one seed gives one plan; another seed another', () => {
  const profile = profileOf('small');
  const plan = generatePlan(profile, 'seed-a');
  assert.deepEqual(generatePlan(profile, 'seed-a'), plan);
  assert.notDeepEqual(generatePlan(profile, 'seed-b').ops, plan.ops);
});

test('each profile reaches its depth with every reserved event placed once', () => {
  for (const name of ['small', 'medium']) {
    const profile = profileOf(name);
    const plan = generatePlan(profile, 'events');
    assert.equal(plan.depth, profile.depth);
    assert.equal(plan.ops.at(-1).expect.depthAfter, profile.depth);
    const events = plan.ops.map((op) => op.event).filter(Boolean);
    const expected = ['oldest', 'unpublishRep', 'unpublishOnly', 'middle1', 'middle2', 'republish'];
    for (const event of [...expected, 'previewOnly', 'head']) assert.equal(events.filter((e) => e === event).length, 1);
    assert.ok(!(NEW_PAGES.previewOnly in plan.finalLive), 'the preview-only page is never published');
    assert.ok(!(RESERVED.unpublished in plan.finalLive), 'the unpublished page stays unpublished');
    assert.ok(RESERVED.republished in plan.finalLive, 'the republished page is live');
  }
});

test('rollbacks return to an earlier live operation after the last reserved event before them', () => {
  const plan = generatePlan(profileOf('medium'), 'rollbacks');
  let lastReserved = -1;
  const live = [];
  for (const op of plan.ops) {
    if (op.kind === 'rollback') {
      assert.ok(live.includes(op.rollbackTo), `${op.index} returns to a live operation`);
      assert.ok(op.rollbackTo > lastReserved && op.rollbackTo < live.at(-1), `${op.index} target in range`);
    }
    if (op.expect.live) live.push(op.index);
    if (op.event && op.event !== 'previewOnly') lastReserved = op.index;
  }
});

test('the largest push after any operation of each profile fits one sources.push (2,000 files, 500 KB)', () => {
  for (const name of ['small', 'medium', 'issue-102']) {
    const plan = generatePlan(profileOf(name), 'push');
    const largest = largestPush(plan);
    assert.ok(largest.files <= 2000, `${name}: ${largest.files} files`);
    assert.ok(largest.bytes <= 500_000, `${name}: ${largest.bytes} bytes`);
    const files = pushFilesOf(plan.seed, folderAfter(plan.pages, plan.ops));
    const final = files.reduce((total, file) => total + Buffer.from(file.data, 'base64').length, 0);
    assert.ok(largest.bytes >= final, 'the tracked size covers the final folder');
  }
});

test('images are valid PNGs, distinct per key', () => {
  const a = pngOf('a');
  assert.deepEqual([...a.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.notDeepEqual(pngOf('b'), a);
});

test('p95 and p99 only from enough samples', () => {
  const few = summary([1, 2, 3]);
  assert.equal(few.p50, 2);
  assert.equal(few.p95, null);
  assert.equal(few.p99, null);
  const many = summary(Array.from({ length: 1000 }, (_, i) => i + 1));
  assert.equal(many.p95, 950);
  assert.equal(many.p99, 990);
});
