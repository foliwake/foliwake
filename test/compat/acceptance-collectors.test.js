// The acceptance harness's processes and inputs (tools/compat/acceptance/collectors.mjs, site.mjs,
// code-inputs.mjs): a collector past its deadline is killed even when it ignores SIGTERM; when one collector
// fails, also before it starts, the other is stopped and both have exited before the call returns; a site whose
// content cannot be read stops the run; a code folder that cannot be read is an error, not an empty folder.
// The browser the collectors share is the parent's (acceptance-collect.test.js tests stopping during startup).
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
 * A collector stand-in (the arguments of collect.mjs): writes its PID, then hangs ignoring SIGTERM (engine
 * root "hang") or, once the other stand-in has written its PID, fails (engine root "fail").
 */
const FAKE_COLLECTOR = `
import { existsSync, writeFileSync } from 'node:fs';
const [root, , workDir] = process.argv.slice(2);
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

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const pidIn = async (file) => Number(await readFile(file, 'utf8'));

async function withDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-collectors-'));
  try {
    await writeFile(path.join(dir, 'fake.mjs'), FAKE_COLLECTOR);
    await mkdir(path.join(dir, 'run'));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function bothOptions(dir, engines) {
  const common = { script: path.join(dir, 'fake.mjs'), runDir: path.join(dir, 'run'), sitesFile: 'sites.json' };
  return { ...common, wsEndpoint: 'ws://127.0.0.1:9/unused', engines, timeoutMs: 60_000, graceMs: 300 };
}

test('a collector past its deadline is stopped, with SIGKILL when it ignores SIGTERM', { timeout: 30_000 }, () =>
  withDir(async (dir) => {
    const started = Date.now();
    const args = ['hang', 'sites.json', path.join(dir, 'run'), 'ws://unused', 'out.json'];
    const result = await runNode(path.join(dir, 'fake.mjs'), args, { timeoutMs: 3_000, graceMs: 300 });
    assert.equal(result.ok, false);
    assert.match(result.reason, /timed out/);
    assert.ok(Date.now() - started < 15_000);
    assert.equal(alive(await pidIn(path.join(dir, 'run/pid'))), false);
  }),
);

test('when one collector fails the other is stopped, and both have exited on return', { timeout: 30_000 }, () =>
  withDir(async (dir) => {
    const run = collectBoth(bothOptions(dir, { before: 'fail', after: 'hang' }));
    await assert.rejects(run, /the before engine \(fail\) failed: exit 1\nbroken engine/);
    assert.equal(alive(await pidIn(path.join(dir, 'run/after/pid'))), false);
  }),
);

test('a collector that cannot even start stops the other one too', { timeout: 30_000 }, () =>
  withDir(async (dir) => {
    await writeFile(path.join(dir, 'run', 'before'), 'a file where the work folder should be');
    await assert.rejects(collectBoth(bothOptions(dir, { before: 'hang', after: 'hang' })), { code: 'EEXIST' });
    // Stopped before or after it wrote its PID: either way it has exited.
    const pid = await pidIn(path.join(dir, 'run/after/pid')).catch(() => null);
    assert.ok(pid === null || !alive(pid));
  }),
);

test('a site whose content folder cannot be read stops the collection', { timeout: 60_000 }, () =>
  withDir(async (dir) => {
    const site = path.join(dir, 'site');
    await mkdir(site);
    const engine = await loadEngine(REPO);
    const compiling = compileSite(engine, { name: 'empty', root: site }, path.join(dir, 'work'));
    await assert.rejects(compiling, /CONTENT_READ_FAILED/);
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
