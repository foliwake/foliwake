// Admin hardening: the cross-process write lock, symlinked configuration
// files, the session check before the request body and the repository
// check's git process on timeout.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { ROOT, folderSite, request, runAdminCli, signIn, startAdmin, tempProject, waitFor, writeConfig } from './helpers.js';

const { WriteLock, lockFileOf } = await import('../../dist/admin/writes.js');

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

async function project(config, ids = ['alpha']) {
  const p = await tempProject(ids);
  cleanup.push(() => rm(p.dir, { recursive: true, force: true }));
  if (config) p.bytes = await writeConfig(p.file, config);
  return p;
}

const deadLock = () => `999999\n${hostname()}\n2026-01-01T00:00:00.000Z\nfeedfacefeedface\n`;
const sideFiles = async (dir) => (await readdir(dir)).filter((n) => /\.(tmp|stale|admin-lock|break)$/.test(n) || n.includes('.admin-lock'));

describe('cross-process write lock', () => {
  test('stale-lock break with three concurrent breakers, 300 rounds: never two holders, nothing left behind', async () => {
    const p = await project(null);
    await writeFile(p.file, '{}');
    let overlaps = 0;
    for (let round = 0; round < 300; round += 1) {
      await writeFile(lockFileOf(p.file), deadLock()); // a dead process on this host left it
      let inside = 0;
      let overlap = false;
      const work = async () => {
        inside += 1;
        if (inside > 1) overlap = true;
        await new Promise((resolve) => setTimeout(resolve, 3));
        inside -= 1;
      };
      const results = await Promise.allSettled([new WriteLock(p.file), new WriteLock(p.file), new WriteLock(p.file)].map((l) => l.run(work)));
      assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled'], `round ${round}`);
      if (overlap) overlaps += 1;
    }
    assert.equal(overlaps, 0, 'rounds with two lock holders at once');
    assert.deepEqual(await sideFiles(p.dir), []);
  });

  test('separate processes breaking the same stale lock at once: work never interleaves', async () => {
    const p = await project(null);
    await writeFile(p.file, '{}');
    const log = path.join(p.dir, 'enter-exit.log');
    const script = path.join(p.dir, 'contender.mjs');
    await writeFile(
      script,
      `import { appendFileSync } from 'node:fs';
const { WriteLock } = await import(${JSON.stringify(path.join(ROOT, 'dist/admin/writes.js'))});
const [file, log] = process.argv.slice(2);
await new WriteLock(file, { waitMs: 20000 }).run(async () => {
  appendFileSync(log, 'enter\\n');
  await new Promise((r) => setTimeout(r, 5));
  appendFileSync(log, 'exit\\n');
});
`,
    );
    const runOne = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, p.file, log], { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        child.stderr.on('data', (d) => (err += d));
        child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
      });
    for (let round = 0; round < 15; round += 1) {
      await writeFile(lockFileOf(p.file), deadLock());
      await Promise.all([runOne(), runOne(), runOne()]);
    }
    const lines = (await readFile(log, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 15 * 3 * 2);
    for (let i = 0; i < lines.length; i += 2) assert.deepEqual(lines.slice(i, i + 2), ['enter', 'exit'], `interleaved at line ${i}`);
    assert.deepEqual(await sideFiles(p.dir), []);
  });

  test('a lock is never empty; an old empty lock is broken, a fresh one waits (503)', async () => {
    const p = await project(null);
    await writeFile(p.file, '{}');
    const lock = lockFileOf(p.file);
    // While held, the lock has content (pid, host, time, token).
    await new WriteLock(p.file).run(async () => {
      const text = await readFile(lock, 'utf8');
      assert.match(text, new RegExp(`^${process.pid}\\n${hostname().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\S+\\n[0-9a-f]{32}\\n$`));
    });
    await writeFile(lock, '');
    await assert.rejects(new WriteLock(p.file, { waitMs: 200 }).run(async () => 1), (e) => e.status === 503 && e.code === 'CONFIG_LOCKED');
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    assert.equal(await new WriteLock(p.file, { waitMs: 200 }).run(async () => 'acquired'), 'acquired');
    // A lock of an earlier build (pid, host, time — no token) of a dead process is broken at once.
    await writeFile(lock, `999999\n${hostname()}\nx\n`);
    assert.equal(await new WriteLock(p.file, { waitMs: 200 }).run(async () => 'acquired'), 'acquired');
    assert.deepEqual(await sideFiles(p.dir), []);
  });

  test('release removes only our own lock; a lock of another host is never broken and the error says how to remove it', async () => {
    const p = await project(null);
    await writeFile(p.file, '{}');
    const lock = lockFileOf(p.file);
    const other = `4242\n${hostname()}\nnow\n${'ab'.repeat(16)}\n`;
    await new WriteLock(p.file).run(async () => {
      await writeFile(lock, other); // the lock no longer holds our token
    });
    assert.equal(await readFile(lock, 'utf8'), other, 'someone else’s lock is left alone');
    await writeFile(lock, `1\nanother-host.example\nnow\n${'cd'.repeat(16)}\n`);
    await assert.rejects(new WriteLock(p.file, { waitMs: 150 }).run(async () => 1), (e) => e.code === 'CONFIG_LOCKED' && e.message.includes('another-host.example') && e.message.includes(`delete ${lock} by hand`));
    assert.match(await readFile(lock, 'utf8'), /another-host\.example/, 'never broken');
  });
});

describe('symlinked configuration', () => {
  test('a symlinked --config: saves go to the real file, the link stays a link, lock and temp files live next to the target', async () => {
    const p = await project(null, ['alpha']);
    const realDir = path.join(p.dir, 'real');
    await mkdir(realDir);
    const real = path.join(realDir, 'site.config.json');
    const site = { ...folderSite('alpha'), code: { root: '../code-alpha', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../content-alpha' } }], stateDir: '../state-alpha' };
    await writeConfig(real, { version: 1, sites: [site] });
    await symlink(real, p.file);
    const a = await startAdmin(p.file);
    cleanup.push(() => a.stop());
    assert.match(a.stdout, new RegExp(`configuration ${real.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(resolved from `));
    const client = await signIn(a);
    // The startup text describes this build: source integration is on (no "not available" line).
    assert.match(a.stdout, /Content sources: check, sync, preview and publish run only when you start them/);
    assert.doesNotMatch(a.stdout, /not available in this build/);
    const view = (await client.get('/api/project')).json;
    assert.equal(view.configFile, real);
    const res = await client.put('/api/sites/alpha', { revision: view.revision, site: { ...site, previewBaseHost: 'linked.alpha.localhost' } });
    assert.equal(res.status, 200, res.text);
    assert.ok((await lstat(p.file)).isSymbolicLink(), 'the link is still a link');
    assert.equal(JSON.parse(await readFile(real, 'utf8')).sites[0].previewBaseHost, 'linked.alpha.localhost');
    assert.equal(JSON.parse(await readFile(p.file, 'utf8')).sites[0].previewBaseHost, 'linked.alpha.localhost', 'the CLI path sees the change');
    assert.deepEqual(await sideFiles(realDir), []);
    assert.deepEqual(await sideFiles(p.dir), []);
  });

  test('a symlinked directory resolves too; a link to a missing file is refused at start', async () => {
    const p = await project(null, ['alpha']);
    await writeConfig(p.file, { version: 1, sites: [folderSite('alpha')] });
    const linkedDir = path.join(path.dirname(p.dir), `${path.basename(p.dir)}-link`);
    await symlink(p.dir, linkedDir);
    cleanup.push(() => rm(linkedDir, { force: true }));
    const a = await startAdmin(path.join(linkedDir, 'foliwake.config.json'));
    cleanup.push(() => a.stop());
    const client = await signIn(a);
    assert.equal((await client.get('/api/project')).json.configFile, await realpath(p.file));
    const dangling = path.join(p.dir, 'dangling.json');
    await symlink(path.join(p.dir, 'nowhere.json'), dangling);
    const refused = await runAdminCli(['--config', dangling, '--create', '--port', '0']);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /symbolic link to a file that does not exist/);
  });
});

describe('request handling and check timeouts', () => {
  test('unauthenticated requests get 401 before any body is read (no 413/415)', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] });
    const a = await startAdmin(p.file);
    cleanup.push(() => a.stop());
    const big = 'x'.repeat(2_000_000);
    for (const headers of [{ 'Content-Type': 'text/plain' }, { 'Content-Type': 'application/json' }]) {
      const res = await request(a, { method: 'POST', path: '/api/config/validate', headers: { Origin: a.origin, ...headers }, body: big });
      assert.equal(res.status, 401);
    }
    const client = await signIn(a);
    const csrfFirst = await request(a, { method: 'POST', path: '/api/config/validate', headers: { Cookie: client.cookie, Origin: a.origin, 'Content-Type': 'text/plain' }, body: big });
    assert.equal(csrfFirst.status, 403, 'CSRF is checked before the body too');
    const tooBigSignIn = await request(a, { method: 'POST', path: '/auth/sign-in?returnTo=%2F', headers: { Origin: a.origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `email=${big}` });
    assert.ok(tooBigSignIn.status >= 400 && tooBigSignIn.status < 500, `sign-in bodies are small: ${tooBigSignIn.status}`);
  });

  test('a hanging git is killed when the repository check times out', async () => {
    const p = await project({ version: 1, sites: [folderSite('alpha')] });
    const bin = path.join(p.dir, 'fake-bin');
    await mkdir(bin);
    const pidFile = path.join(p.dir, 'git.pid');
    await writeFile(path.join(bin, 'git'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 60000);\n`);
    await chmod(path.join(bin, 'git'), 0o755);
    const a = await startAdmin(p.file, { env: { PATH: `${bin}:${process.env.PATH}`, FOLIWAKE_ADMIN_CHECK_TIMEOUT_MS: '1000' } });
    cleanup.push(() => a.stop());
    const client = await signIn(a);
    const started = Date.now();
    const res = await client.post('/api/sites/alpha/checks/repository');
    assert.ok(Date.now() - started < 3000, 'bounded');
    assert.equal(res.json.ok, false);
    assert.match(res.json.message, /did not finish in time/);
    const pid = Number(await readFile(pidFile, 'utf8'));
    const gone = () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return error.code === 'ESRCH';
      }
    };
    await waitFor(gone, `the git process ${pid} is gone`);
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the git process is gone');
  });
});
