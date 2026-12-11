// One item of a source read for an author's view (`authors.view`), and one of its deferred images: the
// optional plugin methods readItem and openMedia (foliwake/plugin-api) in a check job (./check-job.ts), with
// the credentials, limits, deadline and redaction of a sync. Nothing is stored: no attempt, no lease, no
// snapshot, no binding. A plugin without the method answers `unsupported`, never a scan. Never throws for a
// source problem: `ok: false` with its code (a plugin exception is SOURCE_SYNC_FAILED, as in a sync).
import { mkdir } from 'node:fs/promises';

import { type CheckJob, type CheckOptions, withCheckJob } from './check-job.js';
import { JobFailure } from './job-errors.js';
import type { MediaResult } from './plugin-api.js';
import type { ItemResult, ItemStat, ReadItemRequest } from './plugin-api.js';
import type { SourceSite } from './snapshots.js';
import { redactDiagnostic } from './secrets.js';
import { validateItemResult, validateItemStat, validateOpenedMedia } from './validate-item.js';

export type ViewFailure = { ok: false; code: string; message: string; retryAfterMs: number | null };

/** What a view read answers: the plugin's result (redacted), `unsupported`, or why there is none. */
export type ViewedItem = { ok: true; result: ItemResult } | { ok: 'unsupported' } | ViewFailure;

export type OpenedMedia = { ok: true; result: MediaResult } | { ok: 'unsupported' } | ViewFailure;

export type StattedItem = { ok: true; result: ItemStat } | { ok: 'unsupported' } | ViewFailure;

/** Shorter than a sync's: a person waits for the page. */
const VIEW_TIMEOUT_MS = 15_000;

type ViewOptions = Omit<CheckOptions, 'scope'>;

type ViewMethod = 'readItem' | 'openMedia' | 'statItem';

/** Runs `work` with the source's open session, when it has `method`. */
async function withViewSession<T>(site: Pick<SourceSite, 'id' | 'sources' | 'stateDir'>, sourceId: string, options: ViewOptions, method: ViewMethod, work: (check: CheckJob, call: (args: unknown[]) => Promise<unknown>) => Promise<T | ViewFailure>): Promise<T | ViewFailure | { ok: 'unsupported' }> {
  const failed = (code: string, message: string, retryAfterMs: number | null = null): ViewFailure => ({ ok: false, code, message, retryAfterMs });
  await mkdir(options.scratchDir, { recursive: true, mode: 0o700 });
  const setup = { stateDir: null, defaultTimeoutMs: VIEW_TIMEOUT_MS };
  return withCheckJob<T | ViewFailure | { ok: 'unsupported' }>(site, sourceId, options, setup, failed, async (check) => {
    try {
      const active = await check.open(null);
      if (!active.has(method)) return { ok: 'unsupported' };
      return await work(check, (args) => active.call(method, args));
    } catch (error) {
      const failure = check.failure(error);
      return failed(failure.code, check.redact(failure.message), failure.retryAfterMs ?? check.retryAfterMs());
    }
  });
}

/** readItem of one item; its diagnostics redacted and named by the source. */
export function viewSourceItem(site: Pick<SourceSite, 'id' | 'sources' | 'stateDir'>, sourceId: string, request: ReadItemRequest, options: ViewOptions): Promise<ViewedItem> {
  return withViewSession(site, sourceId, options, 'readItem', async (check, call) => {
    const expected = { nativeId: request.nativeId, pageId: request.pageId };
    const result = await check.call('readPage', (op) => call([request, op]), (value) => validateItemResult(value, expected));
    if (result.kind === 'unchanged') return { ok: true, result };
    if (result.kind !== 'ready') return { ok: true, result: { ...result, diagnostic: { ...redactDiagnostic(result.diagnostic, check.redact), source: sourceId } } };
    if (check.leaks(new TextDecoder().decode(result.markdown))) throw new JobFailure('SOURCE_INVALID_OUTPUT', 'the page contains a credential value');
    const diagnostics = result.diagnostics.map((d) => ({ ...redactDiagnostic(d, check.redact), source: sourceId }));
    return { ok: true, result: { ...result, diagnostics } };
  });
}

/** openMedia of a handle a recent readItem of the item gave. */
export function openSourceMedia(site: Pick<SourceSite, 'id' | 'sources' | 'stateDir'>, sourceId: string, request: { nativeId: string; handle: string }, options: ViewOptions): Promise<OpenedMedia> {
  return withViewSession(site, sourceId, options, 'openMedia', async (check, call) => {
    const result = await check.call('readMedia', (op) => call([request, op]), validateOpenedMedia);
    return { ok: true, result: result.kind === 'error' ? { ...result, diagnostic: redactDiagnostic(result.diagnostic, check.redact) } : result };
  });
}

/** statItem of one item: its current revision and whether it is viewable (a missing or error result as is). */
export function statSourceItem(
  site: Pick<SourceSite, 'id' | 'sources' | 'stateDir'>,
  sourceId: string,
  request: { nativeId: string },
  options: ViewOptions,
): Promise<StattedItem> {
  return withViewSession(site, sourceId, options, 'statItem', async (check, call) => {
    const validate = (value: unknown) => validateItemStat(value, request);
    const result = await check.call('readPage', (op) => call([request, op]), validate);
    return { ok: true, result };
  });
}
