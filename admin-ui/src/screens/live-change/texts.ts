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

/** The question and the button of a change after which live has no page. */
export const TAKE_OFFLINE = 'Take the site offline';

/** Whether a rollback takes the last pages off live. */
export const takesOffline = ({ pages, pagesAfter }: Pick<RollbackChanges, 'pages' | 'pagesAfter'>): boolean =>
  pagesAfter === 0 && pages.some((page) => page.change === 'removed' && !page.shared);

/** Said in place of which pages change, when the version has none; null: it has some. */
export function noPagesText(plan: Pick<RollbackChanges, 'pages' | 'pagesAfter'>): string | null {
  if (plan.pagesAfter !== 0) return null;
  if (!takesOffline(plan)) return 'That version has no page either: the site stays offline.';
  return 'That version has no page: visitors find none until you publish again.';
}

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

/** The proof mark of one page of a rollback: Changed, Back (it returns), Off (it goes) or Moved. */
export const PAGE_MARK: Record<PageChange['change'], string> = {
  changed: 'Changed',
  returns: 'Back',
  removed: 'Off',
  moved: 'Moved',
};

/** A code release ID as people read it: its first 7 hex digits («a91f3c2»). */
export const shortCode = (id: string): string => id.replace(/^cd_/, '').slice(0, 7);

const SLOT_WORDS = { header: 'the header', footer: 'the footer' } as const;

/** What a rollback changes on every page: the shared parts that change, then the code. Empty: nothing. */
export function everyPageCauses(plan: Pick<RollbackChanges, 'pages' | 'code'>): string[] {
  const slots = new Set(plan.pages.flatMap((page) => (page.shared ? [page.shared] : [])));
  const causes = (['header', 'footer'] as const).filter((slot) => slots.has(slot)).map((slot) => SLOT_WORDS[slot]);
  return plan.code.changes ? [...causes, 'the code'] : causes;
}

const joinWords = (words: string[]): string =>
  words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/**
 * «Every page changes (8): the header and the code differ from live.» when the rollback changes a shared
 * part or the code; null when only the listed pages change.
 */
export function everyPageText(plan: Pick<RollbackChanges, 'pages' | 'code' | 'pagesAfter'>): string | null {
  const causes = everyPageCauses(plan);
  if (causes.length === 0) return null;
  const count = typeof plan.pagesAfter === 'number' ? ` (${plan.pagesAfter})` : '';
  const verb = causes.length === 1 ? 'differs' : 'differ';
  return `Every page changes${count}: ${joinWords(causes)} ${verb} from live.`;
}
