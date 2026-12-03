// The result of a disabled source in a sync of every source: skipped, nothing read or changed.
import type { SourceConfig } from './config.js';
import type { SyncResult } from './coordinator.js';
import { type SourceSite, isWorkingFolder, readSelection } from './snapshots.js';

export async function skippedSync(site: Pick<SourceSite, 'id' | 'stateDir'>, source: SourceConfig): Promise<SyncResult> {
  const selection = await readSelection(site, source.id);
  return {
    site: site.id,
    source: source.id,
    plugin: source.plugin,
    mode: isWorkingFolder(source) ? 'working-folder' : 'snapshot',
    status: 'skipped',
    accepted: false,
    code: null,
    message: 'disabled (enabled: false); its selected snapshot, published pages and ownership are kept',
    attempt: null,
    snapshot: null,
    selected: selection ? { snapshot: selection.snapshot, sequence: selection.sequence, selected_at: selection.selected_at } : null,
    config_digest: source.configDigest,
    consistency: null,
    revision: null,
    binding: null,
    items: [],
    diagnostics: [],
  };
}
