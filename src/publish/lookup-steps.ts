// The lookups of a preview (docs/contracts/releases-delivery.md §3.10). A full preview derives every lookup of its code
// from the snapshots its pages were pinned with; an update of some pages keeps those of the preview it starts from, and
// renews the ones it names. A lookup that a full preview cannot build keeps the version live has, and the answer says
// why; one that was asked for by name, or that a migration needs, refuses the operation.
import type { PageEntities } from '../collections/page-entities.js';
import * as timings from '../observability/timings.js';
import { compiledBy } from './compilation-policy.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { CodeLookups, LookupChoice, lookupCode } from './lookup-code.js';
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

export const choiceOf = (entry: SiteReleaseLookup | undefined): LookupChoice | null =>
  entry?.source === undefined || entry.version === undefined ? null : { source: entry.source, version: entry.version };

/** Refuses names of collections without a lookup in this code. */
export function checkLookupNames(names: readonly string[], lookups: CodeLookups | null, code: CodeReleaseId): void {
  const unknown = names.find((name) => lookups?.outputs.has(name) !== true);
  if (unknown === undefined) return;
  const why = `the code release ${code} has no collection "${unknown}" with the output "lookup"`;
  throw new PublishError('PUBLISH_BAD_REQUEST', `${why}. Nothing was changed.`);
}

export function previewLookups({ readRecord }: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { lookupsOfCode, lookupNow, lookupOfSource } = steps;

  /** The preview this one replaces, when there is one, and live. */
  async function earlierReleases(intent: PublishIntent): Promise<SiteReleaseRecord[]> {
    const live = required(intent.live_base, 'live_base', intent).site_release;
    const base = required(intent.base, 'base', intent).site_release;
    const keys = [...(base === null ? [] : [siteReleaseKey(base, PREVIEW_PREFIX)]), siteReleaseKey(live)];
    return Promise.all(keys.map((key) => readRecord('site-release', key)));
  }

  /**
   * The version an untouched lookup keeps, as this code projects it; null: there is none. An update of some pages keeps
   * that of the preview it updates, else that of live; a full preview starts from live.
   */
  async function keptChoice(intent: PublishIntent, lookups: CodeLookups, name: string, code: CodeReleaseId) {
    const releases = await earlierReleases(intent);
    for (const release of intent.preview_mode === 'full' ? releases.slice(-1) : releases) {
      const choice = choiceOf(release.lookups?.[name]);
      if (choice === null) continue;
      if (compiledBy(release) === code) return choice;
      const outcome = await lookupOfSource(lookups, name, choice.source);
      if (outcome.kind === 'chosen') return outcome.choice;
    }
    return null;
  }

  async function storedChoices(intent: PublishIntent, name: string): Promise<LookupChoice[]> {
    const releases = await earlierReleases(intent);
    return releases.map((release) => choiceOf(release.lookups?.[name])).filter((choice) => choice !== null);
  }

  /** The lookups a preparation reads: the named ones; without names, every one of the code. */
  async function deriveLookups(intent: PublishIntent, code: CodeReleaseId, entities: PageEntities | null) {
    if (intent.channel !== 'preview') return;
    const lookups = await lookupsOfCode(code);
    checkLookupNames(intent.collections ?? [], lookups, code);
    const names = intent.collections ?? [...(lookups?.outputs.keys() ?? [])];
    if (lookups === null || names.length === 0) return;
    const mustBuild = intent.collections !== undefined || intent.preview_mode === 'migration';
    intent.lookups = {};
    intent.lookup_notes = [];
    for (const name of names) {
      const outcome = await timings.phase('lookups.build', async () =>
        lookupNow(lookups, name, entities, await storedChoices(intent, name)),
      );
      if (outcome.kind === 'chosen') intent.lookups[name] = outcome.choice;
      else if (mustBuild) throw refusedLookup(name, outcome);
      else intent.lookup_notes.push(keptNote(name, outcome));
    }
  }

  /** The field of a preview release. Without lookups in its code nothing is read. */
  async function lookupsOfPreview(intent: PublishIntent, code: CodeReleaseId): Promise<ReleaseLookups> {
    const lookups = await lookupsOfCode(code);
    const entries: Record<string, SiteReleaseLookup> = {};
    for (const [name, { target }] of lookups?.outputs ?? []) {
      const choice = intent.lookups?.[name] ?? (await keptChoice(intent, lookups!, name, code));
      entries[name] = { target, ...choice };
    }
    return lookupField(entries);
  }

  return { deriveLookups, lookupsOfPreview };
}

type Refusal = { code: string; message: string };

function refusedLookup(name: string, { code, message }: Refusal): PublishError {
  const what = `The lookup of collection "${name}" cannot be built`;
  return new PublishError('PUBLISH_LOOKUP_REFUSED', `${what} (${code}): ${message}. Nothing was changed.`);
}

function keptNote(name: string, { code, message }: Refusal): string {
  const what = `The lookup of collection "${name}" was not renewed (${code}): ${message}`;
  return `${what}. The preview keeps the version live has, if any.`;
}
