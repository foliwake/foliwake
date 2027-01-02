// The lookups of a live release (docs/contracts/releases-delivery.md §3.10), made in one place for every operation that
// writes one. What is current comes from the operation: live's own, the reviewed preview's, the source of live
// projected by new code, or the release a rollback names. The history always comes from the live being replaced, and a
// lookup with a history is never dropped, so whatever was answered stays answered until it is withdrawn.
import { isWithdrawn, type LookupHistory, withVersion } from '@foliwake/release-formats/lookup-history';
import { LOOKUP_LIMITS, LookupRefused, type LookupVersionId } from '@foliwake/release-formats/lookups';

import { ownValue } from '../shared/own-value.js';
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

/** Whether two releases have the same lookups: another source alone is a difference, for code that comes later. */
export function sameCurrentLookups({ lookups: a = {} }: ReleaseLookups, { lookups: b = {} }: ReleaseLookups): boolean {
  const isSame = (name: string) => {
    const [one, other] = [ownValue(a, name), ownValue(b, name)];
    if (one?.version === undefined && other?.version === undefined) return true;
    return one?.target === other?.target && one?.source === other?.source && one?.version === other?.version;
  };
  return [...Object.keys(a), ...Object.keys(b)].every(isSame);
}

const answersOf = ({ lookups = {} }: ReleaseLookups) =>
  new Map(Object.values(lookups).map((entry) => [entry.target, entry.version ?? null]));

/** The addresses whose answer changes: `<target>.json` of each lookup that has another version there. */
export function lookupScope(before: ReleaseLookups, after: ReleaseLookups): string[] {
  const [old, next] = [answersOf(before), answersOf(after)];
  const targets = [...new Set([...old.keys(), ...next.keys()])];
  return targets
    .filter((target) => old.get(target) !== next.get(target))
    .map((target) => `${target}.json`)
    .sort();
}

/** Two lookups at one address, one of them perhaps only a past one: one would answer for the other. */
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

/** From this many versions on, a publication says that the limit comes near. */
const NEARLY_FULL = `has ${LOOKUP_LIMITS.versionsWarning} of at most ${LOOKUP_LIMITS.versions} versions or more`;

const isRollback = ({ kind }: PublishIntent) => kind === 'rollback_full' || kind === 'rollback_code';

/**
 * The address of a lookup that was ever live: its own for good, so that what caches and apps keep stays true. A
 * rollback returns to older code, which may name another, and goes on with live's.
 */
function keptTarget(intent: PublishIntent, name: string, target: string, was?: SiteReleaseLookup): string {
  if (was?.history === undefined || was.target === target) return target;
  if (isRollback(intent)) return was.target;
  const why = `The lookup of collection "${name}" was live at ${was.target}, and it keeps that address`;
  const way = `Give "target" that value again, or make another collection for ${target}`;
  throw new PublishError('LOOKUP_TARGET_CHANGED', `${why}. ${way}. ${STILL}`);
}

export function liveLookupSteps(core: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { store, ts } = core;
  const { wantedLookups } = currentLookups(core, steps);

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
    if (was && intent.withdrawal?.collection === name) return withdrawnEntry(core, intent, name, was);
    const { choice } = next;
    const target = keptTarget(intent, name, next.target, was);
    const kept = was?.history === undefined ? {} : { history: was.history };
    if (choice === null) return { target, ...kept };
    if (choice.version === was?.version) return { target, ...choice, ...kept };
    const before = await readHistory(store, name, was);
    const allowed = allowedChoice(intent, name, choice, before);
    if (allowed === null) return { target, ...kept };
    const after = extended(before, name, allowed.version);
    if (after.versions.length >= LOOKUP_LIMITS.versionsWarning)
      noteLookup(intent, `The lookup "${name}" ${NEARLY_FULL}.`);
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
      entries[name] = await entryOf(intent, name, next, ownValue(live.lookups, name));
    }
    for (const [name, { target, history }] of Object.entries(live.lookups ?? {})) {
      if (!Object.hasOwn(entries, name) && history !== undefined) entries[name] = { target, history };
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
