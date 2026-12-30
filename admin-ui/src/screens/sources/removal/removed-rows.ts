// The rows under the list of sources: those taken out of the site for good that something is left of. No list of the
// server tells which removals are not finished, so the plan of each candidate is asked for. No React here.
import type { RemovePlan, RetiredSource } from '../../../api/source-removal-types';
import type { Job, SiteView, SourceView } from '../../../api/types';
import { isRepair } from './removal-run';
import { STOPPED, filesGoText, quoted } from './removal-texts';

export interface Candidate {
  source: string;
  plugin: string;
  /** Asked only for removals that were lost: it is a source of the site like any other. */
  isProbe: boolean;
}

/**
 * `unfinished`: somebody has to go on; `stopped`: its preview stopped halfway and is finished first; `repair`: removals
 * were lost and are written back first; `waiting`: only its files are left, and the server removes them; `unread`: its
 * plan could not be read; `reading`: it is being read.
 */
export type RowState = 'unfinished' | 'stopped' | 'repair' | 'waiting' | 'unread' | 'reading';

export interface RemovedRow {
  source: string;
  plugin: string;
  state: RowState;
  title: string;
  note: string;
  /** The operation that stopped halfway. */
  stopped?: string;
}

/** Whether «Remove source…» is offered: a paused source with something upstream. The plan says whether it can be. */
export const isRemovalOffered = ({ enabled, mode, plugin }: Pick<SourceView, 'enabled' | 'mode' | 'plugin'>): boolean =>
  !enabled && mode !== 'working-folder' && plugin !== 'local-markdown';

/** A source without a name of its own is called as its plugin, and so are others: the id tells them apart. */
export const nameWithId = ({ id, displayName }: Pick<SourceView, 'id' | 'displayName'>): string =>
  displayName === id ? id : `${displayName} (${id})`;

/** The sources to list: without those that are out, while the settings that were read still name them. */
export function listedSources(site: Pick<SiteView, 'sources' | 'diagnostics'>, out: ReadonlySet<string>): SourceView[] {
  const retired = (site.diagnostics ?? []).filter((one) => one.code === 'SOURCE_RETIRED').map((one) => one.source);
  return site.sources.filter(({ id }) => !retired.includes(id) && !out.has(id));
}

/**
 * Any plan tells the removals that were lost. When both the settings and the state folder are older copies, nothing
 * else does: the source is listed as if it had never been removed, and even the ledger may be empty again. So one is
 * always asked about, a paused one first, as it was paused then. A site with one folder keeps no ledger, and its plan
 * could not tell: it is asked only when work was refused for a lost removal.
 */
function probeOf({ sources }: Pick<SiteView, 'sources'>, isRefusedForLost: boolean): Candidate[] {
  const isOneFolder = sources.length === 1 && sources[0]?.plugin === 'local-markdown';
  const asked = sources.find(isRemovalOffered) ?? sources[0];
  if (asked === undefined || (isOneFolder && !isRefusedForLost)) return [];
  return [{ source: asked.id, plugin: asked.plugin, isProbe: true }];
}

/** Whether an update or a preview of the dashboard was refused because a removal was lost. */
export const isRefusedForLost = (jobs: readonly Pick<Job, 'code'>[]): boolean =>
  jobs.some(({ code }) => code === 'SOURCE_RETIREMENT_LOST');

/**
 * Which sources to ask about: those taken out, and those with pages that the settings do not name (an entry deleted by
 * hand, or a state folder from before the removal); without any of them, one source of the site.
 */
export function candidatesOf(
  site: Pick<SiteView, 'sources' | 'identity'>,
  retired: readonly RetiredSource[],
  isRefused = false,
): Candidate[] {
  const named = new Set([...site.sources.map((one) => one.id), ...retired.map((one) => one.id)]);
  const missing = (site.identity?.boundSources ?? []).filter((one) => !named.has(one.source));
  const found = [
    ...retired.map(({ id, plugin }) => ({ source: id, plugin, isProbe: false })),
    ...missing.map(({ source, plugin }) => ({ source, plugin, isProbe: false })),
  ];
  return found.length > 0 ? found : probeOf(site, isRefused);
}

/** The plan of a source in use cannot tell what was lost while the published releases cannot be read. */
const isUnread = (plan: RemovePlan | null): boolean =>
  plan === null || plan.refusals.some(({ code }) => code === 'SOURCE_IDENTITY_UNVERIFIED');

/** Whether the question about lost removals got no answer; a plan that is not read is no «nothing was lost». */
export const isProbeUnread = ({ isProbe }: Candidate, plan: RemovePlan | null): boolean => isProbe && isUnread(plan);

/** About the first one that was lost, whichever source was asked: its removal is what goes on after the repair. */
function repairRow({ source, expect: { repair } }: RemovePlan): RemovedRow {
  const title = 'Removal was lost';
  const note = `the server’s record of removing ${quoted(repair)} is gone`;
  return { source: repair[0] ?? source, plugin: '', state: 'repair', title, note };
}

/** What is left of a source; `plan` null: it could not be read. Null: nothing to say. */
export function rowOf(candidate: Candidate, plan: RemovePlan | null, now: Date = new Date()): RemovedRow | null {
  const { source, plugin, isProbe } = candidate;
  const row = (state: RowState, title: string, note: string) => ({ source, plugin, state, title, note });
  if (plan !== null && isRepair(plan)) return repairRow(plan);
  if (isProbe) return null;
  if (plan === null) return row('unread', 'Not known', 'what is left could not be read');
  if (plan.next === 'done') return null;
  if (plan.next === 'wait') return row('waiting', 'Removed', `files go ${filesGoText(plan.files.removableAfter, now)}`);
  if (plan.retired === undefined) return row('unfinished', 'Not in the settings', 'the site still has its pages');
  return row('unfinished', 'Removal not finished', 'its files stay until it is');
}

/** The row of a removal that needs a preview while one stopped halfway (`stopped`: its operation). */
export function withStopped(row: RemovedRow | null, plan: RemovePlan | null, stopped: string | null) {
  if (row === null || stopped === null || plan?.next !== 'preview') return row;
  return { ...row, ...STOPPED, state: 'stopped' as const, stopped };
}

/** One that is over while what is left of it is read, or could not be read. */
export function settledRow(source: string, isFailed: boolean): RemovedRow {
  const row = { source, plugin: '' };
  if (isFailed) return { ...row, state: 'unread', title: 'Not known', note: 'what is left could not be read' };
  return { ...row, state: 'reading', title: 'Reading…', note: 'what is left of it' };
}

/** The rows to show. Every plan tells the same lost removals: they come first, and are said once. */
export function rowsOf(rows: readonly (RemovedRow | null)[]): RemovedRow[] {
  const shown = rows.filter((row) => row !== null);
  const repair = shown.find((row) => row.state === 'repair');
  return repair ? [repair] : shown;
}
