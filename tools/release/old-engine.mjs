// The engine that was released before must read, recover and work on what the new one writes: going back to it needs
// that (docs/development.md, `pnpm test:old-engine`). Which commit that is, and that the test really ran with it.
import { execFileSync, spawnSync } from 'node:child_process';

import { refuseUnless } from './decision.mjs';
import { positionOf } from './state.mjs';

/** Before the first release: the newest engine that servers have run, an image of main. Not used after it. */
export const BEFORE_THE_FIRST_RELEASE = '3e33daa567af831cf2e3482783258c279a857487';

/** The commit of the newest release. A number that has a tag and no page was never released. */
export function olderCommit(used, { commit, history }) {
  const newest = used.find(({ page }) => page !== null);
  const older = newest ? newest.tag?.commit : BEFORE_THE_FIRST_RELEASE;
  const position = positionOf(history, older);
  const isOlder = position > 0 && position < positionOf(history, commit);
  refuseUnless(isOlder, `The engine to go back to (${older}) is not an older commit of main than ${commit}.`);
  return older;
}

/** The counts that node prints at the end of a test run: `# pass 5`, or `ℹ pass 5` in its other form. */
function countsIn(output) {
  const lines = output.matchAll(/^(?:#|ℹ) (pass|fail|cancelled|skipped|todo) (\d+)$/gm);
  return Object.fromEntries([...lines].map(([, name, count]) => [name, Number(count)]));
}

const headOf = (folder) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim();

function runTest(candidateFolder, olderFolder) {
  const env = { ...process.env, FOLIWAKE_OLD_ENGINE: olderFolder };
  const { status, stdout, stderr } = spawnSync('pnpm', ['test:old-engine'], {
    cwd: candidateFolder,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15 * 60_000,
  });
  return { status, output: `${stdout}${stderr}` };
}

/** How many tests `pnpm test:old-engine` has: an empty file of tests passes as one. Change it with them. */
export const TESTS = 5;

/**
 * Runs the test of the checkout `candidate` with the built checkout `older`. `commits`: which ones they must be.
 * Refused when a checkout is another one, when both are the same engine, and when the test did not run whole.
 */
export function testOldEngine({ candidate, older }, commits, { log, run = runTest }) {
  const found = { candidate: headOf(candidate), older: headOf(older) };
  for (const name of ['candidate', 'older']) {
    refuseUnless(found[name] === commits[name], `The ${name} checkout has ${found[name]}, not ${commits[name]}.`);
  }
  refuseUnless(found.older !== found.candidate, `Both checkouts have ${found.older}: that tests nothing.`);
  const { status, output } = run(candidate, older);
  log(output);
  const { pass, fail, cancelled, skipped, todo } = countsIn(output);
  const isWhole = [fail, cancelled, skipped, todo].every((count) => count === 0);
  refuseUnless(status === 0 && fail === 0, `The engine ${found.older} does not work on what this one writes.`);
  refuseUnless(pass === TESTS && isWhole, `The test with the engine ${found.older} was skipped, or not run whole.`);
  log(`The engine ${found.older} works on what ${found.candidate} writes.`);
}
