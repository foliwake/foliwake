// The words of the changes to live started from the dashboard: making an earlier version live again
// (History, the Undo of a publication) and taking a page off live (Pages). "Version" is the one noun
// for a site release on every screen; release IDs appear only under Technical details.
// Pure (no React): test/admin-ui/live-change-texts.test.js runs it in node.
import type { RollbackChanges, SiteAccess } from '../../api/core';
import type { SiteView } from '../../api/types';

type PageChange = RollbackChanges['pages'][number];

/** The live host a change goes to: the one of the live address, else the site's first live host. */
export function liveHostOf(site: Pick<SiteView, 'addresses' | 'raw'>, liveBase: string | null = null): string {
  const base = liveBase ?? site.addresses?.liveUrl ?? null;
  if (base) {
    try {
      return new URL(base).host;
    } catch {
      // not a URL: fall back to the configured host
    }
  }
  return site.addresses?.liveHosts[0] ?? site.raw.liveHosts?.[0] ?? 'live';
}

/** "version 4", or "the earlier version" when its number is not known. */
export const versionName = (generation: number | null | undefined): string =>
  typeof generation === 'number' ? `version ${generation}` : 'the earlier version';

/** The Undo of a publication that made version `generation` live: back to the one before it. */
export function undoLabel(generation: number | null | undefined): string {
  const before = typeof generation === 'number' && generation > 1 ? generation - 1 : null;
  return before === null ? 'Undo (make the previous version live)' : `Undo (make version ${before} live)`;
}

const CHANGE_WORDS: Record<PageChange['change'], string> = {
  returns: 'comes back to live',
  removed: 'is taken off live',
  changed: 'goes back to its earlier text',
  moved: 'goes back to its earlier address',
};

/** One page of a rollback, in words: «/about goes back to its earlier address (now /team)». */
export function pageChangeText(page: PageChange): string {
  const moved = page.change === 'moved' && page.livePath ? ` (now ${page.livePath})` : '';
  return `${CHANGE_WORDS[page.change]}${moved}`;
}

/** The code line of a rollback. */
export function codeChangeText(code: RollbackChanges['code']): string {
  if (!code.changes) return 'The frontend code stays as it is.';
  return 'The frontend code goes back too: every page is shown with the code of that version.';
}

/** Whether live already is that version: nothing would change. */
export const changesNothing = (plan: RollbackChanges): boolean => plan.pages.length === 0 && !plan.code.changes;

/** The actions of the role table the dashboard gates (src/core/permissions.ts). */
export type GatedAction = 'release.rollback' | 'publish.live';

const ROLE_REASON: Record<GatedAction, string> = {
  'release.rollback':
    'Your role may not make an earlier version live: that needs an admin, or a developer allowed to change live.',
  'publish.live': 'Your role may not change live: that needs a role that may publish.',
};

/**
 * Why an action is not offered (null: it is). An unknown answer (an older server, a failed read)
 * offers it: the server checks the role of every call anyway.
 */
export function roleReason(access: SiteAccess | null, action: GatedAction): string | null {
  if (!access || access.actions[action] !== false) return null;
  return ROLE_REASON[action];
}

const REFUSALS: Record<string, string> = {
  PUBLISH_SUPERSEDED:
    'Live changed since you looked (another publication or rollback), so nothing was changed. Look at the current state and try again.',
  ROLE_FORBIDS: 'Your role does not allow this change; nothing was changed.',
  PUBLISH_NOT_LIVE: 'That page is not on live any more; nothing was changed.',
  PUBLISH_ROLLBACK_TARGET_UNKNOWN: 'That version is not in the history of live; nothing was changed.',
};

/** Why a change to live did not happen, in words; the server's own message when it is not a known refusal. */
export function refusalText(code: string | null | undefined, message: string | null | undefined): string {
  return (code && REFUSALS[code]) ?? message ?? 'The change did not complete; live is unchanged.';
}
