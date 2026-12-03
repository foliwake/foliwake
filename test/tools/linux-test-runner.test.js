// tools/linux-test/run.sh must exit non-zero when
// either Linux test run (A or B) fails, while still running both parts and
// printing their summaries. Runs the real script with a stub `docker`
// executable first on PATH (no Docker, no image, no network): the stub
// "builds", and each `docker run` prints a node:test-style summary and exits
// with the status the test chooses.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RUNNER = path.join(REPO, 'tools/linux-test/run.sh');
const hasRsync = spawnSync('rsync', ['--version']).status === 0;

const STUB = `#!/bin/sh
# Stub docker for test/tools/linux-test-runner.test.js.
[ "$1" = build ] && exit 0
name=''
prev=''
for arg in "$@"; do [ "$prev" = --name ] && name=$arg; prev=$arg; done
[ -n "\${STUB_ARGS:-}" ] && echo "$name $*" >> "$STUB_ARGS"
case "$name" in
  foliwake-test-linux-build-*) echo '# linux install+build: ok'; exit "\${STUB_BUILD:-0}" ;;
  foliwake-test-linux-a-*) code=\${STUB_A:-0} ;;
  foliwake-test-linux-b-*) code=\${STUB_B:-0} ;;
  *) echo "unexpected docker call: $*" >&2; exit 99 ;;
esac
fail=0; [ "$code" -ne 0 ] && fail=1
echo '# container: stub'
echo "ℹ tests 1"
echo "ℹ pass $((1 - fail))"
echo "ℹ fail $fail"
exit "$code"
`;

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-linux-runner-'));
  await writeFile(path.join(dir, 'docker'), STUB);
  await chmod(path.join(dir, 'docker'), 0o755);
});
after(() => (dir ? rm(dir, { recursive: true, force: true }) : undefined));

function run(env, name) {
  const result = spawnSync('sh', [RUNNER, path.join(dir, `work-${name}`), path.join(dir, `log-${name}`)], {
    env: { ...process.env, ...env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

describe('tools/linux-test/run.sh exit status', { skip: hasRsync ? false : 'rsync is not installed (the runner copies the repository with rsync)' }, () => {
  test('run A fails → exit 1; both parts ran and printed their summaries', () => {
    const { status, out } = run({ STUB_A: '1', STUB_B: '0' }, 'a');
    assert.equal(status, 1, out);
    assert.match(out, /== run a: exit 1[\s\S]*ℹ fail 1/);
    assert.match(out, /== run b: exit 0[\s\S]*ℹ fail 0/);
    assert.match(out, /linux-test: FAILED \(run A exit 1, run B exit 0\)/);
  });
  test('run B fails → exit 1', () => {
    const { status, out } = run({ STUB_A: '0', STUB_B: '1' }, 'b');
    assert.equal(status, 1, out);
    assert.match(out, /== run a: exit 0/);
    assert.match(out, /== run b: exit 1[\s\S]*ℹ fail 1/);
    assert.match(out, /linux-test: FAILED \(run A exit 0, run B exit 1\)/);
  });
  test('both pass → exit 0', () => {
    const { status, out } = run({ STUB_A: '0', STUB_B: '0' }, 'ok');
    assert.equal(status, 0, out);
    assert.match(out, /linux-test: passed \(run A and run B exit 0\)/);
  });
  test('a failing install/build stops before the runs → exit 1', () => {
    const { status, out } = run({ STUB_BUILD: '1' }, 'build');
    assert.equal(status, 1, out);
    assert.doesNotMatch(out, /== run a/);
  });
  test('FOLIWAKE_TEST_CONCURRENCY is forwarded to both runs when set, and only then', async () => {
    const argsFile = path.join(dir, 'args-set');
    assert.equal(run({ FOLIWAKE_TEST_CONCURRENCY: '3', STUB_ARGS: argsFile }, 'conc').status, 0);
    const calls = (await readFile(argsFile, 'utf8')).trim().split('\n');
    for (const part of ['a', 'b']) assert.ok(calls.some((c) => c.startsWith(`foliwake-test-linux-${part}-`) && c.includes(' -e FOLIWAKE_TEST_CONCURRENCY=3 ')), calls.join('\n'));
    const unsetFile = path.join(dir, 'args-unset');
    assert.equal(run({ FOLIWAKE_TEST_CONCURRENCY: '', STUB_ARGS: unsetFile }, 'noconc').status, 0);
    assert.doesNotMatch(await readFile(unsetFile, 'utf8'), /FOLIWAKE_TEST_CONCURRENCY/);
    for (const bad of ['0', 'two', '1 --privileged']) {
      const { status, out } = run({ FOLIWAKE_TEST_CONCURRENCY: bad }, `bad-${bad.length}`);
      assert.equal(status, 2, out);
      assert.match(out, /must be a positive integer/);
    }
  });
});
