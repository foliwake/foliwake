// One cleaning in a process of its own, for tests that stop it, run two at once, or take the disk away.
// The argument is JSON: `file` (the configuration), `site`, `shown`, `candidates`, and optionally `limits`, `pauseMs`,
// `hold: { commit, folder }` (right before that commit, holding everything, it makes the file `held` in the folder and
// waits until there is a file `go`),
// and `kill: { commit, when }`: the process ends itself right before or after that commit, counted from 0.
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';
import { loadProjectConfig } from '../../dist/sites/config.js';

const { file, site: id, shown, candidates, limits, pauseMs = 0, kill, hold } = JSON.parse(process.argv[2]);
const { sites } = await loadProjectConfig({ file, env: {} });

function waitFor(folder) {
  writeFileSync(path.join(folder, 'held'), '');
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(path.join(folder, 'go'))) Atomics.wait(cell, 0, 0, 10); // the test ends this process at the latest
}

let commits = 0;
function onCommit(_name, when) {
  if (kill && commits === kill.commit && when === kill.when) process.kill(process.pid, 'SIGKILL');
  if (hold && commits === hold.commit && when === 'before') waitFor(hold.folder);
  if (when === 'after') commits += 1;
}

const site = sites.get(id);
const result = await cleanSite({ site, shown, candidates, by: 'operator:test', limits, pauseMs, onCommit });
console.log(JSON.stringify(result));
