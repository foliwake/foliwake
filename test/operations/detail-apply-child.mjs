// One cleaning in a process of its own, for tests that stop it, run two at once, or take the disk away.
// The argument is JSON: `file` (the configuration), `site`, `shown`, `candidates`, and optionally `limits`, `pauseMs`,
// and `kill: { commit, when }`: the process ends itself right before or after that commit, counted from 0.
import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';
import { loadProjectConfig } from '../../dist/sites/config.js';

const { file, site: id, shown, candidates, limits, pauseMs = 0, kill } = JSON.parse(process.argv[2]);
const { sites } = await loadProjectConfig({ file, env: {} });

let commits = 0;
function onCommit(_name, when) {
  if (kill && commits === kill.commit && when === kill.when) process.kill(process.pid, 'SIGKILL');
  if (when === 'after') commits += 1;
}

const site = sites.get(id);
const result = await cleanSite({ site, shown, candidates, by: 'operator:test', limits, pauseMs, onCommit });
console.log(JSON.stringify(result));
