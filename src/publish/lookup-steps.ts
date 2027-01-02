// The lookups of a preview (docs/contracts/releases-delivery.md §3.10). A full preview derives every lookup of its code
// from the snapshots its pages were pinned with; an update of some pages keeps those of the preview it starts from, and
// renews the ones it names. A lookup that a full preview cannot build keeps the version live has, and the answer says
// why; one that was asked for by name refuses the operation. Preparing a migration reads only the collections it names:
// the others are live's data under the new code.
import type { PageEntities } from '../collections/page-entities.js';
import * as timings from '../observability/timings.js';
import { ownValue } from '../shared/own-value.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { CodeLookups, LookupChoice, lookupCode } from './lookup-code.js';
import { previewMove, stateOf } from './lookup-moves.js';
import { keptTarget, lookupTargets, type TargetSteps } from './lookup-targets.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type CodeReleaseId,
  PREVIEW_PREFIX,
  type SiteReleaseLookup,
  type SiteReleaseRecord,
  siteReleaseKey,
} from './records.js';

export type ReleaseLookups = Pick<SiteReleaseRecord, 'lookups'>;

/** The field of a release record: absent when it names no lookup, so the record of other sites keeps its bytes. */
export function lookupField(entries: Record<string, SiteReleaseLookup>): ReleaseLookups {
  return Object.keys(entries).length === 0 ? {} : { lookups: entries };
}

/** Refuses names of collections without a lookup in this code. */
export function checkLookupNames(names: readonly string[], lookups: CodeLookups | null, code: CodeReleaseId): void {
  const unknown = names.find((name) => lookups?.outputs.has(name) !== true);
  if (unknown === undefined) return;
  const why = `the code release ${code} has no collection "${unknown}" with the output "lookup"`;
  throw new PublishError('PUBLISH_BAD_REQUEST', `${why}. Nothing was changed.`);
}

/** What a preview starts from: the preview it replaces or updates, and live. */
function previewStart({ readRecord }: PublisherCore) {
  const liveRelease = (intent: PublishIntent): Promise<SiteReleaseRecord> =>
    readRecord('site-release', siteReleaseKey(required(intent.live_base, 'live_base', intent).site_release));

  /** The preview this one replaces, when there is one, and live. */
  async function earlierReleases(intent: PublishIntent): Promise<SiteReleaseRecord[]> {
    const base = required(intent.base, 'base', intent).site_release;
    const replaced = base === null ? [] : [readRecord('site-release', siteReleaseKey(base, PREVIEW_PREFIX))];
    return Promise.all([...replaced, liveRelease(intent)]);
  }

  async function storedChoices(intent: PublishIntent, name: string): Promise<LookupChoice[]> {
    const releases = await earlierReleases(intent);
    return releases.map((release) => stateOf(release, name)).filter((state) => state !== null);
  }

  /** What the updated preview has of each named lookup now, or live without one: what this choice is made over. */
  async function startOf(intent: PublishIntent, names: readonly string[]) {
    const [start] = await earlierReleases(intent);
    return Object.fromEntries(names.map((name) => [name, stateOf(start, name)]));
  }

  /** Before a selected update is composed over another preview: what that one has of the named lookups. */
  async function recheckLookups(intent: PublishIntent): Promise<void> {
    const names = intent.collections ?? [];
    if (names.length === 0) return;
    const now = await startOf(intent, names);
    for (const name of names) {
      const choice = ownValue(intent.lookups, name)!;
      if (previewMove(ownValue(intent.lookup_base, name) ?? null, choice, now[name]!) !== 'conflict') continue;
      const what = `Collection "${name}" changed in the preview while this update was prepared`;
      const why = `${what}; this update was not applied, so that change is kept. Update the preview again.`;
      throw new PublishError('PUBLISH_CONFLICT', why);
    }
  }

  return { liveRelease, earlierReleases, storedChoices, startOf, recheckLookups };
}

export function previewLookups(core: PublisherCore, steps: ReturnType<typeof lookupCode> & TargetSteps) {
  const { lookupsOfCode, lookupNow, choiceUnder } = steps;
  const { liveRelease, earlierReleases, storedChoices, startOf, recheckLookups } = previewStart(core);
  const { pastLookups } = lookupTargets(core, steps);

  /**
   * The version an untouched lookup keeps, as this code projects it; null: there is none. An update of some pages keeps
   * that of the preview it updates, else that of live; a full preview starts from live.
   */
  async function keptChoice(intent: PublishIntent, lookups: CodeLookups, name: string, code: CodeReleaseId) {
    const releases = await earlierReleases(intent);
    const isOfLive = intent.preview_mode === 'full' || intent.keeps_live_lookups === true;
    for (const release of isOfLive ? releases.slice(-1) : releases) {
      const state = stateOf(release, name);
      if (state === null) continue;
      const outcome = await choiceUnder(code, lookups, name, state);
      if (outcome.kind === 'chosen') return outcome.choice;
      if (intent.keeps_live_lookups) throw refusedByRules(name, outcome);
    }
    return null;
  }

  /** The lookups a preparation reads: the named ones; without names, every one of the code. */
  async function deriveLookups(intent: PublishIntent, code: CodeReleaseId, entities: PageEntities | null) {
    if (intent.channel !== 'preview') return;
    const lookups = await lookupsOfCode(code);
    checkLookupNames(intent.collections ?? [], lookups, code);
    const names = intent.collections ?? [...(lookups?.outputs.keys() ?? [])];
    if (lookups === null || names.length === 0) return;
    const isNamed = intent.collections !== undefined;
    intent.lookups = {};
    intent.lookup_notes = [];
    if (isNamed) intent.lookup_base = await startOf(intent, names);
    for (const name of names) {
      const outcome = await timings.phase('lookups.build', async () =>
        lookupNow(lookups, name, entities, await storedChoices(intent, name)),
      );
      const { target } = lookups.outputs.get(name)!;
      if (outcome.kind === 'chosen') intent.lookups[name] = { ...outcome.choice, target, code };
      else if (isNamed || intent.preview_mode === 'migration') throw refusedLookup(name, outcome);
      else intent.lookup_notes.push(keptNote(name, outcome));
    }
  }

  /** The renewed version, as the code of this preview makes it: live code may have changed since it was derived. */
  async function renewedChoice(intent: PublishIntent, lookups: CodeLookups, name: string, code: CodeReleaseId) {
    const state = ownValue(intent.lookups, name);
    if (state === undefined) return null;
    const outcome = await choiceUnder(code, lookups, name, state);
    if (outcome.kind === 'refused') throw refusedLookup(name, outcome);
    return outcome.choice;
  }

  /**
   * The field of a preview release, over the record of live alone when its code has no lookup. What live would refuse of
   * this code is refused here: a name without a lookup, another address, and an address that a past lookup has. Past
   * ones are named by their address, so that the preview host answers their versions by the history of live.
   */
  async function lookupsOfPreview(intent: PublishIntent, code: CodeReleaseId): Promise<ReleaseLookups> {
    const lookups = await lookupsOfCode(code);
    const named = intent.collections ?? [];
    checkLookupNames(named, lookups, code);
    const live = await liveRelease(intent);
    const isNew = intent.preview_mode === 'migration' || code !== live.code_release;
    const entries: Record<string, SiteReleaseLookup> = {};
    for (const [name, output] of lookups?.outputs ?? []) {
      const isOlderCode = !isNew && !named.includes(name);
      const target = keptTarget(name, output.target, ownValue(live.lookups, name), isOlderCode);
      const renewed = await renewedChoice(intent, lookups!, name, code);
      entries[name] = { target, ...(renewed ?? (await keptChoice(intent, lookups!, name, code))) };
    }
    for (const [name, { target }] of Object.entries(await pastLookups(live, entries, { id: code, isNew }))) {
      entries[name] = { target };
    }
    return lookupField(entries);
  }

  return { deriveLookups, lookupsOfPreview, recheckLookups };
}

type Refusal = { code: string; message: string };

function refusedLookup(name: string, { code, message }: Refusal): PublishError {
  const what = `The lookup of collection "${name}" cannot be built`;
  return new PublishError('PUBLISH_LOOKUP_REFUSED', `${what} (${code}): ${message}. Nothing was changed.`);
}

/** The data of live under rules that cannot read it. New data is never taken in its place without being named. */
function refusedByRules(name: string, { message }: Refusal): PublishError {
  const what = `The lookup of collection "${name}" cannot be made from its live version by this code: ${message}`;
  const way = `Name the collection ("${name}") to read it again, and review its records`;
  return new PublishError('PUBLISH_COLLECTION_RULES_CHANGED', `${what}. ${way}. Nothing was changed.`);
}

function keptNote(name: string, { code, message }: Refusal): string {
  const what = `The lookup of collection "${name}" was not renewed (${code}): ${message}`;
  return `${what}. The preview keeps the version live has, if any.`;
}
