// Taking a source out of a site for good (core `sources.remove`): what would happen, and the steps that do it.
//
//   mark      under the state lease, with every check made again there: from here on nobody reads the source
//   settings  its entry leaves the settings (the caller writes them)
//   preview   the caller makes an ordinary full preview; it is compared here (compare-preview.ts)
//   files     the ordinary cleanup removes them, a week after the mark (src/sources/retired-cleanup.ts)
//
// Every step can be made again: a stopped removal is started again and goes on from what it finds.
import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { inTransaction } from '../../shared/sqlite-transaction.js';
import { readPublishedPages, sourceDir, withStateLease } from '../../sources/snapshots.js';
import { readersGoneAt } from '../../sources/retired-cleanup.js';
import { ensureIdentityTables, verifyIdentity } from '../../sources/identity.js';
import { readingState } from '../../sources/state-db.js';
import {
  type LostRetirements,
  lostRetirementText,
  notePreviewChecked,
  retireSource,
} from '../../sources/retirement.js';
import { entriesOf, folderBytes } from '../../sources/snapshot-sizes.js';
import { type ComparisonJob, type PreviewComparison, comparePreview } from './compare-preview.js';
import { type RemovalFacts, type RemovalJob, removalFacts } from './facts.js';
import { type RemovalRefusal, removalRefusals } from './refusals.js';

/** What the caller saw in the plan: the removal is refused when it changed. */
export interface RemovalExpect {
  revision: string;
  preview: string | null;
  /** The lost removals it was to write back; none: it was to take this source out, or to go on with that. */
  repair: readonly string[];
}

/** Nothing was changed: the reasons, or what the caller saw and is not there any more. */
export class RemovalRefused extends Error {
  constructor(readonly refusals: readonly RemovalRefusal[]) {
    super(refusals.map((refusal) => refusal.message).join(' '));
    this.name = 'RemovalRefused';
  }
}

/** The settings, the preview or what is to be done changed since the caller saw the plan; nothing was changed. */
export class RemovalOutdated extends Error {
  constructor(readonly what: 'settings' | 'preview' | 'repair') {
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

/** The facts as they are now. Neither the state database nor its lease is touched, and a missing one is not made. */
async function factsNow(job: RemovalJob): Promise<RemovalFacts> {
  const read = await readPublishedPages(job.site, job.publishedPages);
  return readingState(job.site.dbPath, (db) => removalFacts(job, db, read));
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

/** Of marks that are written back: before it, and after. */
export function repairText({ sources }: LostRetirements, isDone: boolean): string {
  const names = sources.map((source) => `"${source}"`).join(', ');
  const what = isDone ? 'These removals were written back' : 'The removal only writes back the removals that were lost';
  return `${what}: ${names}, whatever is live now. Then go on with the removal of each, for its preview and its files.`;
}

function warningsOf({ site }: RemovalJob, facts: RemovalFacts): RemovalWarning[] {
  const { retired, live, lost, plugin } = facts;
  const warnings: RemovalWarning[] = [];
  if (lost) {
    warnings.push({ code: 'SOURCE_RETIREMENT_LOST', message: lostRetirementText(lost) });
    warnings.push({ code: 'SOURCE_REMOVE_REPAIR', message: repairText(lost, false) });
    return warnings;
  }
  if (!retired) warnings.push({ code: 'SOURCE_REMOVE_FINAL', message: NO_UNDO });
  if (retired && live.length > 0) {
    const message =
      `${live.length} page(s) of the removed source are live, from a release before the removal. They can be read ` +
      'and taken off live, not edited.';
    warnings.push({ code: 'SOURCE_RETIRED_PAGES_LIVE', message });
  }
  if (!retired && existsSync(path.join(site.stateDir, 'integration.db'))) {
    const message =
      'This site has an editor integration. Stop it before the removal, take a connection that names this source ' +
      'out of its connections file, and start it again after: a running one keeps its old list of sources.';
    warnings.push({ code: 'SOURCE_REMOVE_INTEGRATION', message });
  }
  if (!retired && plugin === 'cli-push') {
    const message = 'The folder that `foliwake push` wrote the pages to is not deleted; delete it by hand.';
    warnings.push({ code: 'SOURCE_REMOVE_PUSHED_COPY', message });
  }
  return warnings;
}

function nextOf(
  { retired, entry, lost }: RemovalFacts,
  refusals: readonly RemovalRefusal[],
  comparison: PreviewComparison | null,
  hasFiles: boolean,
): RemovalNext {
  if (refusals.length > 0) return 'blocked';
  if (lost || !retired || entry) return 'remove';
  if (retired.checked_preview === null) return comparison?.problem ? 'preview' : 'remove';
  return hasFiles ? 'wait' : 'done';
}

/** What would happen now, or what is left to do. Writes nothing. */
export async function planRemoval(job: RemovalJob & ComparisonJob): Promise<RemovalPlan> {
  const facts = await factsNow(job);
  const refusals = removalRefusals(facts);
  const isChecked = facts.retired?.checked_preview != null;
  const comparison = facts.retired && !isChecked ? await comparePreview(job) : null;
  const files = await filesOf(job, facts);
  const next = nextOf(facts, refusals, comparison, existsSync(sourceDir(job.site, job.source)));
  return { facts, refusals, warnings: warningsOf(job, facts), comparison, files, next };
}

const isSame = (a: readonly string[], b: readonly string[]): boolean =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

function refuseMark(facts: RemovalFacts, expect: RemovalExpect): void {
  // First of all: a repair that was made meanwhile, perhaps by this very request, never becomes a removal.
  if (!isSame(facts.lost?.sources ?? [], expect.repair)) throw new RemovalOutdated('repair');
  const refusals = removalRefusals(facts);
  if (refusals.length > 0) throw new RemovalRefused(refusals);
  if (facts.settings.revision !== expect.revision) throw new RemovalOutdated('settings');
  if (facts.preview !== expect.preview) throw new RemovalOutdated('preview');
}

/** All of them or none: a part of them would let the next verification pass the releases that name the rest. */
function writeBack(db: DatabaseSync, { site, plugins }: RemovalFacts, by: string, now: () => Date): void {
  ensureIdentityTables(db, site); // the copy that was restored may be from before there were retirements
  inTransaction(db, () => {
    for (const [source, plugin] of Object.entries(plugins)) retireSource(db, site, { source, plugin, by }, now);
  });
}

/**
 * The mark, when it is not there yet, or every mark that was lost. What refuses it is asked first without the lease, so
 * a refusal writes nothing, and again under the lease that also holds every publication: two removals at once see each
 * other, and no page of the source goes live in between.
 */
export async function markRetired(job: RemovalJob, expect: RemovalExpect, by: string): Promise<RemovalFacts> {
  const { site, source, now } = job;
  refuseMark(await factsNow(job), expect);
  const read = await readPublishedPages(site, job.publishedPages);
  return withStateLease(site, `remove source ${source}`, now, async (db) => {
    const facts = await removalFacts(job, db, read);
    refuseMark(facts, expect);
    if (facts.lost) writeBack(db, facts, by, now);
    else if (!facts.retired) {
      verifyIdentity(db, site.id, read, now, []);
      retireSource(db, site.id, { source, plugin: facts.plugin, by }, now);
    }
    return facts;
  });
}

/**
 * The last step: the preview is compared, and once it is as it should be, the ordinary cleanup may take the source's
 * files when their time has come. All of it is under the lease: no preview, sync or rollback comes between the
 * comparison and its record. A preview that differs changes nothing; the plan tells it.
 */
export async function finishRemoval(
  job: ComparisonJob & Pick<RemovalJob, 'now'>,
  { retired }: Pick<RemovalFacts, 'retired'>,
): Promise<void> {
  if (retired?.checked_preview != null) return;
  const { site, source, now } = job;
  await withStateLease(site, `finish the removal of ${source}`, now, async (db) => {
    const { release, problem } = await comparePreview(job);
    if (problem === null && release !== null) notePreviewChecked(db, site.id, source, release);
  });
}
