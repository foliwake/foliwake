// When a batch check asks this server about a site, it also looks, at most every ten minutes per scratch folder, for
// spooled parts of sessions that ended elsewhere (spool.ts sweepScratch). The scratch folder is this process's cache;
// so is the time of its last sweep, kept in memory: another process sweeps its own folder.
import type { UploadContext } from './context.js';
import { readSession } from './sessions.js';
import { sweepScratch } from './spool.js';

const SWEEP_EVERY_MS = 10 * 60 * 1000;
const lastSwept = new Map<string, number>();

// Whether the session with this id is open: its parts are still needed.
async function isOpen(context: UploadContext, id: string): Promise<boolean> {
  const found = await readSession(context.site.store, id);
  return found !== null && found.value.state === 'open';
}

/** Sweeps the site's scratch folder unless it was swept in the last ten minutes. Never throws. */
export async function sweepScratchNow(context: UploadContext): Promise<void> {
  const now = context.settings.now();
  const { scratchDir } = context.site;
  if (now - (lastSwept.get(scratchDir) ?? -Infinity) < SWEEP_EVERY_MS) return;
  lastSwept.set(scratchDir, now);
  await sweepScratch(context.site, (id) => isOpen(context, id), now);
}
