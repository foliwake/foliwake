// The GAQ checks required before the snapshot (decision log,
// "Required before the snapshot"), run with the REAL git-markdown
// connector through the coordinator and the engine acquisition against the
// forge emulator, with a shared on-disk host ledger (hosts.db):
//   1. two sources and two processes sharing one ledger;
//   2. identical credentials under different settings (one principal);
//   3. an access-token change without a reset of a host-wide limit (and the
//      documented approximation for account-level limits);
//   4. a 429 incl. cancellation while waiting; retryAfterMs preserved;
//   5. no credentials and no response bodies in stored data.
// Plugin-reported throttling (op.reportRateLimit) does not apply to this
// connector (it never uses op.fetch); the engine and the Docs worker cover it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';
import { startForge } from './forge.js';
import { PNG, installed, page, removeDir, tempDir } from './helpers.js';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'child-sync.mjs');
const MARKER = `BODY-MARKER-${randomBytes(6).toString('hex')}`;
const T1 = `ghp_FIRSTTOKEN${randomBytes(8).toString('hex')}`;
const T2 = `ghp_SECONDTOKEN${randomBytes(8).toString('hex')}`;
let forge;
let registry;
const dirs = [];
before(async () => {
  forge = await startForge({ private: { 'acme/private': T1 } });
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
  const files = { 'docs/index.md': page('home', 'Home', '![i](i.png)', { path: '/docs' }), 'docs/i.png': PNG, 'docs/b.md': page('b', 'B', 'b', { path: '/docs/b' }) };
  for (const project of ['acme/one', 'acme/two', 'acme/three', 'acme/private', 'acme/public', 'acme/wait']) await forge.repos.create(project, files);
});
after(async () => {
  await forge?.close();
  await Promise.all(dirs.map(removeDir));
});

async function site(project, { credentials } = {}) {
  const dir = await tempDir('gaq');
  dirs.push(dir);
  return { dir, site: makeSite({ dir, registry, sources: [{ id: 'docs', plugin: 'git-markdown', owns: ['/docs'], settings: settingsOf(project), ...(credentials ? { credentials } : {}) }] }) };
}
const settingsOf = (project) => ({ repository: `https://github.com/${project}`, branch: 'main', subfolder: 'docs' });
const sync = (s, ledgerDir, extra = {}) => ((lastStartedAt = Date.now()), syncSource(s.site, 'docs', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: ledgerDir }), testSeams: { acquisition: forge.seam }, acquisition: { idleMs: 5000 }, ...extra }));
/** A fault that answers the next request to `host` once with `status`, `headers` and a body carrying MARKER. */
let lastSentAt = 0;
let lastStartedAt = 0;
/**
 * retryAfterMs must be the server's wait, never shortened. It is computed while the job runs, so it lies
 * between the wait left when the job ENDED (minus 2 s: second granularity of rate-limit headers and
 * rounding) and the wait left when the job STARTED (+1 s granularity) — bracketed by the clock, so a
 * slow or loaded machine never makes the bound flaky.
 */
function waitUntil(retryAfterMs, endsAt, startedAt = lastStartedAt) {
  const atStart = endsAt - startedAt;
  const atEnd = endsAt - Date.now();
  assert.ok(retryAfterMs <= atStart + 1000 && retryAfterMs >= atEnd - 2000, `retryAfterMs ${retryAfterMs}, server wait left at job start ${atStart}, now ${atEnd}`);
}
function once(host, status, headers, onSent) {
  let used = false;
  const fault = (req, res, info) => {
    if (used || info.host !== host) return false;
    used = true;
    lastSentAt = Date.now();
    res.on('finish', () => onSent?.());
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ message: `throttled ${MARKER}` }));
    return true;
  };
  forge.faults.push(fault);
  return () => forge.faults.splice(forge.faults.indexOf(fault), 1);
}
const rateDiag = (r) => r.diagnostics.find((d) => d.code === 'SOURCE_RATE_LIMITED');

/** Every file below `dir` as bytes (sqlite files included). */
async function allBytes(dir) {
  const out = [];
  for (const name of await readdir(dir, { recursive: true })) {
    const file = path.join(dir, name);
    if ((await stat(file)).isFile()) out.push([file, await readFile(file)]);
  }
  return out;
}

describe('GAQ pre-checks with the git-markdown connector', () => {
  test('1+4. two sources and two processes share one ledger: a host-wide 429 binds a second source and a second process; retryAfterMs is preserved; nothing reaches the host', async () => {
    const ledgerDir = await tempDir('ledger');
    dirs.push(ledgerDir);
    once('api.github.com', 429, { 'retry-after': '120' });
    const a = await site('acme/one');
    const ra = await sync(a, ledgerDir);
    assert.equal(ra.code, 'SOURCE_RATE_LIMITED', ra.message);
    const blockEnds = lastSentAt + 120_000;
    waitUntil(ra.retryAfterMs, blockEnds);
    assert.equal(rateDiag(ra).retryable, true);
    // Source B: another site and repository of the same host family, a NEW ledger instance on the same file.
    const b = await site('acme/two');
    const m = forge.mark();
    const rb = await sync(b, ledgerDir);
    assert.equal(rb.code, 'SOURCE_RATE_LIMITED');
    waitUntil(rb.retryAfterMs, blockEnds);
    // Process 2: a third site in another Node process on the same ledger directory.
    const c = await tempDir('gaq-child');
    dirs.push(c);
    lastStartedAt = Date.now();
    const { stdout } = await promisify(execFile)(process.execPath, ['--no-warnings', CHILD, JSON.stringify({ dir: c, registryFile: installed.registryFile, ledgerDir, seam: forge.seam, settings: settingsOf('acme/three') })], { env: process.env });
    const child = JSON.parse(stdout);
    assert.notEqual(child.pid, process.pid);
    assert.equal(child.code, 'SOURCE_RATE_LIMITED', JSON.stringify(child));
    waitUntil(child.retryAfterMs, blockEnds);
    assert.deepEqual(forge.since(m).requests, [], 'neither the second source nor the second process reached the host');
  });

  test('2+3. identical credentials under different settings share one principal; another token is not bound by an ACCOUNT block; a token change does not lift a HOST-WIDE block', async () => {
    const ledgerDir = await tempDir('ledger');
    dirs.push(ledgerDir);
    // GitHub's account window exhausted (x-ratelimit-remaining: 0): an account-level block for the principal of T1.
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    once('api.github.com', 403, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset });
    const x = await site('acme/private', { credentials: { token: 'DOCS_GIT_TOKEN_A' } });
    const rx = await sync(x, ledgerDir, { env: { DOCS_GIT_TOKEN_A: T1 } });
    assert.equal(rx.code, 'SOURCE_RATE_LIMITED', rx.message);
    const accountEnds = Number(reset) * 1000;
    waitUntil(rx.retryAfterMs, accountEnds);
    // The same value under another credential setting (another env variable, another site): the same principal → blocked, no request.
    const y = await site('acme/private', { credentials: { token: 'OTHER_VARIABLE' } });
    let m = forge.mark();
    const ry = await sync(y, ledgerDir, { env: { OTHER_VARIABLE: T1 } });
    assert.equal(ry.code, 'SOURCE_RATE_LIMITED');
    assert.deepEqual(forge.since(m).requests, []);
    // A different token is a different principal: an account-level block does not bind it (GAQ-12 approximation, documented).
    const z = await site('acme/public', { credentials: { token: 'DOCS_GIT_TOKEN_Z' } });
    const rz = await sync(z, ledgerDir, { env: { DOCS_GIT_TOKEN_Z: T2 } });
    assert.equal(rz.status, 'selected', `${rz.code}: ${rz.message}`);

    // A host-wide limit (429 without account-window evidence) is NOT reset by changing the token.
    once('api.github.com', 429, { 'retry-after': '300' });
    const w = await site('acme/public', { credentials: { token: 'DOCS_GIT_TOKEN_W' } });
    const rw = await sync(w, ledgerDir, { env: { DOCS_GIT_TOKEN_W: T2 } });
    const hostEnds = lastSentAt + 300_000;
    assert.equal(rw.code, 'SOURCE_RATE_LIMITED');
    m = forge.mark();
    for (const value of [T1, `ghp_ROTATED${randomBytes(8).toString('hex')}`, null]) {
      const again = value === null ? await site('acme/public') : await site('acme/public', { credentials: { token: 'ROTATED' } });
      const r = await sync(again, ledgerDir, value === null ? {} : { env: { ROTATED: value } });
      assert.equal(r.code, 'SOURCE_RATE_LIMITED', `token ${value === null ? 'none' : 'changed'}: ${r.message}`);
      // The longest block in force wins: T1 also still has its account block (reset +600 s).
      waitUntil(r.retryAfterMs, value === T1 ? Math.max(hostEnds, accountEnds) : hostEnds);
    }
    assert.deepEqual(forge.since(m).requests, [], 'a changed token never reached the host during the host-wide block');
  });

  test('4. a short 429 is waited out inline (one retry through the gate); cancellation during that wait ends the job promptly with SOURCE_CANCELLED', async () => {
    const ledgerDir = await tempDir('ledger');
    dirs.push(ledgerDir);
    // Without cancellation: Retry-After 1 s → waited out, retried once, selected.
    once('api.github.com', 429, { 'retry-after': '1' });
    const m = forge.mark();
    const ok = await sync(await site('acme/wait'), ledgerDir);
    assert.equal(ok.status, 'selected', `${ok.code}: ${ok.message}`);
    const api = forge.since(m).requests.filter((r) => r.host === 'api.github.com');
    assert.equal(api[0].status, 429);
    assert.equal(api[1].path, api[0].path, 'the same request was sent again after the wait');
    // With cancellation while waiting: Retry-After 8 s; the job is cancelled as soon as the 429 was sent.
    const controller = new AbortController();
    let abortedAt = 0;
    once('api.github.com', 429, { 'retry-after': '8' }, () => {
      abortedAt = Date.now();
      controller.abort();
    });
    const m2 = forge.mark();
    const cancelled = await sync(await site('acme/wait'), ledgerDir, { signal: controller.signal, cancelGraceMs: 2000 });
    const tookMs = Date.now() - abortedAt;
    assert.ok(abortedAt > 0);
    assert.equal(cancelled.code, 'SOURCE_CANCELLED', cancelled.message);
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.diagnostics.filter((d) => d.code === 'SOURCE_CANCELLED').every((d) => d.retryable === false), JSON.stringify(cancelled.diagnostics));
    console.log(`# cancellation while waiting on Retry-After 8 s: the job ended ${tookMs} ms after the abort`);
    assert.ok(tookMs < 4000, `the wait ended with the cancellation (${tookMs} ms after it, Retry-After was 8 s)`);
    assert.equal(forge.since(m2).requests.filter((r) => r.host === 'api.github.com').length, 1, 'no request after the cancellation');
    // Q5: a cancelled job is never retried automatically: a job cancelled before it starts sends nothing, and nothing follows later.
    const pre = new AbortController();
    pre.abort();
    const m3 = forge.mark();
    const early = await sync(await site('acme/wait'), ledgerDir, { signal: pre.signal });
    assert.equal(early.code, 'SOURCE_CANCELLED', early.message);
    assert.deepEqual(forge.since(m3).requests, [], 'nothing was sent for a cancelled job');
  });

  test('5. no credential values and no response bodies in any stored file (state databases, snapshots, cache, ledger)', async () => {
    const ledgerDir = await tempDir('ledger');
    dirs.push(ledgerDir);
    once('api.github.com', 429, { 'retry-after': '1' });
    const s = await site('acme/private', { credentials: { token: 'DOCS_GIT_TOKEN' } });
    const ok = await sync(s, ledgerDir, { env: { DOCS_GIT_TOKEN: T1 } });
    assert.equal(ok.status, 'selected', `${ok.code}: ${ok.message}`);
    once('api.github.com', 403, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60) });
    await forge.repos.commit('acme/private', { 'docs/b.md': page('b', 'B', 'changed', { path: '/docs/b' }) });
    const limited = await sync(s, ledgerDir, { env: { DOCS_GIT_TOKEN: T1 } });
    assert.equal(limited.code, 'SOURCE_RATE_LIMITED');
    const files = [...(await allBytes(s.dir)), ...(await allBytes(ledgerDir))];
    assert.ok(files.some(([f]) => f.endsWith('hosts.db')) && files.some(([f]) => f.endsWith('cache.db')) && files.some(([f]) => f.endsWith('publisher.sqlite')), files.map(([f]) => path.basename(f)).join(' '));
    const forms = [T1, Buffer.from(T1).toString('base64'), Buffer.from(`x-access-token:${T1}`).toString('base64'), encodeURIComponent(T1), MARKER];
    for (const [file, bytes] of files) for (const form of forms) assert.equal(bytes.includes(Buffer.from(form)), false, `${form === MARKER ? 'a response body' : 'a credential'} in ${path.relative(path.dirname(s.dir), file)}`);
  });
});
