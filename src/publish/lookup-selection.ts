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

/** A lookup that changed on live after the release that a migration was prepared over. `choice` null: it ends. */
function refuseSuperseded(
  name: string,
  { base, choice, live }: { base: SiteReleaseRecord; choice: LookupState | null; live: SiteReleaseRecord },
): void {
  if (lookupMove(stateOf(base, name), choice, stateOf(live, name)) !== 'conflict') return;
  const why = `Collection "${name}" was published or withdrawn since this migration was prepared`;
  throw new PublishError('PUBLISH_SUPERSEDED', `${why}. Prepare it again and review it. Nothing was published.`);
}

const AGAIN = 'Preview the collection again and review it. Nothing was published.';

export function lookupSelection({ readRecord }: PublisherCore, steps: ReturnType<typeof lookupCode>) {
  const { lookupsOfCode, whyNotMade } = steps;

  /** The reviewed version, which the code it goes live with must make again. */
  async function reviewedState(name: string, reviewed: SiteReleaseRecord, code: CodeReleaseId): Promise<LookupState> {
    const state = stateOf(reviewed, name);
    if (state === null) {
      throw new PublishError('PUBLISH_BAD_REQUEST', `The reviewed preview has no lookup of "${name}". ${AGAIN}`);
    }
    const why = await whyNotMade(code, name, state);
    if (why === null) {
      const { target } = (await lookupsOfCode(code))!.outputs.get(name)!;
      return { ...state, target, code };
    }
    const what = `This code makes another lookup of "${name}" than the reviewed preview shows: ${why}`;
    throw new PublishError('PUBLISH_PREVIEW_CHANGED', `${what}. ${AGAIN}`);
  }

  /**
   * Before a live write is sent again by a recovery, or made anew over another live release: each version that it makes
   * current, as the operation checked it. A full rollback checks none, because its versions were live already.
   */
  async function recheckLookupValues({ kind, target, lookup_objects: objects = [] }: PublishIntent): Promise<void> {
    if (kind === 'rollback_full' || !target) return;
    for (const { name, current } of objects) {
      const why = current === undefined ? null : await whyNotMade(target.code_release as CodeReleaseId, name, current);
      if (why === null) continue;
      const what = `The lookup of collection "${name}" cannot go live as it was prepared: ${why}`;
      throw new PublishError('PUBLISH_LOOKUP_REFUSED', `${what}. Live is unchanged.`);
    }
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
   * The collections that the commit of a migration names: new data, exactly as reviewed. One of them that was published
   * or withdrawn since the live release the preview was made over is refused, and so is one that the new code ends.
   */
  async function selectMigrationLookups(
    intent: PublishIntent,
    names: string[],
    { reviewed, live }: { reviewed: SiteReleaseRecord; live: LiveState },
  ): Promise<void> {
    const onLive = Object.keys(live.sr.lookups ?? {});
    if (names.length + onLive.length === 0) return;
    const code = compiledBy(reviewed);
    const lookups = await lookupsOfCode(code);
    checkLookupNames(names, lookups, code);
    const ended = onLive.filter((name) => lookups?.outputs.has(name) !== true);
    const base = await readRecord('site-release', siteReleaseKey(reviewed.live_site_release!));
    for (const name of ended) refuseSuperseded(name, { base, choice: null, live: live.sr });
    if (names.length === 0) return;
    intent.collections = names;
    intent.lookups = {};
    for (const name of names) {
      const state = await reviewedState(name, reviewed, code);
      intent.lookups[name] = state;
      refuseSuperseded(name, { base, choice: state, live: live.sr });
    }
  }

  return { selectLookups, selectMigrationLookups, recheckLookupValues };
}
