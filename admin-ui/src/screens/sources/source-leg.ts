// The first leg of the strip, drawn for each source on Sources: one register line from the source to the
// preview, inked by state (done green, held up amber dotted, failed crimson dashed, waiting and paused as
// rules), with one status word and a time. What needs the reader is said once, in the band under the row
// (`attention`): a rate limit is amber with «Add a token», a failure crimson with what and the fix.
// Pure (no React): test/admin-ui/source-leg.test.js runs it in node.
import type { Job, SourceView } from '../../api/types';
import { dayLabel, timeOf } from '../history/version-text';
import { PUSH_COMMAND, awaitingPush } from './cli-push';
import { failedSync } from './source-failure';
import { plainReason, type View } from './source-status';

export type LegState = 'done' | 'held' | 'failed' | 'running' | 'paused' | 'none';

export interface Leg {
  state: LegState;
  /** «Updated 09:45», «Held up», «Update failed». */
  title: string;
  /** «today», «since 09:45», «09:58». */
  note: string | null;
}

export interface Attention {
  tone: 'held' | 'failed';
  text: string;
  /** The one action of the band. */
  action: 'token' | 'file' | null;
  /** The file to open, for `file`. */
  url: string | null;
}

const RATE_LIMITED = 'SOURCE_RATE_LIMITED';

const when = (iso: string, now: Date) => {
  const day = dayLabel(iso, now);
  return day === 'today' ? timeOf(iso) : `${day} ${timeOf(iso)}`;
};

function pluginLeg(source: SourceView): Leg | null {
  if (source.states.plugin === 'disabled') return { state: 'paused', title: 'Turned off', note: 'on this server' };
  if (source.states.plugin !== 'installed') return { state: 'failed', title: 'Cannot update', note: 'plugin missing' };
  return null;
}

function folderLeg(view: View | null, now: Date): Leg {
  if (!view?.preview) return { state: 'none', title: 'Not read yet', note: 'read with the next preview' };
  return { state: 'done', title: `Read ${when(view.preview.at, now)}`, note: 'with the preview' };
}

function syncedLeg(source: SourceView, now: Date): Leg {
  const sync = source.states.sync;
  if (sync === 'never') return { state: 'none', title: 'Not updated yet', note: null };
  const failed = failedSync(source);
  if (failed?.code === RATE_LIMITED) return { state: 'held', title: 'Held up', note: `since ${when(failed.at, now)}` };
  if (failed) return { state: 'failed', title: 'Update failed', note: when(failed.at, now) };
  if ('failed' in sync) return { state: 'failed', title: 'Update failed', note: null };
  const verb = source.plugin === 'cli-push' ? 'Sent' : 'Updated';
  return { state: 'done', title: `${verb} ${timeOf(sync.at)}`, note: dayLabel(sync.at, now) };
}

/** The leg of one source: running first, then what stops it, then its last update. */
export function sourceLeg(source: SourceView, view: View | null, job: Job | null, now: Date = new Date()): Leg {
  if (job?.state === 'running') return { state: 'running', title: 'Updating…', note: job.stage };
  const plugin = pluginLeg(source);
  if (plugin) return plugin;
  if (!source.enabled) return { state: 'paused', title: 'Paused', note: 'not updated' };
  if (awaitingPush(source)) return { state: 'none', title: 'Nothing sent yet', note: `run ${PUSH_COMMAND}` };
  if (source.mode === 'working-folder') return folderLeg(view, now);
  return syncedLeg(source, now);
}

function failureText(reason: string, code: string | null | undefined): string {
  const what = plainReason(reason).replace(/\.?$/, '.');
  if (code === 'SOURCE_UNAUTHORIZED') return `${what} Check the source’s credentials in Edit settings.`;
  if (code === 'SOURCE_FORBIDDEN') return `${what} Give the source’s account read access, then update again.`;
  return `${what} Fix it in the source, then update again.`;
}

/** A failed update of this admin with a problem for authors: what, where and the fix, and its file. */
function jobAttention(job: Job | null): Attention | null {
  if (job?.state !== 'failed') return null;
  const problem = job.problems?.find((p) => p.severity === 'error') ?? null;
  if (!problem) return null;
  const text = problem.hint ? `${problem.message} ${problem.hint}` : problem.message;
  return { tone: 'failed', text, action: problem.url ? 'file' : null, url: problem.url };
}

/** What needs the reader on this source, said once; null when nothing does. */
export function sourceAttention(source: SourceView, job: Job | null = null, now: Date = new Date()): Attention | null {
  if (!source.enabled || awaitingPush(source)) return null;
  const fromJob = jobAttention(job);
  if (fromJob) return fromJob;
  if (source.states.plugin !== 'installed' && source.states.plugin !== 'disabled') {
    const text = 'The plugin for this source is not on this server, so it cannot be updated. Ask whoever runs it.';
    return { tone: 'failed', text, action: null, url: null };
  }
  const failed = failedSync(source);
  if (!failed) return null;
  if (failed.code === RATE_LIMITED) {
    const since = when(failed.at, now);
    const text =
      'The source’s host is limiting requests from this server, ' +
      `so this source was not updated after ${since}. A token lifts the limit.`;
    return { tone: 'held', text, action: 'token', url: null };
  }
  return { tone: 'failed', text: failureText(failed.reason, failed.code), action: null, url: null };
}
