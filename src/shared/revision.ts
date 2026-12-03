// The exact engine tree a timing report was produced by (speed work package W0):
// FOLIWAKE_ENGINE_REVISION when the deployment sets it, else the Git commit of
// the engine's own checkout (`git rev-parse HEAD`, read once per process), else
// null. Only a 40/64-hex commit ID (optionally "+dirty") is ever returned.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REVISION = /^[0-9a-f]{40}(?:[0-9a-f]{24})?(?:\+dirty)?$/;
let cached: string | null | undefined;

export function engineRevision(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.FOLIWAKE_ENGINE_REVISION;
  if (typeof configured === 'string' && configured !== '') return REVISION.test(configured) ? configured : null;
  if (cached !== undefined) return cached;
  cached = null;
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim();
    const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no', '--', 'src'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim() !== '';
    const value = `${head}${dirty ? '+dirty' : ''}`;
    cached = REVISION.test(value) ? value : null;
  } catch {
    cached = null;
  }
  return cached;
}
