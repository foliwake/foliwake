// The document of a located page as its source holds it now (`authors.locate`): one statItem of the source's
// plugin (foliwake/plugin-api), with the credentials, limits and seams of an author's view (view.ts). For a Drive
// source that is one files.get: whether the file is a Google Docs document, and its Drive version.
//
// Best effort: a source that cannot answer within STAT_TIMEOUT_MS (credentials, quota, network, a plugin
// without statItem) leaves the answer to the last sync, logged. It never fails the locate.
import type { Site } from '../../sites/config.js';
import { statSourceItem } from '../../sources/view-item.js';
import type { CoreRuntime } from '../runtime.js';
import type { UpstreamSeams } from '../sources/probe-run.js';
import type { FeedingItem } from './locate-page.js';
import { sourceOptions } from './view.js';

/** The document now: its revision as a sync records it, and whether the author view can show it. */
export interface SourceNow {
  revision: string | null;
  viewable: boolean;
}

/** The plugins whose documents live on Google Drive. */
const DRIVE_PLUGINS = new Set(['google-drive-markdown', 'google-docs']);

/** A person waits for the side panel: past this, the answer is the last sync's. */
const STAT_TIMEOUT_MS = 2_000;

/** What the source says of the document now, or null when it was not asked or did not answer. */
export async function sourceNow(
  runtime: CoreRuntime,
  settings: Site,
  feeding: FeedingItem | null,
  upstream: UpstreamSeams,
): Promise<SourceNow | null> {
  if (feeding === null || !DRIVE_PLUGINS.has(feeding.source.plugin)) return null;
  const skipped = (why: string): null => {
    runtime.logDetail(`authors.locate: source ${feeding.source.id} not checked: ${why}`);
    return null;
  };
  try {
    const options = { ...(await sourceOptions(runtime, upstream)), timeoutMs: STAT_TIMEOUT_MS };
    const request = { nativeId: feeding.item.native_id };
    const statted = await statSourceItem(settings, feeding.source.id, request, options);
    if (statted.ok === 'unsupported') return null;
    if (statted.ok === false) return skipped(statted.code);
    const { result } = statted;
    if (result.kind !== 'current') return skipped(result.diagnostic.code);
    return { revision: result.revision, viewable: result.viewable };
  } catch (error) {
    return skipped(error instanceof Error ? error.message : String(error));
  }
}
