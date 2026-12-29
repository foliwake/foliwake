// The pages of the preview that show older data than there is now: a version of a file in Media that was replaced,
// an alt text, or the data of a collection. Pages marks them «Data updated»; the release view names them, so that
// the dashboard offers «Update preview» for them too, though no source has an edit.
import { readView } from '../core/pages/view.js';
import type { CoreRuntime } from '../core/runtime.js';
import type { Site } from '../sites/config.js';
import type { Job } from './operations.js';
import { siteRelease } from './release.js';

/** Page IDs without those `waiting` counts already (their source changed); null: cannot be told. */
async function updatedPages(runtime: CoreRuntime, siteId: string, preview: string): Promise<string[] | null> {
  const view = await readView(runtime, siteId, preview);
  if (!view.dataKnown) return null;
  return view.rows.filter((row) => row.dataUpdated && !row.edited).map((row) => row.id);
}

/** Rejects when the time of the request is over. */
function overTime(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

interface Asked {
  runtime: CoreRuntime;
  /** For the whole answer: the reads of the bucket stop at it. */
  timeoutMs: number;
  jobs: readonly Job[];
}

/** `GET /api/sites/:id/release`: the release view (release.ts) with `dataUpdated`, which never fails it. */
export async function releaseView(site: Site, { runtime, timeoutMs, jobs }: Asked) {
  const signal = AbortSignal.timeout(timeoutMs);
  const view = await siteRelease(site, { signal, timeoutMs, jobs });
  if (!view.available || view.preview === null) return view;
  const pages = updatedPages(runtime, site.id, view.preview.release);
  const dataUpdated = await Promise.race([pages, overTime(signal)]).catch(() => null);
  return { ...view, dataUpdated };
}
