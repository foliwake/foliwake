// Engine-level acquisition: rate limits (GA-8, GAQ-2/15), authorization and
// redirects (design §2.8, GAC-5, R4-OD1), listing verification and the
// incremental walk, hash mismatches, plan refusals, cancellation, and two
// processes syncing the same binding (one download).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';

import { acquisitionRoot } from '../../dist/sources/acquisition/cache.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { startEmulator, Repos } from './emulator.js';
import { PNG, expectedEntries, gh, gl, hostsSince, readAllReadable, session } from './acquire-helpers.js';
import { removeDir, tempDir } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let emulator;
let root;
let hook = null;
const dirs = [];
before(async () => {
  root = await tempDir('repos');
  emulator = await startEmulator({ repos: new Repos(root), private: { 'acme/private': 'ghp_PRIVATETOKEN123456', 'group/private': 'glpat-PRIVATETOKEN123456' }, hook: (req, res, info) => (hook ? hook(req, res, info) : false) });
  const files = { 'docs/a.md': '# A\n', 'docs/b.md': '# B\n', 'docs/img.png': PNG, 'docs/deep/c.md': 'c\n', 'README.md': 'r\n' };
  for (const project of ['acme/net', 'acme/private', 'group/net', 'group/private']) await emulator.repos.create(project, files);
});
after(async () => {
  await emulator?.close();
  await Promise.all([root, ...dirs].map(removeDir));
});
async function stateDir() {
  const d = await tempDir('state');
  dirs.push(d);
  return d;
}

describe('rate limits (GA-8)', () => {
  test('429 + Retry-After on raw: the job fails retryable; no host of the family is contacted again by it, a concurrent source, or another site', async () => {
    const ledger = new HostLedger({ dir: null });
    hook = (req, res, info) => {
      if (info.host === 'raw.githubusercontent.com') {
        res.writeHead(429, { 'retry-after': '120' }).end();
        return true;
      }
      return false;
    };
    try {
      // One request at a time, so every request of job A has been answered when it fails.
      const a = session(emulator, { stateDir: await stateDir(), request: gh('acme/net'), ledger, options: { githubConcurrency: 1 } });
      await assert.rejects(a.access.pin(), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryable === true && e.retryAfterMs > 110_000 && e.retryAfterMs <= 120_000);
      await a.session.close();
      const from = emulator.stats.hits.length;
      // A second source (another binding) and a second site (another state dir) in the same process.
      for (const request of [gh('acme/net', { subfolder: '' }), gh('acme/net')]) {
        const b = session(emulator, { stateDir: await stateDir(), request, ledger });
        await assert.rejects(b.access.pin(), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 100_000);
        await b.session.close();
      }
      assert.deepEqual(hostsSince(emulator, from), {}, 'zero requests to github.com, api, codeload and raw');
      // Another family (GitLab) is unaffected.
      const g = session(emulator, { stateDir: await stateDir(), request: gl('group/net'), ledger });
      await g.access.pin();
      await g.session.close();
    } finally {
      hook = null;
    }
  });

  test('a secondary-limit 403 (Retry-After) on the API fails the job with SOURCE_RATE_LIMITED; a plain 403 is SOURCE_FORBIDDEN', async () => {
    hook = (req, res, info) => {
      if (info.host === 'api.github.com' && info.path.includes('/contents')) {
        res.writeHead(403, { 'retry-after': '30', 'x-ratelimit-remaining': '4000', 'x-ratelimit-limit': '5000' }).end('{"message":"You have exceeded a secondary rate limit"}');
        return true;
      }
      return false;
    };
    try {
      const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/net') });
      await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 25_000);
    } finally {
      hook = null;
    }
    hook = (req, res, info) => {
      if (info.host === 'api.github.com' && info.path.includes('/contents')) {
        res.writeHead(403).end('{"message":"Resource not accessible"}');
        return true;
      }
      return false;
    };
    try {
      const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/net') });
      await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_FORBIDDEN' && !/secondary/.test(e.message));
    } finally {
      hook = null;
    }
  });

  test('gitlab.com archive bucket: 5 per minute across 6 sources; the sixth is SOURCE_RATE_LIMITED, nothing downloaded', async () => {
    const ledger = new HostLedger({ dir: null });
    const sessions = [];
    for (let i = 0; i < 6; i += 1) sessions.push(session(emulator, { stateDir: await stateDir(), sourceId: `s${i}`, request: gl('group/net'), ledger, options: { method: 'archive' }, deadlineMs: 10_000 }));
    // (The next bucket token is 12 s away, beyond the 10 s deadline: the sixth fails at once.)
    const from = emulator.stats.hits.length;
    // Six sources at once.
    const results = await Promise.all(sessions.map((s) => s.access.pin().then(() => 'ok', (e) => e.code)));
    await Promise.all(sessions.map((s) => s.session.close()));
    assert.deepEqual([...results].sort(), ['SOURCE_RATE_LIMITED', 'ok', 'ok', 'ok', 'ok', 'ok']);
    assert.equal(emulator.stats.hits.slice(from).filter((h) => h.path.endsWith('/archive.tar.gz')).length, 5, 'five archive requests reached gitlab.com');
  });
});

describe('authorization, signed URLs and redirects (design §2.8)', () => {
  test('GitHub private: the token goes to github.com, api and raw only — never to codeload; the signed Location never appears anywhere', async () => {
    const token = 'ghp_PRIVATETOKEN123456';
    for (const method of ['archive', 'per-file']) {
      const from = emulator.stats.hits.length;
      const dir = await stateDir();
      const s = { ...session(emulator, { stateDir: dir, request: gh('acme/private', { auth: { credential: 'token' } }), token, options: { method } }), stateDirPath: dir };
      await s.access.pin();
      await readAllReadable(s.access);
      const hits = emulator.stats.hits.slice(from);
      assert.ok(hits.filter((h) => h.host === 'codeload.github.com').every((h) => !h.auth), 'codeload never saw an Authorization header');
      if (method === 'archive') assert.ok(hits.some((h) => h.host === 'codeload.github.com'));
      for (const h of hits.filter((x) => x.host !== 'codeload.github.com')) assert.ok(h.auth, `${h.host} got the token`);
      const signed = emulator.stats.signed.at(-1);
      const everything = JSON.stringify(s.session.report) + s.logs.join('\n') + JSON.stringify(await s.access.entries());
      assert.ok(!everything.includes(token) && !everything.includes(signed ?? 'none'), 'no token or signed URL in the report, logs or entries');
      assert.ok(s.secrets.leaks(`x${signed}`) || method === 'per-file', 'the signed Location is registered as a secret');
      await s.session.close();
      // Nothing secret in the cache files (sqlite + objects).
      const { readFile: read, stat } = await import('node:fs/promises');
      const root = acquisitionRoot(s.stateDirPath, 'git');
      for (const name of await readdir(root, { recursive: true })) {
        const file = path.join(root, name);
        if (!(await stat(file)).isFile()) continue;
        const bytes = await read(file);
        assert.ok(!bytes.includes(token) && (!signed || !bytes.includes(signed)), `${file} holds no token or signed URL`);
      }
    }
  });

  test('without the token a private repository is "not found or not accessible", never empty', async () => {
    const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/private') });
    await assert.rejects(s.access.pin(), (e) => (e.code === 'SOURCE_UNAUTHORIZED' || e.code === 'SOURCE_UNAVAILABLE') && e.retryable === false);
  });

  test('a tarball Location to another host, repository or commit is refused before connecting', async () => {
    for (const bad of ['https://evil.example.test/acme/private/legacy.tar.gz/COMMIT', 'https://codeload.github.com/other/repo/legacy.tar.gz/COMMIT', 'https://codeload.github.com/acme/private/legacy.tar.gz/0000000000000000000000000000000000000000', 'http://codeload.github.com/acme/private/legacy.tar.gz/COMMIT']) {
      hook = (req, res, info) => {
        const m = /\/tarball\/([0-9a-f]{40})$/.exec(info.path);
        if (info.host === 'api.github.com' && m) {
          res.writeHead(302, { location: `${bad.replace('COMMIT', m[1])}?token=SIGNEDsecret0123456789` }).end();
          return true;
        }
        return false;
      };
      try {
        const from = emulator.stats.hits.length;
        const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/private', { auth: { credential: 'token' } }), token: 'ghp_PRIVATETOKEN123456', options: { method: 'archive' } });
        await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_UNAVAILABLE' && /unexpected address/.test(e.message) && !e.message.includes('SIGNEDsecret'), bad);
        const hosts = hostsSince(emulator, from);
        assert.equal(hosts['evil.example.test'], undefined);
        assert.equal(hosts['codeload.github.com'], undefined, `${bad}: never contacted`);
        assert.ok(!s.logs.join('\n').includes('SIGNEDsecret'));
      } finally {
        hook = null;
      }
    }
  });

  test('an expired signed URL (codeload 403) repeats the API request once', async () => {
    let first = true;
    hook = (req, res, info) => {
      if (info.host === 'codeload.github.com' && first) {
        first = false;
        res.writeHead(403).end('expired');
        return true;
      }
      return false;
    };
    try {
      const from = emulator.stats.hits.length;
      const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/private', { auth: { credential: 'token' } }), token: 'ghp_PRIVATETOKEN123456', options: { method: 'archive' } });
      await s.access.pin();
      const tarball = emulator.stats.hits.slice(from).filter((h) => h.host === 'api.github.com' && h.path.includes('/tarball/'));
      assert.equal(tarball.length, 2);
    } finally {
      hook = null;
    }
  });

  test('GitLab: any redirect is refused with the "configure the final HTTPS repository address" fix; a renamed repository (301) needs a binding transfer', async () => {
    hook = (req, res, info) => {
      if (info.host === 'gitlab.com' && info.path.startsWith('/api/v4/')) {
        res.writeHead(302, { location: 'https://gitlab.com/elsewhere' }).end();
        return true;
      }
      return false;
    };
    try {
      const s = session(emulator, { stateDir: await stateDir(), request: gl('group/net') });
      await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable === false && /configure the final HTTPS repository address/i.test(e.message));
    } finally {
      hook = null;
    }
    hook = (req, res, info) => {
      if (info.path.endsWith('/git-upload-pack')) {
        res.writeHead(301, { location: 'https://github.com/acme/renamed.git/git-upload-pack' }).end();
        return true;
      }
      return false;
    };
    try {
      const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/net') });
      await assert.rejects(s.access.resolve(), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable === false && /never followed/.test(e.message) && /transfer of the source binding/.test(e.message));
    } finally {
      hook = null;
    }
  });

  test('GitLab private with a token (Bearer on the API, Basic oauth2 on smart HTTP)', async () => {
    const s = session(emulator, { stateDir: await stateDir(), request: gl('group/private', { auth: { credential: 'token' } }), token: 'glpat-PRIVATETOKEN123456' });
    await s.access.pin();
    await readAllReadable(s.access);
    await s.session.close();
  });
});

describe('listings and integrity', () => {
  test('a truncated GitHub listing is completed by the incremental walk and equals the full listing', async () => {
    const files = {};
    for (let i = 0; i < 30; i += 1) files[`docs/d${i % 5}/f${i}.md`] = `file ${i}\n`;
    const commit = await emulator.repos.create('acme/big', files);
    const small = await startEmulator({ repos: emulator.repos, treeMaxEntries: 10 });
    try {
      const state = await stateDir();
      const s = session(small, { stateDir: state, request: gh('acme/big') });
      await s.access.pin();
      assert.deepEqual((await s.access.entries()).map((e) => e.path), (await expectedEntries(emulator.repos, 'acme/big', commit, 'docs')).map((e) => e.path));
      await s.session.close();
      // One subtree changes: unchanged subtrees are copied from the stored listing.
      await emulator.repos.commit('acme/big', { 'docs/d1/f1.md': 'changed\n' });
      const from = small.stats.hits.length;
      const t = session(small, { stateDir: state, request: gh('acme/big') });
      await t.access.pin();
      const treeCalls = small.stats.hits.slice(from).filter((h) => h.path.includes('/git/trees/'));
      assert.ok(treeCalls.length <= 4, `listing cost is bounded by the changed subtrees (${treeCalls.length} tree calls)`);
      assert.equal(Buffer.from(await t.access.read('d1/f1.md', 100)).toString(), 'changed\n');
      await t.session.close();
    } finally {
      await small.close();
    }
  });

  test('a listing that does not hash to the folder tree id is refused; nothing is selected and the cache is unchanged', async () => {
    hook = (req, res, info) => {
      if (info.host === 'api.github.com' && info.path.includes('/git/trees/')) {
        const body = JSON.stringify({ sha: 'x', tree: [{ path: 'a.md', mode: '100644', type: 'blob', sha: '1'.repeat(40), size: 4 }], truncated: false });
        res.writeHead(200, { 'content-type': 'application/json' }).end(body);
        return true;
      }
      return false;
    };
    try {
      const state = await stateDir();
      const s = session(emulator, { stateDir: state, request: gh('acme/net') });
      await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_UNAVAILABLE' && /could not be verified/.test(e.message));
      await s.session.close();
      const binding = (await readdir(acquisitionRoot(state, 'git')))[0];
      assert.deepEqual(await readdir(path.join(acquisitionRoot(state, 'git'), binding, 'objects')), [], 'nothing stored');
    } finally {
      hook = null;
    }
  });

  test('raw serving wrong bytes (e.g. LFS content): the blob is fetched again by id from the API; wrong bytes there too → SOURCE_UNAVAILABLE', async () => {
    hook = (req, res, info) => {
      if (info.host === 'raw.githubusercontent.com' && info.path.endsWith('/a.md')) {
        res.writeHead(200).end('# not A\n');
        return true;
      }
      return false;
    };
    try {
      const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/net') });
      await s.access.pin();
      assert.equal(Buffer.from(await s.access.read('a.md', 100)).toString(), '# A\n');
      await s.session.close();
    } finally {
      hook = null;
    }
    hook = (req, res, info) => {
      if ((info.host === 'raw.githubusercontent.com' && info.path.endsWith('/a.md')) || (info.host === 'api.github.com' && info.path.includes('/git/blobs/'))) {
        res.writeHead(200).end('# not A\n');
        return true;
      }
      return false;
    };
    try {
      const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/net') });
      await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_UNAVAILABLE' && /hash/.test(e.message));
      await s.session.close();
    } finally {
      hook = null;
    }
  });
});

describe('budgets, cancellation and concurrency', () => {
  test('job budgets too small: SOURCE_LIMIT_EXCEEDED before any download; download bytes counted exactly', async () => {
    await emulator.repos.create('acme/budget', { 'docs/big.md': Buffer.alloc(200_000, 0x61) });
    const from = emulator.stats.hits.length;
    // The listing fits the download budget, the file (200 kB) and the archive (repository estimate 100 KiB + listing) do not.
    const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/budget'), maxDownloadBytes: 60_000 });
    await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED' && /nothing was downloaded/.test(e.message));
    assert.ok(!emulator.stats.hits.slice(from).some((h) => h.host === 'raw.githubusercontent.com' || h.host === 'codeload.github.com'));
    const few = session(emulator, { stateDir: await stateDir(), request: gh('acme/net'), limits: { maxRequests: 4 } });
    await assert.rejects(few.access.pin(), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
    const ok = session(emulator, { stateDir: await stateDir(), request: gh('acme/net') });
    await ok.access.pin();
    assert.ok(ok.budget.downloaded > 0 && Number.isInteger(ok.budget.downloaded));
    assert.equal(ok.budget.requests, ok.session.report.requests);
  });

  test('a known low host window: the archive is planned in advance (GAQ-2), or the job is refused with retryAfterMs; nothing is downloaded', async () => {
    for (const [remaining, expected] of [
      [503, 'archive'], // reserve 500 → 3 usable: per-file (4 files) does not fit, one codeload request does
      [3, 'SOURCE_RATE_LIMITED'],
    ]) {
      const low = await startEmulator({ repos: emulator.repos, ghRemaining: remaining });
      try {
        const from = low.stats.hits.length;
        const s = session(low, { stateDir: await stateDir(), request: gh('acme/net') });
        const outcome = await s.access.pin().then(() => s.session.report.method, (e) => (e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs > 3_000_000 ? e.code : `unexpected ${e.code} ${e.retryAfterMs}`));
        assert.equal(outcome, expected);
        if (expected !== 'archive') assert.ok(!low.stats.hits.slice(from).some((h) => h.host === 'raw.githubusercontent.com' || h.host === 'codeload.github.com'), 'nothing downloaded');
        await s.session.close();
      } finally {
        await low.close();
      }
    }
  });

  test('cancellation mid-download: SOURCE_CANCELLED, temp files removed, the lease released', async () => {
    const state = await stateDir();
    const controller = new AbortController();
    hook = (req, res, info) => {
      if (info.host === 'raw.githubusercontent.com') {
        res.writeHead(200, { 'content-length': '1000' });
        res.write('partial');
        controller.abort();
        return true; // never ends
      }
      return false;
    };
    try {
      const s = session(emulator, { stateDir: state, request: gh('acme/net'), signal: controller.signal });
      await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_CANCELLED');
      await s.session.close();
    } finally {
      hook = null;
    }
    const binding = path.join(acquisitionRoot(state, 'git'), (await readdir(acquisitionRoot(state, 'git')))[0]);
    assert.deepEqual(await readdir(path.join(binding, 'tmp')), [], 'no temp folder left');
    const next = session(emulator, { stateDir: state, request: gh('acme/net'), deadlineMs: 5000 });
    await next.access.pin(); // the acquire lease is free immediately
    await next.session.close();
  });

  test('two processes sync the same binding at once: one download, both pin the same result', async () => {
    const state = await stateDir();
    const script = path.join(HERE, 'fixtures', 'pin-child.js');
    const run = () =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ['--no-warnings', script, JSON.stringify({ port: emulator.port, ca: emulator.seam.ca, stateDir: state, request: gh('acme/net', { subfolder: '' }) })], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        p.stdout.on('data', (c) => {
          out += c;
        });
        p.on('error', reject);
        p.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exit ${code}: ${out}`))));
      });
    const from = emulator.stats.hits.length;
    const [x, y] = await Promise.all([run(), run()]);
    assert.equal(x.commit, y.commit);
    assert.deepEqual([x.method, y.method].sort(), ['cache-commit', 'per-file']);
    const raw = emulator.stats.hits.slice(from).filter((h) => h.host === 'raw.githubusercontent.com').length;
    assert.equal(raw, x.downloaded + y.downloaded, 'every blob downloaded once');
    assert.equal(x.downloaded + y.downloaded, 5);
  });
});
