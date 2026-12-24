// Some deploy scripts live outside this repository, next to the servers they run on.
// FOLIWAKE_DEPLOY_SCRIPTS names a checkout that holds them (same relative paths); without one,
// the tests of those scripts are skipped with a reason instead of failing on a missing file.
import { existsSync } from 'node:fs';
import path from 'node:path';

const ENV = 'FOLIWAKE_DEPLOY_SCRIPTS';

function candidates(root, relative) {
  const inRepo = path.join(root, relative);
  const elsewhere = process.env[ENV] ? [path.join(process.env[ENV], relative)] : [];
  return [inRepo, ...elsewhere];
}

/** The script's path, and a skip reason when no checkout holds it. */
export function deployScript(root, relative) {
  const all = candidates(root, relative);
  const found = all.find((file) => existsSync(file));
  if (found) return { file: found, skip: false };
  return { file: all[0], skip: `${relative} is not in this repository; set ${ENV} to a checkout that holds it` };
}
