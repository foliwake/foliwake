// The check pool (src/files/check-pool): a deadline and an abort end a thread that is busy in one call, and a new
// thread takes the next check; a thread that crashes is an error, never a pass; at most two checks run, an upload never
// takes the last thread and is refused when too many wait, other checks wait; an idle pool holds up no exit of the
// process.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { memorySource } from '../../dist/files/byte-source.js';
import { CheckPool } from '../../dist/files/check-pool/pool.js';
import { indexedFile, withBrokenTail } from './indexed-helpers.js';

const T = { timeout: 60_000 };
const FAKE = new URL('./check-thread-fake.mjs', import.meta.url);
const BYTES = new Uint8Array(100);

/** Runs `work` with a pool of fake threads (or the real ones with `script: undefined`), ended in any case. */
async function withPool(options, work) {
  const pool = new CheckPool({ script: FAKE, ...options });
  const check = (label, more = {}) =>
    pool.check({ ext: '.fwix', label, source: memorySource(BYTES), whenBusy: 'wait', ...more });
  try {
    return await work(check, pool);
  } finally {
    await pool.close();
  }
}

test('the real thread: a verdict for a good and a broken file, its progress, one thread for many', T, async () => {
  const good = await indexedFile({ records: 900, payloadBytes: 10_000 });
  await withPool({ script: undefined, threads: 1 }, async (_check, pool) => {
    const progress = [];
    const onProgress = (read, size) => progress.push([read, size]);
    const of = (bytes) => ({ ext: '.fwix', label: '"a.fwix"', source: memorySource(bytes), whenBusy: 'wait' });
    assert.deepEqual(await pool.check({ ...of(good), onProgress }), { ok: true });
    assert.deepEqual(progress.at(-1), [good.length, good.length]);
    assert.equal(progress.length, 3, 'one request per window of 4 MiB');
    const refused = await pool.check(of(withBrokenTail(good)));
    assert.equal(refused.code, 'CONTENT_DATA_INVALID');
    assert.equal(good.length > 0 && (await pool.check(of(good))).ok, true, 'the source kept its bytes');
    await assert.rejects(pool.check({ ...of(good), ext: '.mp3' }), { code: 'FILE_CHECK_FAILED' });
  });
});

test('a check that never ends is stopped at the deadline, and its thread is replaced', T, async () => {
  await withPool({ threads: 1, deadlineMs: 300 }, async (check) => {
    const next = check('pass');
    const started = Date.now();
    await assert.rejects(check('hang'), { code: 'FILE_CHECK_TIMEOUT' });
    assert.ok(Date.now() - started < 20_000);
    assert.deepEqual(await next, { ok: true });
    assert.deepEqual(await check('pass'), { ok: true }, 'a new thread answers');
  });
});

test('a verdict that arrives after the deadline is none, also when the timer is late', T, async () => {
  await withPool({ threads: 1, deadlineMs: 400 }, async (check) => {
    assert.deepEqual(await check('pass'), { ok: true }, 'the thread runs');
    const late = assert.rejects(check('wait:500'), { code: 'FILE_CHECK_TIMEOUT' });
    await sleep(200);
    // The event loop stands still over the deadline and the verdict: the verdict is then handled before the timer.
    const until = performance.now() + 1000;
    while (performance.now() < until);
    await late;
    assert.deepEqual(await check('pass'), { ok: true });
  });
});

test('an abort ends a running check and takes a waiting one out of the queue', T, async () => {
  await withPool({ threads: 1 }, async (check) => {
    const [running, waiting] = [new AbortController(), new AbortController()];
    const gone = new Error('the client went away');
    const hanging = assert.rejects(check('hang', { signal: running.signal }), gone);
    const queued = assert.rejects(check('pass', { signal: waiting.signal }), gone);
    waiting.abort(gone);
    await queued;
    const next = check('pass');
    await sleep(100);
    running.abort(gone);
    await hanging;
    assert.deepEqual(await next, { ok: true });
    await assert.rejects(check('pass', { signal: AbortSignal.abort(gone) }), gone);
  });
});

test('a thread that exits or throws, and a read that fails, are errors; the next check passes', T, async () => {
  await withPool({ threads: 1 }, async (check) => {
    await assert.rejects(check('exit'), { code: 'FILE_CHECK_FAILED' });
    await assert.rejects(check('throw'), { code: 'FILE_CHECK_FAILED', message: /a bug in the check/ });
    const failing = { size: 100, readInto: async () => Promise.reject(new Error('disk gone')) };
    await assert.rejects(check('pass', { source: failing }), /disk gone/);
    assert.deepEqual(await check('pass'), { ok: true });
  });
});

test('uploads never take the last thread, and one too many is refused; other checks wait', T, async () => {
  await withPool({ queuedUploads: 2 }, async (check) => {
    const upload = { whenBusy: 'refuse' };
    const order = [];
    const named = (name, promise) => promise.then(() => order.push(name));
    const first = named('upload 1', check('wait:1500', upload));
    const second = named('upload 2', check('pass', upload));
    const third = named('upload 3', check('pass', upload));
    await assert.rejects(check('pass', upload), { code: 'FILE_CHECK_BUSY' });
    await named('sync', check('pass'));
    assert.deepEqual(order, ['sync'], 'the sync went past the waiting uploads');
    const syncs = Array.from({ length: 12 }, () => check('wait:5'));
    assert.equal((await Promise.all(syncs)).length, 12, 'checks that wait have no bound');
    await Promise.all([first, second, third]);
    assert.deepEqual(order, ['sync', 'upload 1', 'upload 2', 'upload 3']);
  });
});

test('closing the pool refuses the checks that wait, too; it can be used again', T, async () => {
  await withPool({ threads: 1 }, async (check, pool) => {
    const running = assert.rejects(check('hang'), { code: 'FILE_CHECK_FAILED' });
    const waiting = assert.rejects(check('pass'), { code: 'FILE_CHECK_FAILED', message: /stopped/ });
    await sleep(100);
    await pool.close();
    await Promise.all([running, waiting]);
    assert.deepEqual(await check('pass'), { ok: true });
  });
});

test('no more checks run at once than there are threads', T, async () => {
  let reading = 0;
  let most = 0;
  const source = {
    size: 100,
    async readInto(_offset, target) {
      reading += 1;
      most = Math.max(most, reading);
      await sleep(20);
      reading -= 1;
      target.fill(0);
    },
  };
  await withPool({}, async (check) => {
    await Promise.all(Array.from({ length: 10 }, () => check('pass', { source })));
  });
  assert.equal(most, 2);
});

const engineFile = (file) => JSON.stringify(new URL(`../../dist/files/${file}`, import.meta.url).href);
const script = (body) => `
  const { CheckPool } = await import(${engineFile('check-pool/pool.js')});
  const { memorySource } = await import(${engineFile('byte-source.js')});
  const pool = new CheckPool({ script: new URL(${JSON.stringify(FAKE.href)}) });
  const source = memorySource(new Uint8Array(100));
  const check = (label) => pool.check({ ext: '.fwix', label, source, whenBusy: 'wait' });
  ${body}`;

// The exit of a process with this pool; killed (and so failing) when a thread holds it up.
const runs = (body) =>
  promisify(execFile)(process.execPath, ['--input-type=module', '-e', script(body)], { timeout: 20_000 });

test('a process waits for a running check, not for an idle thread, and can exit during a busy one', T, async () => {
  const { stdout } = await runs("check('wait:300').then(() => console.log('checked'));");
  assert.equal(stdout, 'checked\n', 'it ended by itself, after the check, before the idle time of 30 s');
  await runs("check('hang').catch(() => {}); setTimeout(() => process.exit(0), 300);");
});
