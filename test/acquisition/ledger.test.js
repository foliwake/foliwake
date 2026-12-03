// The shared host rate ledger (GA-8, GAQ-2/4/10–15): families, principals,
// throttling detection, blocks, buckets, slots, cross-process sharing and
// the in-memory fallback. Deterministic clocks; no sleeps.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { HostLedger, DEFAULT_BACKOFF_MS, defaultLedgerDir, hostFamily, parseRetryAfter, sharedLedger } from '../../dist/sources/acquisition/ledger.js';
import { clock, removeDir, tempDir } from './helpers.js';

const LEDGER_JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/sources/acquisition/ledger.js');
const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));
async function dir() {
  const d = await tempDir('ledger');
  dirs.push(d);
  return d;
}
const never = new AbortController().signal;

test('host families are matched on DNS-label boundaries and never widen anything', () => {
  for (const h of ['github.com', 'api.github.com', 'codeload.github.com', 'raw.githubusercontent.com', 'GITHUB.COM.']) assert.equal(hostFamily(h), 'github', h);
  assert.equal(hostFamily('evilgithub.com'), 'host:evilgithub.com');
  assert.equal(hostFamily('github.com.evil.test'), 'host:github.com.evil.test');
  assert.equal(hostFamily('gitlab.com'), 'gitlab.com');
  assert.equal(hostFamily('gitlab.example.test'), 'host:gitlab.example.test');
  for (const h of ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com']) assert.equal(hostFamily(h), 'google-api');
  assert.equal(hostFamily('lh3.googleusercontent.com'), 'google-content');
  assert.equal(hostFamily('127.0.0.1', '8443'), 'host:127.0.0.1:8443');
  assert.equal(hostFamily('example.com', '443'), 'host:example.com');
});

test('Retry-After: delta seconds and HTTP dates; garbage is ignored', () => {
  const now = Date.UTC(2026, 9, 20, 12, 0, 0);
  assert.equal(parseRetryAfter('30', now), 30_000);
  assert.equal(parseRetryAfter(new Date(now + 90_000).toUTCString(), now), 90_000);
  assert.equal(parseRetryAfter('soon', now), null);
  assert.equal(parseRetryAfter('-5', now), null);
  assert.equal(parseRetryAfter(null, now), null);
});

test('the default location is per OS user and can be overridden', () => {
  assert.equal(defaultLedgerDir({ FOLIWAKE_HOST_LEDGER_DIR: '/x/y' }), '/x/y');
  const d = defaultLedgerDir({});
  assert.ok(d.endsWith(path.join(process.platform === 'darwin' ? 'Application Support' : 'state', 'foliwake')), d);
  if (process.platform !== 'darwin') assert.equal(defaultLedgerDir({ XDG_STATE_HOME: '/s' }), '/s/foliwake');
});

test('principal: an HMAC of the stable credential values (order and setting names do not matter); the key stays local', async () => {
  const d = await dir();
  const a = new HostLedger({ dir: d });
  const token = 'ghp_SECRETTOKENVALUE1234';
  const p = a.principal([token, 'client-id-1']);
  assert.match(p, /^p_[0-9a-f]{32}$/);
  assert.equal(a.principal(['client-id-1', token]), p, 'order does not matter');
  assert.equal(a.principal([token, 'client-id-1', token]), p, 'duplicates do not matter');
  assert.notEqual(a.principal([token]), p);
  assert.equal(a.principal([]), 'anon');
  // A second instance (another process) on the same file computes the same principal.
  const b = new HostLedger({ dir: d });
  assert.equal(b.principal([token, 'client-id-1']), p);
  // Another ledger (another user / machine) has another key.
  assert.notEqual(new HostLedger({ dir: await dir() }).principal([token, 'client-id-1']), p);
  a.observe('github', p, 429, { 'retry-after': '5' });
  a.close();
  b.close();
  // Nothing in the files contains the credential value; the file (it holds the key) is private.
  for (const name of await readdir(d)) assert.ok(!(await readFile(path.join(d, name))).includes(token), name);
  assert.equal((await stat(path.join(d, 'hosts.db'))).mode & 0o777, 0o600);
});

test('throttling detection: 429, rate-signal 403 (not every 403), 503 with Retry-After; scope and waits never shortened', () => {
  const c = clock();
  const l = new HostLedger({ dir: null, now: c.now });
  const p = 'p_x';
  assert.equal(l.observe('github', p, 403, {}), null, 'a plain 403 is not throttling');
  assert.equal(l.observe('github', p, 200, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(c.now() / 1000 + 600) }), null, 'an exhausted window on a 200 is recorded, not a block');
  assert.deepEqual(l.remaining('github', p), { limit: 5000, remaining: 0, resetMs: c.now() + 600_000 });
  // 403 with an exhausted window: that ACCOUNT, until the reset.
  const t1 = l.observe('github', p, 403, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(c.now() / 1000 + 600) });
  assert.deepEqual([t1.scope, t1.retryAfterMs], ['principal', 600_000]);
  assert.equal(l.blocked('github', 'p_other'), null, 'another account is not blocked by an account limit');
  // 429 without account evidence: host-wide (separate credentials do not get around it).
  const t2 = l.observe('gitlab.com', p, 429, { 'retry-after': '30' });
  assert.deepEqual([t2.scope, t2.retryAfterMs], ['host', 30_000]);
  assert.equal(l.blocked('gitlab.com', 'p_other').retryAfterMs, 30_000);
  assert.equal(l.blocked('gitlab.com', 'anon').retryAfterMs, 30_000);
  // A later, shorter wait never shortens the block.
  l.observe('gitlab.com', p, 429, { 'retry-after': '1' });
  assert.equal(l.blocked('gitlab.com', p).retryAfterMs, 30_000);
  // 429 with nothing: the default backoff; 503 + Retry-After: host-wide; 503 alone: not throttling.
  assert.equal(l.observe('host:a.test', 'anon', 429, {}).retryAfterMs, DEFAULT_BACKOFF_MS);
  assert.equal(l.observe('host:b.test', p, 503, {}), null);
  assert.equal(l.observe('host:b.test', p, 503, { 'retry-after': '7' }).scope, 'host');
  // Blocks expire.
  c.advance(30_001);
  assert.equal(l.blocked('gitlab.com', p), null);
});

test('the gate: a block fails new requests with SOURCE_RATE_LIMITED and retryAfterMs; a short one that fits is waited out', async () => {
  const c = clock();
  const l = new HostLedger({ dir: null, now: c.now, sleep: c.sleep });
  l.observe('github', 'p', 429, { 'retry-after': '20' });
  await assert.rejects(l.gate({ family: 'github', principal: 'p', concurrency: 8, signal: never, deadline: c.now() + 60_000 }), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 20_000 && e.retryable === true);
  // A wait within inlineWaitMs that fits the deadline is waited out (the fake clock advances).
  const release = await l.gate({ family: 'github', principal: 'p', concurrency: 8, signal: never, deadline: c.now() + 60_000, inlineWaitMs: 20_000 });
  release();
  release(); // idempotent
  // A wait that does not fit the deadline fails.
  l.observe('github', 'p', 429, { 'retry-after': '20' });
  await assert.rejects(l.gate({ family: 'github', principal: 'p', concurrency: 8, signal: never, deadline: c.now() + 10_000, inlineWaitMs: 30_000 }), (e) => e.code === 'SOURCE_RATE_LIMITED');
  // Cancellation and deadline before admission.
  const aborted = AbortSignal.abort();
  await assert.rejects(l.gate({ family: 'x', principal: 'p', concurrency: 1, signal: aborted, deadline: c.now() + 1000 }), (e) => e.code === 'SOURCE_CANCELLED');
  await assert.rejects(l.gate({ family: 'x', principal: 'p', concurrency: 1, signal: never, deadline: c.now() - 1 }), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
});

test('plugin-reported throttling: tied to its key, at least 1 s, default backoff, never shorter than the server time', () => {
  const c = clock();
  const l = new HostLedger({ dir: null, now: c.now });
  assert.equal(l.report('google-api', 'p_a', 10, null).retryAfterMs, 1000, 'at least 1 s');
  assert.equal(l.report('google-api', 'p_b', null, null).retryAfterMs, DEFAULT_BACKOFF_MS);
  assert.equal(l.report('google-api', 'p_c', 5000, 120_000).retryAfterMs, 120_000, 'the response Retry-After wins');
  assert.equal(l.blocked('google-content', 'p_a'), null, 'another family is untouched');
  assert.equal(l.blocked('google-api', 'p_z'), null, 'another account is untouched');
});

test('concurrency: the family limit holds; waiting respects cancellation and the deadline', async () => {
  const l = new HostLedger({ dir: await dir() });
  const releases = [];
  for (let i = 0; i < 2; i += 1) releases.push(await l.gate({ family: 'github', principal: 'p', concurrency: 2, signal: never, deadline: Date.now() + 60_000 }));
  const controller = new AbortController();
  const waiting = l.gate({ family: 'github', principal: 'q', concurrency: 2, signal: controller.signal, deadline: Date.now() + 60_000 });
  controller.abort();
  await assert.rejects(waiting, (e) => e.code === 'SOURCE_CANCELLED');
  await assert.rejects(l.gate({ family: 'github', principal: 'q', concurrency: 2, signal: never, deadline: Date.now() + 120 }), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
  const third = l.gate({ family: 'github', principal: 'q', concurrency: 2, signal: never, deadline: Date.now() + 60_000 });
  releases[0]();
  (await third)();
  releases[1]();
  l.close();
});

test('token bucket: 5 per minute across sources; a token that does not arrive before the deadline is SOURCE_RATE_LIMITED', async () => {
  const c = clock();
  const l = new HostLedger({ dir: await dir(), now: c.now, sleep: c.sleep });
  const bucket = { name: 'archive', capacity: 5, perMinute: 5 };
  for (let i = 0; i < 5; i += 1) (await l.gate({ family: 'gitlab.com', principal: `p${i}`, concurrency: 4, bucket, signal: never, deadline: c.now() + 1000 }))();
  await assert.rejects(l.gate({ family: 'gitlab.com', principal: 'p6', concurrency: 4, bucket, signal: never, deadline: c.now() + 1000 }), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 12_000);
  // With time before the deadline, the gate waits for the next token (fake clock).
  (await l.gate({ family: 'gitlab.com', principal: 'p6', concurrency: 4, bucket, signal: never, deadline: c.now() + 60_000 }))();
  assert.equal(Math.floor(l.tokens('gitlab.com', bucket)), 0);
  l.close();
});

// A second process on the same ledger file.
function child(d, script) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { HostLedger } from ${JSON.stringify(LEDGER_JS)}; const l = new HostLedger({ dir: ${JSON.stringify(d)} }); ${script}`], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (c) => {
      out += c;
    });
    p.on('error', reject);
    resolve({ process: p, output: () => out, exited: new Promise((r) => p.on('exit', (code) => r(code))) });
  });
}

test('two processes share blocks, windows and buckets through hosts.db', async () => {
  const d = await dir();
  const here = new HostLedger({ dir: d });
  const p = here.principal(['same-token-value']);
  const other = await child(d, `const p = l.principal(['same-token-value']); l.observe('github', p, 429, { 'retry-after': '300' }); l.observe('gitlab.com', p, 200, { 'ratelimit-limit': '2000', 'ratelimit-remaining': '17', 'ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60) }); console.log(p);`);
  assert.equal(await other.exited, 0);
  assert.equal(other.output().trim(), p, 'the same credential gives the same principal in both processes');
  const block = here.blocked('github', 'p_unrelated');
  assert.ok(block && block.retryAfterMs > 290_000, 'a host-wide block set by another process binds this one, for every principal');
  await assert.rejects(here.gate({ family: 'github', principal: p, concurrency: 8, signal: never, deadline: Date.now() + 60_000 }), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 290_000);
  assert.equal(here.remaining('gitlab.com', p).remaining, 17);
  // The other process empties the archive bucket; this process finds it empty.
  const bucket = { name: 'archive', capacity: 5, perMinute: 5 };
  const taker = await child(d, `for (let i = 0; i < 5; i += 1) (await l.gate({ family: 'gitlab.com', principal: 'x', concurrency: 4, bucket: ${JSON.stringify(bucket)}, signal: new AbortController().signal, deadline: Date.now() + 1000 }))();`);
  assert.equal(await taker.exited, 0);
  await assert.rejects(here.gate({ family: 'gitlab.com', principal: 'y', concurrency: 4, bucket, signal: never, deadline: Date.now() + 1000 }), (e) => e.code === 'SOURCE_RATE_LIMITED');
  here.close();
});

test('concurrency slots are shared across processes; a dead holder is reclaimed', async () => {
  const d = await dir();
  const here = new HostLedger({ dir: d });
  // The other process takes the only slot and keeps it until stdin closes, then exits WITHOUT releasing it.
  const holder = await child(d, `await l.gate({ family: 'github', principal: 'p', concurrency: 1, signal: new AbortController().signal, deadline: Date.now() + 600000 }); console.log('held'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));`);
  await new Promise((resolve) => {
    const check = () => (holder.output().includes('held') ? resolve() : setTimeout(check, 10));
    check();
  });
  await assert.rejects(here.gate({ family: 'github', principal: 'p', concurrency: 1, signal: never, deadline: Date.now() + 150 }), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED', 'the slot held by the other process is respected');
  const waiting = here.gate({ family: 'github', principal: 'p', concurrency: 1, signal: never, deadline: Date.now() + 30_000 });
  holder.process.stdin.end();
  assert.equal(await holder.exited, 0);
  (await waiting)(); // the dead holder's slot was reclaimed
  here.close();
});

test('fallback: an unusable ledger file warns once, accounts in memory, and keeps known blocks', async () => {
  const d = await dir();
  const file = path.join(d, 'not-a-dir');
  await writeFile(file, 'x');
  const warnings = [];
  const l = new HostLedger({ dir: file, warn: (m) => warnings.push(m) });
  assert.equal(l.shared, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /in this process only/);
  l.observe('github', 'anon', 429, { 'retry-after': '60' });
  await assert.rejects(l.gate({ family: 'github', principal: 'anon', concurrency: 8, signal: never, deadline: Date.now() + 10_000 }), (e) => e.code === 'SOURCE_RATE_LIMITED');
});

test('sharedLedger: one instance per directory in a process', async () => {
  const d = await dir();
  assert.equal(sharedLedger(d), sharedLedger(d));
  assert.notEqual(sharedLedger(d), sharedLedger(await dir()));
});

test('cancellation while waiting out a short block ends the wait with SOURCE_CANCELLED', async () => {
  const l = new HostLedger({ dir: null });
  l.observe('github', 'p', 429, { 'retry-after': '5' });
  const controller = new AbortController();
  const waiting = l.gate({ family: 'github', principal: 'p', concurrency: 8, signal: controller.signal, deadline: Date.now() + 60_000, inlineWaitMs: 10_000 });
  controller.abort();
  await assert.rejects(waiting, (e) => e.code === 'SOURCE_CANCELLED');
});

test('a block recorded while a request waits for a slot binds it', async () => {
  const l = new HostLedger({ dir: null });
  const first = await l.gate({ family: 'github', principal: 'p', concurrency: 1, signal: never, deadline: Date.now() + 60_000 });
  const queued = l.gate({ family: 'github', principal: 'q', concurrency: 1, signal: never, deadline: Date.now() + 60_000 });
  l.observe('github', 'p', 429, { 'retry-after': '120' }); // the in-flight request was throttled
  first();
  await assert.rejects(queued, (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 100_000, 'the queued request never goes out');
});

test('a server wait longer than 24 h is never shortened and survives a restart; malformed values get the default backoff', async () => {
  const d = await dir();
  const c = clock();
  const first = new HostLedger({ dir: d, now: c.now });
  const twoDays = 2 * 24 * 3600;
  assert.equal(first.observe('github', 'anon', 429, { 'retry-after': String(twoDays) }).retryAfterMs, twoDays * 1000);
  first.close();
  // The process "restarts" one hour later: a new ledger instance on the same file, a new job.
  c.advance(3600_000);
  const second = new HostLedger({ dir: d, now: c.now });
  await assert.rejects(second.gate({ family: 'github', principal: 'p_new_job', concurrency: 8, signal: never, deadline: c.now() + 60_000 }), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === twoDays * 1000 - 3600_000);
  // A ten-year HTTP date is kept as given too.
  const far = second.observe('host:far.test', 'anon', 429, { 'retry-after': new Date(c.now() + 10 * 365 * 86_400_000).toUTCString() });
  assert.equal(far.retryAfterMs, 10 * 365 * 86_400_000);
  // Malformed: not a delta-seconds or HTTP date (negative, fractional, 11+ digits) → ignored, default backoff.
  for (const bad of ['-5', '1.5', '99999999999', 'soon']) assert.equal(second.observe(`host:${bad.length}.test`, 'anon', 429, { 'retry-after': bad }).retryAfterMs, DEFAULT_BACKOFF_MS, bad);
  // A plugin report is kept as given (no cap).
  assert.equal(second.report('host:y.test', 'p', 30 * 86_400_000, null).retryAfterMs, 30 * 86_400_000);
  second.close();
});

// Another process holds the write lock of hosts.db: the next shared write fails and the instance falls back.
async function lockedBy(d) {
  const { DatabaseSync } = await import('node:sqlite');
  const other = new DatabaseSync(path.join(d, 'hosts.db'));
  other.exec('BEGIN IMMEDIATE');
  return () => {
    other.exec('ROLLBACK');
    other.close();
  };
}

test('fallback after reading a shared block keeps it (scope and deadline) until the original deadline', async () => {
  const d = await dir();
  const c = clock();
  const writer = new HostLedger({ dir: d, now: c.now });
  writer.observe('github', 'p_any', 429, { 'retry-after': String(48 * 3600) }); // host-wide, 48 h
  writer.close();
  const warnings = [];
  const reader = new HostLedger({ dir: d, now: c.now, sleep: c.sleep, busyTimeoutMs: 1, warn: (m) => warnings.push(m) });
  assert.equal(reader.blocked('github', 'anon').retryAfterMs, 48 * 3600_000, 'learned from the shared file');
  const unlock = await lockedBy(d);
  reader.observe('gitlab.com', 'anon', 200, { 'ratelimit-limit': '10', 'ratelimit-remaining': '9', 'ratelimit-reset': String(c.now() / 1000 + 60) }); // a shared write → busy → fallback
  unlock();
  assert.equal(reader.shared, false, 'the instance fell back to in-process accounting');
  assert.match(warnings[0], /already seen are kept/);
  c.advance(47 * 3600_000);
  await assert.rejects(reader.gate({ family: 'github', principal: 'p_new', concurrency: 8, signal: never, deadline: c.now() + 60_000 }), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 3600_000, 'still blocked, with the remaining time');
  c.advance(3600_000);
  (await reader.gate({ family: 'github', principal: 'p_new', concurrency: 8, signal: never, deadline: c.now() + 60_000 }))();
});

test('block() mirrors the final shared maximum: a longer deadline from another process survives a fallback', async () => {
  const d = await dir();
  const c = clock();
  const a = new HostLedger({ dir: d, now: c.now });
  a.observe('github', 'p', 429, { 'retry-after': String(30 * 3600) });
  a.close();
  const b = new HostLedger({ dir: d, now: c.now, busyTimeoutMs: 1, warn: () => {} });
  assert.equal(b.observe('github', 'p', 429, { 'retry-after': '60' }).retryAfterMs, 30 * 3600_000, 'the shared, longer deadline wins');
  const unlock = await lockedBy(d);
  b.observe('host:other.test', 'anon', 429, {}); // shared write → busy → fallback
  unlock();
  assert.equal(b.shared, false);
  c.advance(29 * 3600_000);
  assert.equal(b.blocked('github', 'p').retryAfterMs, 3600_000, 'kept in memory with the 30 h deadline, not the local 60 s');
});

test('windows and bucket states read from the shared file survive a fallback', async () => {
  const d = await dir();
  const c = clock();
  const bucket = { name: 'archive', capacity: 5, perMinute: 5 };
  const a = new HostLedger({ dir: d, now: c.now });
  a.observe('gitlab.com', 'p', 200, { 'ratelimit-limit': '2000', 'ratelimit-remaining': '7', 'ratelimit-reset': String(c.now() / 1000 + 600) });
  for (let i = 0; i < 5; i += 1) (await a.gate({ family: 'gitlab.com', principal: 'p', concurrency: 4, bucket, signal: never, deadline: c.now() + 1000 }))();
  a.close();
  const b = new HostLedger({ dir: d, now: c.now, busyTimeoutMs: 1, warn: () => {} });
  assert.equal(b.remaining('gitlab.com', 'p').remaining, 7);
  assert.equal(Math.floor(b.tokens('gitlab.com', bucket)), 0);
  const unlock = await lockedBy(d);
  b.observe('host:other.test', 'anon', 429, {});
  unlock();
  assert.equal(b.shared, false);
  assert.equal(b.remaining('gitlab.com', 'p').remaining, 7, 'the window is remembered');
  assert.equal(Math.floor(b.tokens('gitlab.com', bucket)), 0, 'the tokens other processes took stay taken');
});
