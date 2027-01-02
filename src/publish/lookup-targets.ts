// The addresses of lookups over time (docs/contracts/releases-delivery.md §3.10), one rule for live and for what a
// preview shows of it. A lookup keeps the address it was first live at, and that address stays its own after it left
// the code: its versions are still answered there, so nothing else may stand at it.
import { isLookupAddress } from '@foliwake/tabular-core';

import { readCodeCollections } from '../collections/code-configs.js';
import { PublishError } from './errors.js';
import type { indexBuilds } from './index-steps.js';
import type { ReleaseLookups } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, SiteReleaseLookup } from './records.js';

type Entries = Record<string, SiteReleaseLookup>;

const STAYS = 'Nothing was changed.';

/**
 * The address of a lookup that was ever live: its own for good, so that what caches and apps keep stays true.
 * `isOlderCode`: the code is that of a rollback, which may name another address, and goes on with live's.
 */
export function keptTarget(name: string, target: string, was: SiteReleaseLookup | undefined, isOlderCode: boolean) {
  if (was?.history === undefined || was.target === target) return target;
  if (isOlderCode) return was.target;
  const why = `The lookup of collection "${name}" was live at ${was.target}, and it keeps that address`;
  const way = `Give "target" that value again, or make another collection for ${target}`;
  throw new PublishError('LOOKUP_TARGET_CHANGED', `${why}. ${way}. ${STAYS}`);
}

/** Two lookups at one address, one of them perhaps only a past one: one would answer for the other. */
function refuseTakenTargets(entries: Entries): void {
  const all = Object.entries(entries);
  for (const [name, { target }] of all) {
    const taken = all.find(
      ([other, entry]) => other !== name && (entry.target === target || entry.target.startsWith(`${target}/`)),
    );
    if (taken === undefined) continue;
    const why = `the addresses below ${target} belong to the lookups of "${taken[0]}" and "${name}"`;
    throw new PublishError('LOOKUP_TARGET_TAKEN', `${why}, and the versions of both stay answered. ${STAYS}`);
  }
}

/** `addresses`: the JSON that the code serves beside lookups. It would be answered in place of the past versions. */
function refuseTakenAddresses(past: Entries, addresses: readonly string[]): void {
  for (const [name, { target }] of Object.entries(past)) {
    const taken = addresses.find((address) => isLookupAddress(target, address));
    if (taken === undefined) continue;
    const why = `${taken} is at the address of the past lookup of "${name}" (${target}), whose versions stay answered`;
    throw new PublishError('LOOKUP_TARGET_TAKEN', `${why}. Give it another address. ${STAYS}`);
  }
}

/** The lookups that live had once and that `entries` do not name: their address and their history. */
function pastOf({ lookups = {} }: ReleaseLookups, entries: Entries): Entries {
  const past: Entries = {};
  for (const [name, { target, history }] of Object.entries(lookups)) {
    if (!Object.hasOwn(entries, name) && history !== undefined) past[name] = { target, history };
  }
  return past;
}

/** The code of a release. */
export interface ServingCode {
  id: CodeReleaseId;
  /** Code that comes to live with this release. What live serves already stops no operation, a rollback neither. */
  isNew: boolean;
}

export type TargetSteps = Pick<ReturnType<typeof indexBuilds>, 'indexTargetsOf'>;

export function lookupTargets({ store, readStoredRecord }: PublisherCore, { indexTargetsOf }: TargetSteps) {
  /** The addresses of the indexes and of the JSON outputs of a code. */
  async function jsonAddresses(code: CodeReleaseId): Promise<string[]> {
    const site = await readCodeCollections(store, code, readStoredRecord);
    const outputs = [...(site?.collections.values() ?? [])].flatMap((collection) => collection.outputs);
    const ofOutputs = outputs.flatMap((output) => (output.format === 'json' ? [output.target] : []));
    return [...(await indexTargetsOf(code)), ...ofOutputs];
  }

  /** The past lookups of live beside `entries`. Refused: anything else that the release would answer at theirs. */
  async function pastLookups(live: ReleaseLookups, entries: Entries, code: ServingCode): Promise<Entries> {
    const past = pastOf(live, entries);
    refuseTakenTargets({ ...entries, ...past });
    if (code.isNew && Object.keys(past).length > 0) {
      refuseTakenAddresses(past, await jsonAddresses(code.id));
    }
    return past;
  }

  return { pastLookups };
}
