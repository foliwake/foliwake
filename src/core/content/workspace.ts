import { type ContentRoot, contentFolderRoot, openSiteContentRoot } from '../../operations/site-content.js';
import type { Site } from '../../sites/config.js';
import type { CoreRuntime } from '../runtime.js';

/** The content a local operation reads: the runtime's folder when it holds one (refused where the sources need the ledger), else the site's sources. */
export async function openWorkspaceContent(runtime: CoreRuntime, config: Site, options: { store?: boolean } = {}): Promise<ContentRoot> {
  return runtime.contentFolder ? contentFolderRoot(config, runtime.contentFolder) : openSiteContentRoot(config, options);
}
