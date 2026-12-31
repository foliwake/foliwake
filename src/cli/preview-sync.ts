// `foliwake preview <page-id>… --sync` (fast preview): before the preview, each snapshot source that has
// one of these pages is synced for those pages only (their items are read again; every other item is kept
// by its unchanged fingerprint or read when it changed upstream), as the dashboard's «Preview this page».
import { engineError } from '../core/operations/engine-errors.js';
import { scrubberFor } from '../core/scrub.js';
import type { CredentialedSite } from '../sites/config.js';
import { sitePrivateValues } from '../sites/private-values.js';
import { type SyncResult, syncSource } from '../sources/coordinator.js';
import { loadRegistry } from '../sources/registry.js';
import { isWorkingFolder, readManifest, readSelection } from '../sources/snapshots.js';
import { liveSyncInputs } from '../operations/site-content.js';
import { withoutSystemErrors } from '../shared/system-errors.js';
import { UsageError } from './describe-error.js';
import type { ErrorJson } from './error-json.js';

/** Native IDs of `pages` in the selected snapshot of each snapshot source that has any. */
async function itemsBySource(config: CredentialedSite, pages: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const source of config.sources.filter((s) => s.enabled && !isWorkingFolder(s))) {
    const selection = await readSelection(config, source.id);
    if (!selection) continue;
    const items = (await readManifest(config, source.id, selection.snapshot)).items.filter((item) => pages.includes(item.page_id));
    if (items.length) out.set(source.id, items.map((item) => item.native_id));
  }
  return out;
}

/** The documented error, with the private values and the folders of the site hidden as core does; stderr has them. */
function syncErrorJson(config: CredentialedSite, result: SyncResult): ErrorJson {
  const scrub = scrubberFor(sitePrivateValues(config, null));
  const message = scrub(withoutSystemErrors(result.message));
  return { error: engineError(result.code ?? 'SOURCE_SYNC_FAILED', message) };
}

/** An accepted sync is followed by the preview, whose result is the answer with --json. */
function reportSynced(result: SyncResult, json: boolean | undefined): void {
  if (json) return;
  const read = result.scope?.read.length ?? 0;
  const kept = result.scope?.retained.length ?? 0;
  console.log(`Synced ${result.source}: ${read} file(s) read, ${kept} kept unchanged.`);
}

function reportNotSynced(config: CredentialedSite, result: SyncResult, json: boolean | undefined): void {
  if (json) console.log(JSON.stringify(syncErrorJson(config, result), null, 2));
  console.error(`Not synced ${result.source} (${result.code ?? result.status}): ${result.message}`);
}

/** Syncs the sources of `pages`; null when every sync was accepted, else the exit status (1). */
export async function syncPreviewedPages(config: CredentialedSite, pages: readonly string[], options: { content?: string; json?: boolean }): Promise<number | null> {
  if (pages.length === 0) throw new UsageError('--sync syncs the pages you preview: name them (`preview <page-id>… --sync`).');
  if (options.content) throw new UsageError('--sync reads the site\'s sources; --content previews a folder instead: give one of them.');
  const scoped = await itemsBySource(config, pages);
  const registry = await loadRegistry();
  for (const [source, nativeIds] of scoped) {
    const result = await syncSource(config, source, { registry, env: process.env, ...liveSyncInputs(config), waitForRunning: true, scope: { kind: 'items', nativeIds } });
    if (!result.accepted) {
      reportNotSynced(config, result, options.json);
      return 1;
    }
    reportSynced(result, options.json);
  }
  return null;
}
