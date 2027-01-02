// The lookups that a publication names (docs/contracts/releases-delivery.md §3.10): exactly the versions of the
// reviewed preview go live. The content source is not asked again, so a later change of the collection is never
// published unseen.
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import { ownValue } from '../shared/own-value.js';
import { compiledBy } from './compilation-policy.js';
import type { lookupCode } from './lookup-code.js';
import { lookupMove, type LookupState, stateOf } from './lookup-moves.js';
import { checkLookupNames } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type CodeReleaseId,
  PREVIEW_PREFIX,
  type SiteReleaseId,
  type SiteReleaseRecord,
  siteReleaseKey,
} from './records.js';

/** The named lookups against live: one that another operation changed meanwhile, or whether live has all of them. */
export function classifyLookups({ lookups = {}, lookup_base: base }: PublishIntent, live: SiteReleaseRecord) {
  const moves = Object.entries(lookups).map(([name, choice]) => ({
    name,
    move: lookupMove(ownValue(base, name) ?? null, choice, stateOf(live, name)),
  }));
  const conflict = moves.find(({ move }) => move === 'conflict')?.name ?? null;
  return { conflict, allSatisfied: moves.every(({ move }) => move === 'satisfied') };
}

const AGAIN = 'Preview the collection again and review it. Nothing was published.';

export function lookupSelection({ readRecord }: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { lookupsOfCode, lookupOfSource } = steps;

  /**
   * The reviewed version, made again by the code it goes live with: that code may be another than the preview's, and a
   * value may have become a credential of the site since the review.
   */
  async function reviewedState(name: string, reviewed: SiteReleaseRecord, code: CodeReleaseId): Promise<LookupState> {
    const state = stateOf(reviewed, name);
    if (state === null) {
      throw new PublishError('PUBLISH_BAD_REQUEST', `The reviewed preview has no lookup of "${name}". ${AGAIN}`);
    }
    const lookups = (await lookupsOfCode(code))!;
    const outcome = await lookupOfSource(lookups, name, state.source);
    if (outcome.kind === 'chosen' && outcome.choice.version === state.version) {
      return { ...outcome.choice, target: lookups.outputs.get(name)!.target, code };
    }
    const why = outcome.kind === 'refused' ? `: ${outcome.message}` : '';
    const what = `This code makes another lookup of "${name}" than the reviewed preview shows${why}`;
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
    intent.compilation_code_release = live.sr.code_release;
    for (const name of names) {
      intent.lookups[name] = await reviewedState(name, reviewed, live.sr.code_release);
      intent.lookup_base[name] = stateOf(live.sr, name);
    }
  }

  /**
   * The collections that the commit of a migration names: new data, exactly as reviewed. One that was published since
   * the live release the preview was made over is refused.
   */
  async function selectMigrationLookups(
    intent: PublishIntent,
    names: string[],
    { reviewed, live }: { reviewed: SiteReleaseRecord; live: LiveState },
  ): Promise<void> {
    if (names.length === 0) return;
    intent.collections = names;
    const code = compiledBy(reviewed);
    checkLookupNames(names, await lookupsOfCode(code), code);
    const base = await readRecord('site-release', siteReleaseKey(reviewed.live_site_release!));
    intent.lookups = {};
    for (const name of names) {
      const state = await reviewedState(name, reviewed, code);
      intent.lookups[name] = state;
      if (lookupMove(stateOf(base, name), state, stateOf(live.sr, name)) !== 'conflict') continue;
      const why = `Collection "${name}" was published or withdrawn since this migration was prepared`;
      const way = 'Prepare it again and review it';
      throw new PublishError('PUBLISH_SUPERSEDED', `${why}. ${way}. Nothing was published.`);
    }
  }

  return { selectLookups, selectMigrationLookups };
}
