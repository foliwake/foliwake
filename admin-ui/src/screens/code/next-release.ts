// The words and rules of the next release: why an automatic release was held, what the release changes,
// and whether it can be released now.
import type { CodeRolloutReady } from '../../api/types';

type Ready = CodeRolloutReady;
type Deploy = NonNullable<Ready['lastDeploy']>;
type PageSummary = NonNullable<Ready['pages']>;

// Why an automatic release was held, in one sentence: the failed checks, or the refusal of the release.
const HELD: Record<string, string> = {
  PUBLISH_SUPERSEDED: 'this push is older than the code live runs.',
  PUBLISH_LIVE_CHANGED: 'live changed while it was being prepared.',
  PUBLISH_PREVIEW_CHANGED: 'the preview changed while the pages were rebuilt.',
  ROLE_FORBIDS: 'the deploy may not release code.',
};

const KEPT_LINE = /\s*The new code waits in preview; live is unchanged\.?$/;

export function heldWhy(deploy: Deploy): string {
  const failed = deploy.gates.filter((g) => !g.ok).map((g) => g.detail);
  if (failed.length > 0) return failed.join(' ');
  const known = deploy.code ? HELD[deploy.code] : undefined;
  if (known) return known;
  return (deploy.reason ?? 'a check did not pass.').replace(KEPT_LINE, '');
}

/** The automatic deploy that prepared the waiting code without releasing it (null otherwise). */
export function heldDeploy(ready: Ready): Deploy | null {
  const pending = ready.pending;
  const deploy = ready.lastDeploy ?? null;
  if (!pending || !deploy) return null;
  const prepared = deploy.mode === 'auto' && deploy.result === 'prepared';
  return prepared && deploy.codeRelease === pending.codeRelease ? deploy : null;
}

const pagesWord = (n: number) => (n === 1 ? 'The 1 page' : `All ${n} pages`);

/** "All 9 pages built without problems." and what changes in the page text besides the code. */
export function pageScope(pages: PageSummary): string {
  const built = pages.withProblems.length
    ? `${pagesWord(pages.total)} built; ${pages.withProblems.length} with problems.`
    : `${pagesWord(pages.total)} built without problems.`;
  const parts = [built];
  if (pages.changedSinceLive.length) parts.push(`Page content changed since live: ${pages.changedSinceLive.length}.`);
  if (pages.newOnSite.length) parts.push(`New on the site: ${pages.newOnSite.join(', ')}.`);
  if (pages.leaving.length) parts.push(`Leaving: ${pages.leaving.join(', ')}.`);
  return parts.join(' ');
}

/** The release was read against exactly the current preview and live (otherwise Release waits for a reload). */
export function reviewed(ready: Ready): boolean {
  const { pending, live, pages } = ready;
  if (!pending || !live || !pages) return false;
  return pages.previewRelease === pending.previewRelease && pages.liveRelease === live.siteRelease;
}

/** Why Release cannot be pressed now, or null when it can. */
export function releaseBlocked(ready: Ready, running: boolean): string | null {
  if (running) return 'A release or rollback is running.';
  if (!reviewed(ready)) return 'Reload the page to release.';
  if (ready.pages?.withProblems.length) return 'Fix the pages with problems first.';
  return null;
}
