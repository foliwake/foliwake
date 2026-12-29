// The words of the recovery controls. Pure (no React).
import type { EngineOperation } from '../api/recovery-types';
import { when } from '../lib/time';
import type { RecoveryTarget } from './target';

/** What the button does, before it is pressed. */
export const HINT: Record<RecoveryTarget['kind'], string> = {
  operation: 'Finishing finds out how far it got and closes it. It is not started again.',
  cache: 'Finishing sends the cache update again and waits for the cache. It publishes no pages again.',
  commit: 'Finishing finds out whether it arrived. If it did not, it may still be brought in.',
};

export const RUNNING: Record<RecoveryTarget['kind'], string> = {
  operation: 'Finding out how far it got. This can take a minute and goes on if you close this page.',
  cache:
    'Sending the cache update and waiting for the cache. This can take a minute or two and goes on if you close this page.',
  commit: 'Finding out whether it arrived. This can take a minute and goes on if you close this page.',
};

export const WHO_MAY = 'Your role may not finish it: an author, a developer or an admin of this site can.';

const pages = (count: number): string => `${count} page${count === 1 ? '' : 's'}`;

const KINDS: Readonly<Record<string, (count: number) => string>> = {
  content_publish: (count) => `Publication of ${pages(count)}`,
  unpublish: (count) => `Taking ${pages(count)} off live`,
  rollback_full: () => 'An earlier version made live again',
  rollback_code: () => 'Earlier site code made live again',
  code_release: () => 'Release of new site code',
  site_migration: () => 'Release of new site code',
  code_prepare: () => 'The first version of the site',
};

const NAMED = 5;

/** The page IDs of a commit, the first few of them. */
function namesOf(ids: string[]): string {
  if (ids.length === 0) return '';
  const more = ids.length > NAMED ? ` and ${ids.length - NAMED} more` : '';
  return `: ${ids.slice(0, NAMED).join(', ')}${more}`;
}

/** «Publication of 2 pages: help, about (started today 10:14)». */
export function goesLiveText(commit: EngineOperation): string {
  const what = KINDS[commit.kind]?.(commit.pages.length) ?? 'A change to live';
  return `${what}${namesOf(commit.pages)} (started ${when(commit.created_at)})`;
}
