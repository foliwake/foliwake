// Runs a compiled engine entry point after checking that dist/ matches the
// sources. Never builds and never runs stale output: a compile
// error or a forgotten build stops here with an actionable message.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DIST, staleReason } from './stamp.js';

/**
 * The URL of a compiled engine module. `relative` must name a file inside dist/: a path that leaves it (`..`, an
 * absolute path) is refused before anything is imported, so this loader never reaches another package.
 */
export function engineModuleUrl(relative) {
  const target = path.resolve(DIST, relative);
  const inside = path.relative(DIST, target);
  const leaves = inside === '' || inside.split(path.sep)[0] === '..' || path.isAbsolute(inside);
  if (leaves) throw new Error(`Foliwake: ${relative} is not a module of the engine's dist/`);
  return pathToFileURL(target).href;
}

export async function loadEngine(relative) {
  const reason = staleReason();
  if (reason) {
    console.error(`Foliwake: ${reason}. Run \`pnpm build\` (or any \`pnpm foliwake …\` / \`pnpm test\` command, which build first), then retry.`);
    process.exit(1);
  }
  return import(engineModuleUrl(relative));
}
