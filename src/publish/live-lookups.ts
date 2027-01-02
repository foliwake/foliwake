// The lookups of a live release (docs/contracts/releases-delivery.md §3.10), made in one place for every operation that
// writes one. What is current comes from the operation: live's own, the reviewed preview's, the source of live
// projected by new code, or the release a rollback names. The history always comes from the live being replaced, and a
// lookup with a history is never dropped, so whatever was answered stays answered until it is withdrawn.
import { isWithdrawn, type LookupHistory, withVersion } from '@foliwake/release-formats/lookup-history';
import { LookupRefused, type LookupVersionId } from '@foliwake/release-formats/lookups';

import { type Current, currentLookups, noteLookup, STILL } from './current-lookups.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LookupChoice, lookupCode } from './lookup-code.js';
import { newObjects, readHistory, storeHistory } from './lookup-objects.js';
import { lookupField, type ReleaseLookups } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseRecord, SiteReleaseLookup, SiteReleaseRecord } from './records.js';
import { withdrawnEntry } from './withdraw-op.js';

const answersOf = ({ lookups = {} }: ReleaseLookups) =>
  new Map(Object.values(lookups).map((entry) => [entry.target, entry.version ?? null]));

/** Whether two releases have the same current versions at the same addresses. */
export function sameCurrentLookups(a: ReleaseLookups, b: ReleaseLookups): boolean {
  const [one, other] = [answersOf(a), answersOf(b)];
  const targets = [...one.keys(), ...other.keys()];
  return targets.every((target) => (one.get(target) ?? null) === (other.get(target) ?? null));
}

/** The addresses whose answer changes: `<target>.json` of each lookup that has another version there. */
export function lookupScope(before: ReleaseLookups, after: ReleaseLookups): string[] {
  const [old, next] = [answersOf(before), answersOf(after)];
  const targets = [...new Set([...old.keys(), ...next.keys()])];
  return targets
    .filter((target) => old.get(target) !== next.get(target))
    .map((target) => `${target}.json`)
    .sort();
}

/** Two lookups at one address, one of them perhaps only a past one: the past versions would be lost. */
function refuseTakenTargets(entries: Record<string, SiteReleaseLookup>): void {
  const all = Object.entries(entries);
  for (const [name, { target }] of all) {
    const taken = all.find(
      ([other, entry]) => other !== name && (entry.target === target || entry.target.startsWith(`${target}/`)),
    );
    if (taken === undefined) continue;
    const why = `the addresses below ${target} belong to the lookups of "${taken[0]}" and "${name}"`;
    throw new PublishError('LOOKUP_TARGET_TAKEN', `${why}, and the versions of both stay answered. ${STILL}`);
  }
}

export function liveLookupSteps(core: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { store, ts } = core;
  const { wantedLookups } = currentLookups(core, steps);

  const isRollback = ({ kind }: PublishIntent) => kind === 'rollback_full' || kind === 'rollback_code';

  /** The choice, unless its version was withdrawn: a rollback goes on without it, anything else is refused. */
  function allowedChoice(intent: PublishIntent, name: string, choice: LookupChoice, history: LookupHistory) {
    if (!isWithdrawn(history, choice.version)) return choice;
    const why = `The version ${choice.version} of the lookup "${name}" was withdrawn`;
    if (!isRollback(intent)) throw new PublishError('LOOKUP_VERSION_WITHDRAWN', `${why}. ${STILL}`);
    noteLookup(
      intent,
      `${why}, so it is not live again: the lookup has no current version until the next publication.`,
    );
    return null;
  }

  function extended(history: LookupHistory, name: string, version: LookupVersionId): LookupHistory {
    try {
      return withVersion(history, version, ts());
    } catch (error) {
      if (!(error instanceof LookupRefused)) throw error;
      throw new PublishError(
        'PUBLISH_LOOKUP_REFUSED',
        `The lookup "${name}" cannot be published: ${error.message}. ${STILL}`,
      );
    }
  }

  /** An entry of the new release. Live's own version is in live's history already, which then is not even read. */
  async function entryOf(intent: PublishIntent, name: string, next: Current[string], was?: SiteReleaseLookup) {
    const { target, choice } = next;
    if (was && intent.withdrawal?.collection === name) return withdrawnEntry(core, intent, name, was);
    const kept = was?.history === undefined ? {} : { history: was.history };
    if (choice === null) return { target, ...kept };
    if (choice.version === was?.version) return { target, ...choice, ...kept };
    const before = await readHistory(store, name, was);
    const allowed = allowedChoice(intent, name, choice, before);
    if (allowed === null) return { target, ...kept };
    const after = extended(before, name, allowed.version);
    if (after === before) return { target, ...allowed, ...kept };
    return { target, ...allowed, history: await storeHistory(store, after) };
  }

  /** Sets the lookups of a live release record and what its publication has to purge; nothing where there are none. */
  async function liveLookups(
    intent: PublishIntent,
    record: SiteReleaseRecord,
    live: ReleaseLookups,
    code: CodeReleaseRecord | undefined = undefined,
  ): Promise<void> {
    delete intent.lookup_notes;
    const current = await wantedLookups(intent, live, { id: record.code_release, record: code });
    const entries: Record<string, SiteReleaseLookup> = {};
    for (const [name, next] of Object.entries(current)) {
      entries[name] = await entryOf(intent, name, next, live.lookups?.[name]);
    }
    for (const [name, { target, history }] of Object.entries(live.lookups ?? {})) {
      if (entries[name] === undefined && history !== undefined) entries[name] = { target, history };
    }
    refuseTakenTargets(entries);
    Object.assign(record, lookupField(entries));
    intent.lookup_objects = newObjects(live, entries);
    const invalidation = required(intent.invalidation, 'invalidation', intent);
    // Lists are kept by caches under addresses that nobody can name. A 410 is never kept, so an undoing clears nothing.
    if (intent.withdrawal?.undo === false) invalidation.all_mutable = true;
    const changed = lookupScope(live, record);
    if (changed.length === 0) return;
    invalidation.urls = [...new Set([...invalidation.urls, ...changed])].sort();
  }

  return { liveLookups };
}
