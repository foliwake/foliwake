// When a batch check asks this server about a site, it also looks, at most every ten minutes per scratch folder, for
// spooled parts of sessions that ended elsewhere (spool.ts sweepScratch), and for scratch folders of processes that
// are abandoned (scratch-folder.ts). The scratch folder is this process's own cache; so is the time of its last
// sweep, kept in memory: another process sweeps its own folder.
import type { UploadContext } from './context.js';
import { isExpired, readSession } from './sessions.js';
import { removeAbandonedFolders } from './scratch-folder.js';
import { sweepScratch } from './spool.js';

const SWEEP_EVERY_MS = 10 * 60 * 1000;
/** By scratch folder: when it was last swept, and where the next sweep goes on in its list of folders. */
const sweeps = new Map<string, { at: number; next: number }>();

// Whether the session with this id still needs its parts: open and not expired.
async function isNeeded(context: UploadContext, id: string): Promise<boolean> {
  const found = await readSession(context.site.store, id);
  return found !== null && found.value.state === 'open' && !isExpired(found.value, context.settings.now());
}

/** Sweeps the site's scratch folder unless it was swept in the last ten minutes. Never throws. */
export async function sweepScratchNow(context: UploadContext): Promise<void> {
  const now = context.settings.now();
  const { scratchDir } = context.site;
  const last = sweeps.get(scratchDir) ?? { at: -Infinity, next: 0 };
  if (now - last.at < SWEEP_EVERY_MS) return;
  sweeps.set(scratchDir, { at: now, next: last.next });
  const next = await sweepScratch(context.site, (id) => isNeeded(context, id), now, last.next);
  sweeps.set(scratchDir, { at: now, next });
  await removeAbandonedFolders(scratchDir, now);
}
