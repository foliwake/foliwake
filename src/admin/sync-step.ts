// One admin sync step (sync jobs and «Update preview»), moved out of operations.ts.
//
// The sync waits while another sync of the same source runs (CLI or another admin process):
// SyncOptions.waitForRunning. While it reads, the step carries how far it is (`progress`, and its
// message "Syncing lessons: 12 of 73 files read…"); the job polling shows it, nothing else is added.
import { retryBusy } from '../operations/busy.js';
import { liveSyncInputs } from '../operations/site-content.js';
import type { Problem } from '../shared/problems.js';
import { messageText } from './message-text.js';
import type { CredentialedSite, Site } from '../sites/config.js';
import type { SourceConfig } from '../sources/config.js';
import { DEFAULT_SYNC_TIMEOUT_MS, type SyncResult, syncSource } from '../sources/coordinator.js';
import { deferredNote } from '../sources/deferral.js';
import { readManifest, readSelection } from '../sources/snapshots.js';
import { syncChanges } from './preview-changes.js';
import type { PluginRegistry } from '../sources/registry.js';
import { syncProblems } from '../sources/sync-problems.js';
import { type Job, type JobStep, type OperationsOptions, describeError } from './operations.js';

/** A running sync step's reading progress: items read so far of those this sync reads. */
export interface SyncStepProgress {
  done: number;
  total: number;
}

const SYNC_OK = new Set(['selected', 'unchanged']);

/**
 * The web address of a source's folder, when the source has one people can open: a Google Drive
 * source's configured folder (not the file itself: a problem's file is not known by its Drive ID here).
 */
export function sourceFolderUrl(source: Pick<SourceConfig, 'plugin' | 'settings'> | undefined): string | null {
  if (source?.plugin !== 'google-drive-markdown') return null;
  const folderId = source.settings.folderId;
  return typeof folderId === 'string' && /^[A-Za-z0-9_-]+$/.test(folderId)
    ? `https://drive.google.com/drive/folders/${folderId}`
    : null;
}

/** A sync's problems as the dashboard shows them: its texts under the dashboard's path rule, its file and page as the source names them. */
export function stepProblems(site: Site, result: SyncResult): Problem[] {
  const source = site.sources.find((s) => s.id === result.source);
  const url = sourceFolderUrl(source);
  const text = (value: string | null): string | null => (value === null ? null : messageText(value, site));
  const retryAt = retryAtOf(result);
  return syncProblems(result.diagnostics, source ?? { id: result.source }).map((problem) => ({
    ...problem,
    message: messageText(problem.message, site),
    hint: text(problem.hint),
    details: text(problem.details),
    url: problem.url ?? url,
    facts: {
      ...problem.facts,
      ...(url && !problem.url ? { urlIs: 'source-folder' } : {}),
      ...(retryAt && problem.code === 'SOURCE_RATE_LIMITED' ? { retryAt } : {}),
    },
  }));
}

/** When a rate-limited host may be asked again (ISO time), as the sync reported it; else null. */
function retryAtOf(result: Pick<SyncResult, 'code' | 'retryAfterMs'>): string | null {
  if (result.code !== 'SOURCE_RATE_LIMITED' || typeof result.retryAfterMs !== 'number') return null;
  return new Date(Date.now() + result.retryAfterMs).toISOString();
}

/** The items of `pages` in the selection before the sync ("Preview this page"); null: no scope, an ordinary sync. */
function scopeOf(before: readonly { page_id: string; native_id: string }[] | null, pages: readonly string[] | null) {
  if (pages === null || before === null) return null;
  const wanted = new Set(pages);
  const nativeIds = before.filter((item) => wanted.has(item.page_id)).map((item) => item.native_id);
  return nativeIds.length ? { kind: 'items' as const, nativeIds } : null;
}

/** Never throws. `pages`: read only their items (the others are kept by fingerprint or read when changed). */
export async function runSyncStep(
  ctx: { options: OperationsOptions; enterFetching: (job: Job) => void },
  job: Job,
  site: Site,
  sourceId: string,
  registry: PluginRegistry,
  signal: AbortSignal,
  pages: string[] | null = null,
): Promise<{ ok: boolean; result: SyncResult | null; step: JobStep }> {
  const step: JobStep = {
    kind: 'sync',
    source: sourceId,
    state: 'running',
    code: null,
    message: `Syncing ${sourceId}…`,
  };
  job.steps.push(step);
  job.stage = `sync ${sourceId}`;
  ctx.enterFetching(job);
  // The selection before the sync: what «Take into preview» reports its changes against (null: none, or unreadable).
  const before = await readSelection(site, sourceId)
    .then((selection) => (selection ? readManifest(site, sourceId, selection.snapshot).then((m) => m.items) : null))
    .catch(() => null);
  const scope = scopeOf(before, pages);
  try {
    // A sync is safe to run again (a new attempt; the selection CAS decides);
    // the retry covers a state database still busy after its 5 s timeout.
    const result = await retryBusy(() =>
      syncSource(site, sourceId, {
        registry,
        env: ctx.options.env,
        timeoutMs: ctx.options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS,
        signal,
        currentConfigDigest: (id) => ctx.options.currentConfigDigest(site.id, id),
        ...liveSyncInputs(site as CredentialedSite),
        waitForRunning: true,
        ...(scope ? { scope } : {}),
        onProgress: ({ done, total }) => {
          step.progress = { done, total };
          step.message = `Syncing ${sourceId}: ${done} of ${total} files read…`;
        },
      }),
    );
    const ok = SYNC_OK.has(result.status);
    delete step.progress;
    step.state = ok ? 'succeeded' : result.status === 'cancelled' || signal.aborted ? 'cancelled' : 'failed';
    step.code = result.code;
    step.snapshot = result.selected?.snapshot ?? null;
    step.revision = result.revision;
    const kept = result.selected
      ? `snapshot ${result.selected.snapshot} (selected ${result.selected.selected_at}) stays selected`
      : 'nothing is selected yet';
    step.message = ok
      ? `${result.status === 'selected' ? `Selected snapshot ${result.snapshot}` : `Unchanged; snapshot ${result.snapshot} stays selected`}${result.revision ? ` (upstream revision ${result.revision})` : ''}: ${result.items.length} page(s). Preview and live are unchanged.`
      : `Not accepted (${result.code ?? result.status}): ${messageText(result.message, site)} ` +
        `The previous selection is kept: ${kept}. Preview and live are unchanged.`;
    if (ok) {
      step.message += deferredNote(result.diagnostics); // pages kept at their previous version
      step.changes = syncChanges(before, result.items, result.diagnostics, result.scope);
    }
    const problems = stepProblems(site, result);
    if (problems.length) step.problems = problems;
    return { ok, result, step };
  } catch (error) {
    const { code, message } = describeError(error, job, site);
    step.state = signal.aborted ? 'cancelled' : 'failed';
    step.code = code;
    step.message = `${code}: ${message} The previous selection is kept; preview and live are unchanged.`;
    return { ok: false, result: null, step };
  }
}
