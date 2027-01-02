// What an operation on live makes current in each lookup (docs/contracts/releases-delivery.md §3.10): live's own
// versions, those of the reviewed preview, the sources of live projected by new code, or those of the release that a
// rollback names.
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LookupChoice, lookupCode } from './lookup-code.js';
import { choiceOf, type ReleaseLookups } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type CodeReleaseId,
  type CodeReleaseRecord,
  PREVIEW_PREFIX,
  type SiteReleaseId,
  siteReleaseKey,
} from './records.js';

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

/** What a release that exists already had: the reviewed migration preview, or the one a rollback returns to. */
function releasedLookups({ readRecord }: Pick<PublisherCore, 'readRecord'>) {
  /** A migration takes the versions that were reviewed; data published meanwhile must be the same. */
  async function ofMigration(intent: PublishIntent, live: ReleaseLookups): Promise<Current> {
    const { preview } = required(intent.migration, 'migration', intent);
    const reviewed = await readRecord('site-release', siteReleaseKey(preview, PREVIEW_PREFIX));
    if (!reviewed.lookups && !live.lookups) return {};
    const base = await readRecord('site-release', siteReleaseKey(reviewed.live_site_release!));
    for (const [name, { source }] of Object.entries(live.lookups ?? {})) {
      const next = reviewed.lookups?.[name];
      const isKnown = source === base.lookups?.[name]?.source || source === next?.source || next === undefined;
      if (isKnown) continue;
      const why = `Collection "${name}" was published or withdrawn since this migration was prepared`;
      throw new PublishError(
        'PUBLISH_SUPERSEDED',
        `${why}, and the preview does not hold it. Prepare it again and review it. ${STILL}`,
      );
    }
    return currentOf(reviewed.lookups);
  }

  async function ofEarlierRelease(intent: PublishIntent): Promise<Current> {
    const release = required(intent.rollback_to, 'rollback_to', intent) as SiteReleaseId;
    return currentOf((await readRecord('site-release', siteReleaseKey(release))).lookups);
  }

  return { ofMigration, ofEarlierRelease };
}

export function currentLookups(core: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { readRecord } = core;
  const { ofMigration, ofEarlierRelease } = releasedLookups(core);
  const { lookupsOfCode, lookupOfSource } = steps;

  /** A content operation: what live has, with the versions the operation publishes. */
  async function ofContent(intent: PublishIntent, live: ReleaseLookups, code: CodeReleaseId): Promise<Current> {
    const current = currentOf(live.lookups);
    const chosen = Object.entries(intent.lookups ?? {});
    if (chosen.length === 0) return current;
    const lookups = await lookupsOfCode(code);
    for (const [name, choice] of chosen) current[name] = { target: lookups!.outputs.get(name)!.target, choice };
    return current;
  }

  /** What was live with the code that a rollback returns to. */
  async function ofEarlierCode(intent: PublishIntent, name: string): Promise<LookupChoice | null> {
    const release = intent.rollback_site_release;
    if (release === undefined) return null;
    const record = await readRecord('site-release', siteReleaseKey(release as SiteReleaseId));
    return choiceOf(record.lookups?.[name]);
  }

  /** New code: each source of live, projected by it. A rollback is never stopped by a source the code cannot read. */
  async function ofCode(intent: PublishIntent, live: ReleaseLookups, code: CodeRecord): Promise<Current> {
    const lookups = await lookupsOfCode(code.id, code.record);
    const current: Current = {};
    for (const [name, { target }] of lookups?.outputs ?? []) {
      const was = choiceOf(live.lookups?.[name]);
      const outcome = was === null ? null : await lookupOfSource(lookups!, name, was.source);
      if (outcome === null || outcome.kind === 'chosen') {
        current[name] = { target, choice: outcome?.choice ?? null };
        continue;
      }
      const what = `The lookup of collection "${name}" cannot be made from its live version by this code`;
      const why = `${what}: ${outcome.message}`;
      if (intent.kind !== 'rollback_code') {
        const way = 'Prepare a migration, which reads the collection again';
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
        return ofCode(intent, live, code);
      case 'site_migration':
        return ofMigration(intent, live);
      case 'rollback_full':
        return ofEarlierRelease(intent);
      default:
        return ofContent(intent, live, code.id);
    }
  }

  return { wantedLookups };
}
