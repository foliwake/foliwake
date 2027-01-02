// The lookups of a code release, and a stored version of a collection projected by it. One rule holds for every
// operation: the version a site release names is the projection of its `source` by the code of that release. A source
// that other code projected is projected again here, from the store, without asking the content source.
import { LOOKUP_TYPE, lookupFileKey, type LookupVersionId, lookupVersionKey } from '@foliwake/release-formats/lookups';
import type { LookupOutput } from '@foliwake/tabular-core';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import { readCodeCollections } from '../collections/code-configs.js';
import { lookupsOf } from '../collections/lookup-addresses.js';
import { type LookupProjection, projectLookup, type RefusedLookup } from '../collections/lookup-projection.js';
import type { PageEntities } from '../collections/page-entities.js';
import type { CollectionReading } from '../collections/reading.js';
import { codeCollection, versionFit } from '../collections/rules-fit.js';
import type { CodeCollections } from '../collections/site-code.js';
import { pinnedEntities } from '../collections/stored-versions.js';
import { writeVersion } from '../collections/version-store.js';
import * as timings from '../observability/timings.js';
import type { LookupState } from './lookup-moves.js';
import type { lookupPictures } from './lookup-pictures.js';
import type { PublisherCore } from './publisher-core.js';
import { type CodeReleaseId, type CodeReleaseRecord, codeReleaseKey, optionalPropertyOf } from './records.js';
import type { boundedUploads } from './receipts.js';

/** A version of a collection, and the version of the lookup made from it. */
export interface LookupChoice {
  source: string;
  version: LookupVersionId;
}

export type LookupOutcome = { kind: 'chosen'; choice: LookupChoice } | RefusedLookup;

/** The collections of a code and, by name, their lookups. */
export interface CodeLookups {
  site: CodeCollections;
  outputs: ReadonlyMap<string, LookupOutput>;
}

/** Codes whose lookups are kept: live's, the preview's and those of a few branches and rollbacks. */
const KNOWN_CODES = 8;

const NOT_READ = 'the site does not have the setting `collections`';
const nothingElse: PageEntities = { collections: new Map(), defaultLanguage: 'en' };

/** The collections and lookups of codes, read once for each. */
function codeLookups({ store, readStoredRecord }: PublisherCore) {
  const known = new Map<CodeReleaseId, CodeLookups>();

  /**
   * Null: the code has none, as its record says, so nothing more is read. `knownRecord`: that record, when it is at
   * hand.
   */
  async function lookupsOfCode(code: CodeReleaseId, knownRecord?: CodeReleaseRecord): Promise<CodeLookups | null> {
    const record = knownRecord ?? (await readStoredRecord(codeReleaseKey(code)));
    if (optionalPropertyOf(record, 'lookups') !== true) return null;
    const found = known.get(code);
    if (found !== undefined) return found;
    const site = (await readCodeCollections(store, code, readStoredRecord))!;
    const lookups = { site, outputs: new Map(lookupsOf(site).map(({ name, output }) => [name, output])) };
    if (known.size >= KNOWN_CODES) known.delete(known.keys().next().value!);
    known.set(code, lookups);
    return lookups;
  }

  return lookupsOfCode;
}

export function lookupCode(
  core: PublisherCore,
  reading: Pick<CollectionReading, 'secrets'> | null,
  steps: ReturnType<typeof boundedUploads> & ReturnType<typeof lookupPictures>,
) {
  const { store } = core;
  const { forEachBounded, picturesNow, picturesOfVersion } = steps;
  const lookupsOfCode = codeLookups(core);

  /** The files first, then the version that names them. Objects that are there already are compared, not replaced. */
  async function writeLookup({ bound, built }: Extract<LookupProjection, { kind: 'built' }>): Promise<LookupChoice> {
    if (bound.derived !== null) await writeVersion(store, bound.derived);
    await forEachBounded(built.files, async ({ digest, bytes }) => {
      await putEntryObject(store, lookupFileKey(digest), bytes, LOOKUP_TYPE);
    });
    await putEntryObject(store, lookupVersionKey(built.id), built.versionBytes, LOOKUP_TYPE);
    return { source: bound.version.id, version: built.id };
  }

  /** The lookup of a collection as it is now. `stored`: what the store is known to hold, which is not written again. */
  async function lookupNow(
    { outputs }: CodeLookups,
    name: string,
    entities: PageEntities | null,
    stored: readonly LookupChoice[],
  ): Promise<LookupOutcome> {
    if (reading === null || entities === null) return { kind: 'refused', code: 'COLLECTIONS_OFF', message: NOT_READ };
    const pictures = picturesNow(stored.map((item) => item.version));
    const projection = await projectLookup(entities.collections.get(name), outputs.get(name)!, pictures);
    if (projection.kind === 'refused') return projection;
    const { bound, built } = projection;
    const same = stored.find((item) => item.source === bound.version.id && item.version === built.id);
    const choice = same ?? (await timings.phase('lookups.upload', () => writeLookup(projection)));
    return { kind: 'chosen', choice };
  }

  /**
   * The lookup of a stored version under this code, with the pictures that `version` shows. Refused when the code's rules
   * cannot read that version.
   */
  async function lookupOfSource(
    code: CodeLookups,
    name: string,
    { source, version }: LookupChoice,
  ): Promise<LookupOutcome> {
    if (reading === null) return { kind: 'refused', code: 'COLLECTIONS_OFF', message: NOT_READ };
    const rules = codeCollection(code.site, name);
    const fit = await versionFit(store, name, source, rules);
    if (!fit.fits) return { kind: 'refused', code: 'COLLECTION_RULES_CHANGED', message: fit.why };
    const at = pinnedEntities(store, code.site, nothingElse, await reading.secrets());
    const entities = await at({ [name]: { version: source, mapping: rules!.mapping } });
    const pictures = picturesOfVersion(version);
    const projection = await projectLookup(entities.collections.get(name), code.outputs.get(name)!, pictures);
    return projection.kind === 'refused' ? projection : { kind: 'chosen', choice: await writeLookup(projection) };
  }

  /** A choice as `code` makes it: what that code made already, else its source projected again. */
  async function choiceUnder(code: CodeReleaseId, lookups: CodeLookups, name: string, state: LookupState) {
    const made: LookupOutcome = { kind: 'chosen', choice: { source: state.source, version: state.version } };
    return state.code === code ? made : lookupOfSource(lookups, name, state);
  }

  /**
   * Why `code` does not make this version of its source now; null: it does. The code may be another than the one that
   * made it, and a value may have become a credential of the site since.
   */
  async function whyNotMade(code: CodeReleaseId, name: string, choice: LookupChoice) {
    const lookups = await lookupsOfCode(code);
    if (lookups?.outputs.has(name) !== true) return 'this code has no such lookup';
    const outcome = await lookupOfSource(lookups, name, choice);
    if (outcome.kind === 'refused') return outcome.message;
    return outcome.choice.version === choice.version ? null : 'its records or its fields are others';
  }

  return { lookupsOfCode, lookupNow, lookupOfSource, choiceUnder, whyNotMade };
}
