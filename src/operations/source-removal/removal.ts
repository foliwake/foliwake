// Taking a source out of a site for good (`foliwake source remove`): what would happen, and the steps that do it.
//
//   mark      under the state lease, with every check made again there: from here on nobody reads the source
//   settings  its entry leaves the settings (the caller writes them)
//   preview   the caller makes an ordinary full preview; it is compared here (compare-preview.ts)
//   files     the ordinary cleanup removes them, a week after the mark (src/sources/retired-cleanup.ts)
//
// Every step can be made again: a stopped removal is started again and goes on from what it finds.
import { existsSync } from 'node:fs';
import path from 'node:path';

import { readPublishedPages, sourceDir, withStateLease } from '../../sources/snapshots.js';
import { readersGoneAt } from '../../sources/retired-cleanup.js';
import { lostRetirementText, notePreviewChecked, retireSource } from '../../sources/retirement.js';
import { collectSnapshots } from '../../sources/snapshot-gc.js';
import { entriesOf, folderBytes } from '../../sources/snapshot-sizes.js';
import { type ComparisonJob, type PreviewComparison, comparePreview } from './compare-preview.js';
import { type RemovalFacts, type RemovalJob, removalFacts } from './facts.js';
import { type RemovalRefusal, removalRefusals } from './refusals.js';

/** What the caller saw in the plan: the removal is refused when it changed. */
export interface RemovalExpect {
  revision: string;
  preview: string | null;
}

/** Nothing was changed: the reasons, or what the caller saw and is not there any more. */
export class RemovalRefused extends Error {
  constructor(readonly refusals: readonly RemovalRefusal[]) {
    super(refusals.map((refusal) => refusal.message).join(' '));
    this.name = 'RemovalRefused';
  }
}

/** The settings or the preview changed since the caller saw them; nothing was changed. */
export class RemovalOutdated extends Error {
  constructor(readonly what: 'settings' | 'preview') {
    super(`the ${what} changed since the plan was shown`);
    this.name = 'RemovalOutdated';
  }
}

/** What the caller has to do next. `wait`: nothing; the ordinary cleanup removes the files. */
export type RemovalNext = 'blocked' | 'remove' | 'preview' | 'wait' | 'done';

export interface RemovalWarning {
  code: string;
  message: string;
}

export interface RemovalPlan {
  facts: RemovalFacts;
  refusals: RemovalRefusal[];
  warnings: RemovalWarning[];
  /** The preview after the mark; null before it. */
  comparison: PreviewComparison | null;
  files: { snapshots: number; bytes: number; removableAfter: string | null };
  next: RemovalNext;
}

async function factsNow(job: RemovalJob, label: string): Promise<RemovalFacts> {
  const read = await readPublishedPages(job.site, job.publishedPages);
  return withStateLease(job.site, label, job.now, (db) => removalFacts(job, db, read));
}

async function filesOf({ site, source }: RemovalJob, { retired }: RemovalFacts): Promise<RemovalPlan['files']> {
  const folder = sourceDir(site, source);
  const snapshots = (await entriesOf(path.join(folder, 'snapshots'))).filter(({ name }) => name.startsWith('ss_'));
  const readersGone = retired ? readersGoneAt(retired) : Number.POSITIVE_INFINITY;
  const removableAfter = Number.isFinite(readersGone) ? new Date(readersGone).toISOString() : null;
  return { snapshots: snapshots.length, bytes: await folderBytes(folder), removableAfter };
}

const NO_UNDO =
  'A removal cannot be undone. The ids of its pages are never used again, and the source cannot be added again under ' +
  'its id. What it read stays with its provider; make a backup of this server first if anything exists only here.';

function warningsOf({ site }: RemovalJob, facts: RemovalFacts): RemovalWarning[] {
  const { retired, live, lost, plugin } = facts;
  const warnings: RemovalWarning[] = [];
  if (!retired) warnings.push({ code: 'SOURCE_REMOVE_FINAL', message: NO_UNDO });
  if (lost) warnings.push({ code: 'SOURCE_RETIREMENT_LOST', message: lostRetirementText(lost) });
  if (retired && live.length > 0) {
    const message =
      `${live.length} page(s) of the removed source are live, from a release before the removal. They can be read and ` +
      'taken off live, not edited.';
    warnings.push({ code: 'SOURCE_RETIRED_PAGES_LIVE', message });
  }
  if (!retired && existsSync(path.join(site.stateDir, 'integration.db'))) {
    const message =
      'This site has an editor integration. A connection that names this source stops the integration from starting: ' +
      'take it out of the connections file before the next start.';
    warnings.push({ code: 'SOURCE_REMOVE_INTEGRATION', message });
  }
  if (!retired && plugin === 'cli-push') {
    const message = 'The folder that `foliwake push` wrote the pages to is not deleted; delete it by hand.';
    warnings.push({ code: 'SOURCE_REMOVE_PUSHED_COPY', message });
  }
  return warnings;
}

function nextOf(
  { retired, entry }: RemovalFacts,
  refusals: readonly RemovalRefusal[],
  comparison: PreviewComparison | null,
  hasFiles: boolean,
): RemovalNext {
  if (refusals.length > 0) return 'blocked';
  if (!retired || entry) return 'remove';
  if (retired.checked_preview === null) return comparison?.problem ? 'preview' : 'remove';
  return hasFiles ? 'wait' : 'done';
}

/** What would happen now, or what is left to do. Changes neither the site nor its settings. */
export async function planRemoval(job: RemovalJob & ComparisonJob): Promise<RemovalPlan> {
  const facts = await factsNow(job, `plan the removal of ${job.source}`);
  const refusals = removalRefusals(facts);
  const isChecked = facts.retired?.checked_preview != null;
  const comparison = facts.retired && !isChecked ? await comparePreview(job) : null;
  const files = await filesOf(job, facts);
  const next = nextOf(facts, refusals, comparison, existsSync(sourceDir(job.site, job.source)));
  return { facts, refusals, warnings: warningsOf(job, facts), comparison, files, next };
}

function refuseOutdated(facts: RemovalFacts, expect: RemovalExpect): void {
  if (facts.settings.revision !== expect.revision) throw new RemovalOutdated('settings');
  if (facts.preview !== expect.preview) throw new RemovalOutdated('preview');
}

/**
 * The mark, when it is not there yet: everything is read and checked under the lease that also holds every
 * publication, so two removals at once see each other, and no page of the source goes live in between.
 */
export async function markRetired(job: RemovalJob, expect: RemovalExpect, by: string): Promise<RemovalFacts> {
  const read = await readPublishedPages(job.site, job.publishedPages);
  return withStateLease(job.site, `remove source ${job.source}`, job.now, async (db) => {
    const facts = await removalFacts(job, db, read);
    const refusals = removalRefusals(facts);
    if (refusals.length > 0) throw new RemovalRefused(refusals);
    refuseOutdated(facts, expect);
    const { source, plugin } = facts;
    if (!facts.retired) retireSource(db, job.site.id, { source, plugin, by }, job.now);
    return facts;
  });
}

/** The value noted for a site that has no preview: there is nothing to compare. */
const NO_PREVIEW = 'none';

/**
 * The last step: the preview is compared, and once it is as it should be, the cleanup may take the source's files. It
 * runs at once, and takes them when a week has passed. A preview that differs changes nothing; the plan tells it.
 */
export async function finishRemoval(
  job: ComparisonJob & Pick<RemovalJob, 'source' | 'now'>,
  { retired }: Pick<RemovalFacts, 'retired'>,
): Promise<void> {
  const { site, source, now } = job;
  const isChecked = retired?.checked_preview != null;
  const { release, problem } = isChecked
    ? { release: retired.checked_preview, problem: null }
    : await comparePreview(job);
  if (problem !== null) return;
  await withStateLease(site, `finish the removal of ${source}`, now, async (db) => {
    notePreviewChecked(db, site.id, source, release ?? NO_PREVIEW);
    await collectSnapshots(site, db, { dryRun: false, now: now().getTime(), only: source });
  });
}
