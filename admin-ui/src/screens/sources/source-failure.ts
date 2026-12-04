// A source's failed update in plain words: what happened and what to do, by the engine's code. The engine's
// own text (with its code) stays in the details. Pure (no React): test/admin-ui/source-failure.test.js runs
// it in node.
import type { Job, SourceView } from '../../api/types';
import { whenPrepared } from '../when';

type FailedSync = Extract<SourceView['states']['sync'], { failed: true }>;

const WHAT_HAPPENED: Readonly<Record<string, string>> = {
  SOURCE_RATE_LIMITED:
    'The source’s host is limiting requests from this server. Try again later; if the source has no access token, adding one usually raises the limit.',
  SOURCE_UNAUTHORIZED: 'The source refused this site’s credentials. Check its credential references.',
  SOURCE_FORBIDDEN: 'The source’s account has no access to this content. Give it read access.',
  SOURCE_UNAVAILABLE: 'The source could not be reached. Try again later.',
};

/** The latest update of the source failed (null: it did not, or there was none). */
export function failedSync(source: Pick<SourceView, 'states'>): FailedSync | null {
  const sync = source.states.sync;
  return sync !== 'never' && 'failed' in sync ? sync : null;
}

/** An enabled source that was never fetched successfully: every preview of its site is refused until it is. */
export function blocksPreviews(source: Pick<SourceView, 'enabled' | 'mode' | 'states'>): boolean {
  const failed = failedSync(source);
  return source.enabled && source.mode !== 'working-folder' && failed !== null && failed.selected === null;
}

/** The failed update as one plain line: what happened, then what the preview uses meanwhile. */
export function syncFailureText(failed: FailedSync): string {
  const what =
    (failed.code ? WHAT_HAPPENED[failed.code] : undefined) ??
    'The latest update was not accepted; its details are under “Connection and troubleshooting”.';
  const kept = failed.selected
    ? `The preview keeps the copy fetched ${whenPrepared(failed.selected.at)}.`
    : 'Nothing from this source has been fetched yet.';
  return `${what} ${kept}`;
}

/**
 * The job a source's card shows: its latest one, while it runs, or once finished until the source is paused
 * (a paused source's old failure is not news) or updated again elsewhere (the CLI). Null: none to show.
 */
export function cardJob(
  ops: { jobs: readonly Job[] },
  source: Pick<SourceView, 'id' | 'enabled' | 'states'>,
): Job | null {
  const job = ops.jobs.find((j) => j.sources.includes(source.id)) ?? null;
  if (!job || job.state === 'running') return job;
  return source.enabled && !updatedSince(source, job.finishedAt) ? job : null;
}

// The source's state records an update that ended after `finishedAt`.
function updatedSince(source: Pick<SourceView, 'states'>, finishedAt: string | null): boolean {
  const sync = source.states.sync;
  if (sync === 'never' || finishedAt === null) return false;
  return Date.parse(sync.at) > Date.parse(finishedAt);
}
