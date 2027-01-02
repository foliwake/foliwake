// The lookups that a publication names (docs/contracts/releases-delivery.md §3.10): exactly the versions of the
// reviewed preview go live. The content source is not asked again, so a later change of the collection is never
// published unseen.
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import { compiledBy } from './compilation-policy.js';
import type { LookupChoice, lookupCode } from './lookup-code.js';
import { checkLookupNames, choiceOf, type ReleaseLookups } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import { PREVIEW_PREFIX, type SiteReleaseId, type SiteReleaseRecord, siteReleaseKey } from './records.js';

/** The named lookups against live: one that another operation changed meanwhile, or whether live has all of them. */
export function classifyLookups({ lookups = {}, lookup_base: base = {} }: PublishIntent, live: ReleaseLookups) {
  let allSatisfied = true;
  for (const [name, choice] of Object.entries(lookups)) {
    const entry = live.lookups?.[name];
    if (entry?.source === choice.source && entry.version === choice.version) continue;
    if ((entry?.source ?? null) !== (base[name] ?? null)) return { conflict: name, allSatisfied: false };
    allSatisfied = false;
  }
  return { conflict: null, allSatisfied };
}

const AGAIN = 'Preview the collection again and review it. Nothing was published.';

export function lookupSelection({ readRecord }: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { lookupsOfCode, lookupOfSource } = steps;

  /** The reviewed version, when live code makes the same one of its source: other code may wait in that preview. */
  async function reviewedChoice(name: string, reviewed: SiteReleaseRecord, live: LiveState): Promise<LookupChoice> {
    const choice = choiceOf(reviewed.lookups?.[name]);
    if (choice === null) {
      throw new PublishError('PUBLISH_BAD_REQUEST', `The reviewed preview has no lookup of "${name}". ${AGAIN}`);
    }
    const code = live.sr.code_release;
    if (compiledBy(reviewed) === code) return choice;
    const outcome = await lookupOfSource((await lookupsOfCode(code))!, name, choice.source);
    if (outcome.kind === 'chosen' && outcome.choice.version === choice.version) return choice;
    const why = outcome.kind === 'refused' ? `: ${outcome.message}` : '';
    const what = `Live code makes another lookup of "${name}" than the reviewed preview shows${why}`;
    throw new PublishError('PUBLISH_PREVIEW_CHANGED', `${what}. ${AGAIN}`);
  }

  /** Puts the reviewed versions of the named collections, and what live has now, on the intent. */
  async function selectLookups(intent: PublishIntent, live: LiveState): Promise<void> {
    const names = intent.collections ?? [];
    if (!intent.expect) {
      const why = 'Name the reviewed preview to publish a collection';
      throw new PublishError('PUBLISH_BAD_REQUEST', `${why}. Nothing was published.`);
    }
    checkLookupNames(names, await lookupsOfCode(live.sr.code_release), live.sr.code_release);
    const preview = intent.expect.preview as SiteReleaseId;
    const reviewed = await readRecord('site-release', siteReleaseKey(preview, PREVIEW_PREFIX));
    intent.lookups = {};
    intent.lookup_base = {};
    for (const name of names) {
      intent.lookups[name] = await reviewedChoice(name, reviewed, live);
      intent.lookup_base[name] = live.sr.lookups?.[name]?.source ?? null;
    }
  }

  return { selectLookups };
}
