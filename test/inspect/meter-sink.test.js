// The work meter and the sinks (src/inspect/meter.ts, sink.ts): every emission is awaited, so the graph limits and
// the build stops hold inside one large entry. A stop that arrives while an entry is being emitted (an event queued
// before the source starts, a real deadline timer) is seen at the next checkpoint, within one yield interval.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { putRecordAt } from '@foliwake/versioned-repository/foliwake-records';

import { RequestBudget } from '../../dist/inspect/budget.js';
import { systemClock } from '../../dist/inspect/clock.js';
import { parsePublicObject } from '../../dist/inspect/keys.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { WorkMeter, buildCheck, metered } from '../../dist/inspect/meter.js';
import { BudgetSink, MatchingTargetSink } from '../../dist/inspect/sink.js';
import { retainedChannels } from '../../dist/publish/retained-channels.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const HEX = (i) => i.toString(16).padStart(64, '0');
const ENTRY_KEYS = 100_000;

function build(limits = {}, signal) {
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, ...limits }, systemClock);
  const lanes = new Lanes({ concurrency: 8, clock: systemClock, deadline: budget.deadline, signal });
  const meter = new WorkMeter({ every: budget.limits.sinkYieldEvery, check: buildCheck(lanes, budget) });
  return { budget, lanes, meter, sink: new BudgetSink({ budget, meter }) };
}

/** One entry that lists `count` media keys, emitted as a source does: one awaited call per key. */
async function emitOneEntry(sink, count = ENTRY_KEYS) {
  let calls = 0;
  for (let i = 0; i < count; i += 1) {
    calls += 1;
    if (!(await sink.node({ id: `object:media/${HEX(i)}.webp` }))) break;
  }
  return calls;
}

test('one entry with 100,000 media keys stops at the node limit', async () => {
  const { sink, meter, lanes } = build();
  const started = performance.now();
  const calls = await emitOneEntry(sink);
  assert.equal(sink.nodes.size, DEFAULT_LIMITS.nodes);
  assert.equal(calls, DEFAULT_LIMITS.nodes + 1);
  assert.equal(meter.stoppedBy, 'graph-size');
  assert.ok(performance.now() - started < 5000, 'bounded by the limit, not by the entry');
  lanes.close();
});

test('a disconnect queued before the entry is emitted stops it at the first checkpoint', async () => {
  const client = new AbortController();
  const { sink, meter, lanes } = build({ nodes: 200_000 }, client.signal);
  setImmediate(() => client.abort());
  const calls = await emitOneEntry(sink);
  assert.equal(meter.stoppedBy, 'client-gone');
  assert.ok(calls <= DEFAULT_LIMITS.sinkYieldEvery, `stopped after ${calls} calls`);
  lanes.close();
});

test('a real deadline stops one large entry while it is being emitted', async () => {
  const { sink, meter, lanes } = build({ nodes: 20_000_000, timeMs: 30 });
  const started = performance.now();
  const calls = await emitOneEntry(sink, 20_000_000);
  assert.equal(meter.stoppedBy, 'time');
  assert.ok(calls < 20_000_000);
  assert.ok(performance.now() - started < 3000, 'the deadline timer ran inside the entry');
  lanes.close();
});

test('an ID emitted again is merged, not charged again', async () => {
  const { budget, meter } = build();
  const merged = [];
  const sink = new BudgetSink({ budget, meter, mergeNode: (kept, again) => merged.push([kept.role, again.role]) });
  assert.equal(await sink.node({ id: 'n', role: 'body' }), true);
  assert.equal(await sink.node({ id: 'n', role: 'copy' }), true);
  assert.equal(await sink.edge({ id: 'e', from: 'a', to: 'n' }), true);
  assert.equal(budget.used('nodes'), 1);
  assert.equal(budget.used('edges'), 1);
  assert.deepEqual(merged, [['body', 'copy']]);
});

test('the target sink reports only the targets in its set', async () => {
  const { meter } = build();
  const wanted = parsePublicObject(`media/${HEX(1)}.webp`, 'live');
  const other = parsePublicObject(`media/${HEX(2)}.webp`, 'live');
  const matched = [];
  const sink = new MatchingTargetSink(new Set([wanted.key]), meter, (ref) => matched.push(ref.key));
  assert.equal(await sink.target(other), true);
  assert.equal(await sink.target(wanted), true);
  assert.deepEqual(matched, [wanted.key]);
});

async function bigRelease() {
  const store = createMemoryStore();
  const entries = {};
  for (let i = 0; i < ENTRY_KEYS; i += 1) entries[`/p${i}`] = { page_id: `p${i}`, metadata: {} };
  const sr = `sr_${'a'.repeat(32)}`;
  const cr = `cr_${HEX(7)}`;
  await putRecordAt(store, 'refs/live.json', { site_release: sr });
  await putRecordAt(store, `site-releases/${sr}.json`, { site: 's', content_release: cr, parent: null });
  await putRecordAt(store, `content-releases/${cr}.json`, { entries });
  return store;
}

async function scan(store, meter) {
  let scanned = 0;
  const channels = retainedChannels(store, [], { mode: 'report', report() {} });
  for await (const channel of metered(channels, meter)) {
    for await (const _entry of metered(channel.entries(), meter)) scanned += 1;
  }
  return scanned;
}

const scanMeter = ({ lanes, budget }) =>
  new WorkMeter({ every: DEFAULT_LIMITS.scanYieldEvery, check: buildCheck(lanes, budget) });

test('the scanner awaits the meter for each entry of one large content release', async () => {
  const store = await bigRelease();
  // A whole scan is about the count, not the speed of the machine: the request's time budget must not end it.
  const whole = build({ timeMs: 10 * 60 * 1000 });
  assert.equal(await scan(store, scanMeter(whole)), ENTRY_KEYS);
  whole.lanes.close();
  const client = new AbortController();
  const stopped = build({}, client.signal);
  const meter = scanMeter(stopped);
  setImmediate(() => client.abort());
  const scanned = await scan(store, meter);
  assert.equal(meter.stoppedBy, 'client-gone');
  assert.ok(scanned < DEFAULT_LIMITS.scanYieldEvery, `stopped after ${scanned} entries`);
  stopped.lanes.close();
});

test('a real deadline stops the scanner inside one large content release', async () => {
  const store = await bigRelease();
  const timed = build({ timeMs: 15 });
  const meter = scanMeter(timed);
  const scanned = await scan(store, meter);
  assert.equal(meter.stoppedBy, 'time');
  assert.ok(scanned < ENTRY_KEYS, `stopped after ${scanned} entries`);
  timed.lanes.close();
});

test('a stopped scanner does not read the next channel', async () => {
  const memory = createMemoryStore();
  const sr = (c) => `sr_${c.repeat(32)}`;
  const cr = (c) => `cr_${c.repeat(64)}`;
  await putRecordAt(memory, 'refs/live.json', { site_release: sr('a') });
  await putRecordAt(memory, `site-releases/${sr('a')}.json`, { content_release: cr('a'), parent: sr('b') });
  await putRecordAt(memory, `content-releases/${cr('a')}.json`, { entries: { '/a': { page_id: 'a', metadata: {} } } });
  await putRecordAt(memory, `site-releases/${sr('b')}.json`, { content_release: cr('b'), parent: null });
  await putRecordAt(memory, `content-releases/${cr('b')}.json`, { entries: {} });
  const reads = [];
  const store = { get: (key) => (reads.push(key), memory.get(key)) };
  const client = new AbortController();
  const stopped = build({}, client.signal);
  const meter = new WorkMeter({ every: 1, check: buildCheck(stopped.lanes, stopped.budget) });
  const channels = retainedChannels(store, [], { mode: 'report', report() {} });
  for await (const channel of metered(channels, meter)) {
    for await (const _entry of metered(channel.entries(), meter)) client.abort();
  }
  assert.equal(meter.stoppedBy, 'client-gone');
  assert.equal(reads.includes(`site-releases/${sr('b')}.json`), false, 'the next release was never read');
  stopped.lanes.close();
});
