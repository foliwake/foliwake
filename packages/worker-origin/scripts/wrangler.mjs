// The Wrangler that bundles the Workers (build.mjs) and runs them in the local Workers runtime for the test of
// both (test/workers-runtime). `node packages/worker-origin/scripts/wrangler.mjs` prints its version.
import { fileURLToPath } from 'node:url';

// The version the Workers were last tested with. Set WRANGLER to use an installed one instead.
export const WRANGLER_VERSION = '4.157.0';

export function wranglerCommand() {
  if (process.env.WRANGLER) return { command: process.env.WRANGLER, prefix: [] };
  return { command: 'npx', prefix: ['--yes', `wrangler@${WRANGLER_VERSION}`] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(WRANGLER_VERSION);
