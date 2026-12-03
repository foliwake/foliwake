// ReadAhead (src/sources/read-ahead.ts): bounded reads started ahead, commits in item order, and no
// read starts after a commit failed (the job's folders are removed then).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ReadAhead } from '../../dist/sources/read-ahead.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const items = Array.from({ length: 12 }, (_, i) => ({ nativeId: `n${String(i).padStart(2, '0')}`, revision: null }));

function source(log, { delay = (id) => (Number(id.slice(1)) % 3) * 5 } = {}) {
  let running = 0;
  let peak = 0;
  const op = async (what, ms) => {
    running += 1;
    peak = Math.max(peak, running);
    log.push(`start ${what}`);
    await tick(ms);
    running -= 1;
    return what;
  };
  return {
    peak: () => peak,
    readPage: async (item) => (await op(`page ${item.nativeId}`, delay(item.nativeId)), { kind: 'ready', document: `${item.nativeId}.md`, media: [{ name: 'a.png', handle: `img-${item.nativeId}`, origin: null }, { name: 's.png', handle: 'shared', origin: null }] }),
    readMedia: async (nativeId, ref) => op(`media ${nativeId} ${ref.handle}`, 3),
    wantsMedia: async () => true,
  };
}

test('commits run in item order with at most `limit` reads at once; each read happens once', async () => {
  const log = [];
  const src = source(log);
  const ahead = new ReadAhead(4, src);
  const committed = [];
  await ahead.run(items, async (item) => {
    const page = await ahead.page(item);
    for (const ref of page.media) await ahead.media(item.nativeId, ref);
    committed.push(item.nativeId);
  });
  assert.deepEqual(committed, items.map((i) => i.nativeId));
  assert.ok(src.peak() <= 4 + 1, `peak ${src.peak()}`); // workers plus the commit's own read
  const starts = log.filter((l) => l.startsWith('start page'));
  assert.equal(new Set(starts).size, starts.length, 'no page read twice');
});

test('after a failed commit no read starts, and every started read has settled when run() returns', async () => {
  const log = [];
  const src = source(log, { delay: () => 10 });
  const ahead = new ReadAhead(4, src);
  await assert.rejects(
    ahead.run(items, async (item) => {
      await ahead.page(item);
      if (item.nativeId === 'n02') throw new Error('page error');
    }),
    /page error/,
  );
  const settled = log.length;
  await tick(50);
  assert.equal(log.length, settled, 'nothing started after run() returned');
});

test('limit 1: nothing is read ahead', async () => {
  const log = [];
  const ahead = new ReadAhead(1, source(log));
  await ahead.run(items.slice(0, 3), async (item) => {
    log.push(`commit ${item.nativeId}`);
    await ahead.page(item);
  });
  assert.deepEqual(log.filter((l) => l.startsWith('commit') || l.startsWith('start page')), ['commit n00', 'start page n00', 'commit n01', 'start page n01', 'commit n02', 'start page n02']);
});
