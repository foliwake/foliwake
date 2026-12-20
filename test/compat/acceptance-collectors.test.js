// The acceptance harness's processes and inputs (tools/compat/acceptance/collectors.mjs, site.mjs,
// code-inputs.mjs): a collector past its deadline is killed even when it ignores SIGTERM; when one collector
// fails the other is stopped and both have exited before the call returns; a site whose content cannot be read
// stops the run; a code folder that cannot be read is an error, not an empty folder.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { codeInputs } from '../../tools/compat/acceptance/code-inputs.mjs';
import { collectBoth, runNode } from '../../tools/compat/acceptance/collectors.mjs';
import { loadEngine } from '../../tools/compat/acceptance/engine.mjs';
import { compileSite } from '../../tools/compat/acceptance/site.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * A collector stand-in: writes its PID and, like Playwright, starts a "browser" in a process group of its own
 * and names it in browser.pid. Then it hangs ignoring SIGTERM (engine root "hang") or, once the other stand-in
 * has written its PID, fails (engine root "fail").
 */
const FAKE_COLLECTOR = `
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const [root, , workDir] = process.argv.slice(2);
const browser = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
writeFileSync(workDir + '/browser.pid', String(browser.pid));
writeFileSync(workDir + '/pid', String(process.pid));
if (root === 'fail') {
  const wait = setInterval(() => {
    if (!existsSync(workDir + '/../after/pid')) return;
    clearInterval(wait);
    console.error('broken engine');
    process.exit(1);
  }, 20);
} else {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
`;

const pidIn = async (file) => Number(await readFile(file, 'utf8'));

async function eventuallyGone(pid) {
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  return !alive(pid);
}

/** Kills the stand-in browsers a test leaves (runNode alone does not: collectBoth does). */
async function killBrowsers(dir) {
  for (const file of ['run/browser.pid', 'run/before/browser.pid', 'run/after/browser.pid']) {
    const pid = await pidIn(path.join(dir, file)).catch(() => null);
    if (pid === null || !alive(pid)) continue;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; // EPERM: exited, not yet reaped (macOS)
    }
  }
}

async function withDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-collectors-'));
  try {
    await writeFile(path.join(dir, 'fake.mjs'), FAKE_COLLECTOR);
    await mkdir(path.join(dir, 'run'));
    return await run(dir);
  } finally {
    await killBrowsers(dir);
    await rm(dir, { recursive: true, force: true });
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a collector past its deadline is stopped, with SIGKILL when it ignores SIGTERM', { timeout: 30_000 }, () =>
  withDir(async (dir) => {
    const started = Date.now();
    const args = ['hang', 'sites.json', path.join(dir, 'run'), 'out.json'];
    const result = await runNode(path.join(dir, 'fake.mjs'), args, { timeoutMs: 3_000, graceMs: 300 });
    assert.equal(result.ok, false);
    assert.match(result.reason, /timed out/);
    assert.ok(Date.now() - started < 15_000);
    assert.equal(alive(Number(await readFile(path.join(dir, 'run/pid'), 'utf8'))), false);
  }),
);

test(
  'when one collector fails the other is stopped, and both have exited when the call returns',
  { timeout: 30_000 },
  () =>
    withDir(async (dir) => {
      const options = { script: path.join(dir, 'fake.mjs'), runDir: path.join(dir, 'run'), sitesFile: 'sites.json' };
      const engines = { before: 'fail', after: 'hang' };
      const run = collectBoth({ ...options, engines, timeoutMs: 60_000, graceMs: 300 });
      await assert.rejects(run, /the before engine \(fail\) failed: exit 1\nbroken engine/);
      assert.equal(alive(Number(await readFile(path.join(dir, 'run/after/pid'), 'utf8'))), false);
    }),
);

test('a site whose content folder cannot be read stops the collection', { timeout: 60_000 }, () =>
  withDir(async (dir) => {
    const site = path.join(dir, 'site');
    await mkdir(site);
    const engine = await loadEngine(REPO);
    await assert.rejects(
      compileSite(engine, { name: 'empty', root: site }, path.join(dir, 'work')),
      /CONTENT_READ_FAILED/,
    );
  }),
);

test('an unreadable code folder is an error; a missing one has no inputs', { skip: process.getuid?.() === 0 }, () =>
  withDir(async (dir) => {
    const git = { CODE_ROOTS: ['components', 'styles'], CODE_ROOT_FILES: [], isCapturedInput: () => true };
    await mkdir(path.join(dir, 'components'));
    await writeFile(path.join(dir, 'components', 'a.js'), 'a');
    assert.deepEqual([...(await codeInputs(dir, git)).keys()], ['components/a.js']);
    await chmod(path.join(dir, 'components'), 0o000);
    try {
      await assert.rejects(codeInputs(dir, git), { code: 'EACCES' });
    } finally {
      await chmod(path.join(dir, 'components'), 0o755);
    }
  }),
);
