// Runs a compiled engine entry point after checking that dist/ matches the
// sources. Never builds and never runs stale output: a compile
// error or a forgotten build stops here with an actionable message.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DIST, staleReason } from './stamp.js';

export async function loadEngine(relative) {
  const reason = staleReason();
  if (reason) {
    console.error(`Foliwake: ${reason}. Run \`pnpm build\` (or any \`pnpm foliwake …\` / \`pnpm test\` command, which build first), then retry.`);
    process.exit(1);
  }
  return import(pathToFileURL(path.join(DIST, relative)).href);
}
