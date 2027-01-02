// What an operation on live makes current in each lookup (docs/contracts/releases-delivery.md §3.10): live's own
// versions, those of the reviewed preview that it names, the sources of live projected by new code, or those of the
// release that a rollback names.
import { ownValue } from '../shared/own-value.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LookupChoice, lookupCode } from './lookup-code.js';
import { choiceOf } from './lookup-moves.js';
import type { ReleaseLookups } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import { type CodeReleaseId, type CodeReleaseRecord, type SiteReleaseId, siteReleaseKey } from './records.js';

/** What an operation makes current: an address, and a version when there is one. */
export type Current = Record<string, { target: string; choice: LookupChoice | null }>;

export const STILL = 'Live is unchanged.';

const currentOf = (entries: NonNullable<ReleaseLookups['lookups']> = {}): Current =>
  Object.fromEntries(
    Object.entries(entries).map(([name, entry]) => [name, { target: entry.target, choice: choiceOf(entry) }]),
  );

/** The code of the release, with its record when the operation holds it. */
export interface CodeRecord {
  id: CodeReleaseId;
  record: CodeReleaseRecord | undefined;
}

/** Something to be known of the lookups, told with the result of the operation. */
export function noteLookup(intent: PublishIntent, text: string): void {
  intent.lookup_notes = [...(intent.lookup_notes ?? []), text];
}

/** What an earlier release had, for the two rollbacks. */
function earlierLookups({ readRecord }: PublisherCore) {
  async function ofEarlierRelease(intent: PublishIntent): Promise<Current> {
    const release = required(intent.rollback_to, 'rollback_to', intent) as SiteReleaseId;
    return currentOf((await readRecord('site-release', siteReleaseKey(release))).lookups);
  }

  /** What was live with the code that a rollback returns to. */
  async function ofEarlierCode(intent: PublishIntent, name: string): Promise<LookupChoice | null> {
    const release = intent.rollback_site_release;
    if (release === undefined) return null;
    const record = await readRecord('site-release', siteReleaseKey(release as SiteReleaseId));
    return choiceOf(ownValue(record.lookups, name));
  }

  return { ofEarlierRelease, ofEarlierCode };
}

export function currentLookups(core: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { ofEarlierRelease, ofEarlierCode } = earlierLookups(core);
  const { lookupsOfCode, lookupOfSource, choiceUnder } = steps;

  /** What the operation chose, as the code of the release makes it: never the work of other code. */
  async function chosenLookups(intent: PublishIntent, code: CodeRecord): Promise<Current> {
    const chosen = Object.entries(intent.lookups ?? {});
    if (chosen.length === 0) return {};
    const lookups = (await lookupsOfCode(code.id, code.record))!;
    const current: Current = {};
    for (const [name, state] of chosen) {
      const outcome = await choiceUnder(code.id, lookups, name, state);
      if (outcome.kind !== 'chosen' || outcome.choice.version !== state.version) {
        const why = `Live code changed, and it makes another lookup of "${name}" than was reviewed`;
        throw new PublishError('PUBLISH_PREVIEW_CHANGED', `${why}. Preview the collection again. ${STILL}`);
      }
      current[name] = { target: lookups.outputs.get(name)!.target, choice: outcome.choice };
    }
    return current;
  }

  /** A content operation: what live has, with the versions the operation publishes. */
  async function ofContent(intent: PublishIntent, live: ReleaseLookups, code: CodeRecord): Promise<Current> {
    return { ...currentOf(live.lookups), ...(await chosenLookups(intent, code)) };
  }

  /**
   * New code, also with a migration: each source of live, projected by it, and nothing that waits in a preview unless
   * the migration names it. A rollback is never stopped by a source the code cannot read.
   */
  async function ofCode(intent: PublishIntent, live: ReleaseLookups, code: CodeRecord): Promise<Current> {
    const lookups = await lookupsOfCode(code.id, code.record);
    const current = await chosenLookups(intent, code);
    for (const [name, { target }] of lookups?.outputs ?? []) {
      if (Object.hasOwn(current, name)) continue;
      const was = choiceOf(ownValue(live.lookups, name));
      const outcome = was === null ? null : await lookupOfSource(lookups!, name, was.source);
      if (outcome === null || outcome.kind === 'chosen') {
        current[name] = { target, choice: outcome?.choice ?? null };
        continue;
      }
      const what = `The lookup of collection "${name}" cannot be made from its live version by this code`;
      const why = `${what}: ${outcome.message}`;
      if (intent.kind !== 'rollback_code') {
        const way = 'Prepare a migration that names the collection, review its records, and name it in the commit too';
        throw new PublishError('PUBLISH_COLLECTION_RULES_CHANGED', `${why}. ${way}. ${STILL}`);
      }
      current[name] = { target, choice: await ofEarlierCode(intent, name) };
      noteLookup(intent, `${why}. The version that was live with that code is live again, if there was one.`);
    }
    return current;
  }

  function wantedLookups(intent: PublishIntent, live: ReleaseLookups, code: CodeRecord): Promise<Current> {
    switch (intent.kind) {
      case 'code_release':
      case 'rollback_code':
      case 'site_migration':
        return ofCode(intent, live, code);
      case 'rollback_full':
        return ofEarlierRelease(intent);
      default:
        return ofContent(intent, live, code);
    }
  }

  return { wantedLookups };
}
