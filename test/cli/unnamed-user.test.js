// The CLI under a user id without an entry in /etc/passwd (`docker run --user 1001`): the system then refuses to
// say who the user is (os.userInfo throws ENOENT), and the CLI must run all the same. The refusal is played here by
// a module loaded before the CLI.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const T = { timeout: 60_000 };
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');
const NO_ENTRY = `data:text/javascript,${encodeURIComponent(`
  import os from 'node:os';
  os.userInfo = () => {
    const text = 'A system error occurred: uv_os_get_passwd returned ENOENT (no such file or directory)';
    throw Object.assign(new Error(text), { code: 'ERR_SYSTEM_ERROR' });
  };
`)}`;

function cli(args, env) {
  const options = { env, timeout: 50_000, killSignal: 'SIGKILL' };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', NO_ENTRY, CLI, ...args], options, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, stdout, stderr }),
    );
  });
}

// The image sets no SHELL, so the CLI would ask the system for the user's.
const { SHELL: _shell, ...withoutShell } = process.env;

test('a command runs for a user the system does not know', T, async () => {
  const shown = await cli(['index', 'verify', '--help'], withoutShell);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /Check a whole indexed file/);
  assert.doesNotMatch(shown.stderr, /uv_os_get_passwd/);
});
