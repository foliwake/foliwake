// A `cli-push` source («Project pages» of a created site) gets its pages from `foliwake preview` run in the
// project folder. Until the first push there is nothing to fetch, so the dashboard says how pages arrive
// instead of offering an update that can only fail. Pure (no React): test/admin-ui/cli-push.test.js runs it.
import type { SourceView } from '../../api/types';

/** The command that sends a project's pages to its site (and builds the preview there). */
export const PUSH_COMMAND = 'foliwake preview';

/** Why an action waits for the first push. */
export const NOTHING_SENT_REASON = `Nothing sent yet: run ${PUSH_COMMAND} in the project folder.`;

type PushSource = Pick<SourceView, 'plugin' | 'pushed' | 'enabled'>;

/** A `cli-push` source nothing has been pushed to yet. */
export function awaitingPush(source: Pick<SourceView, 'plugin' | 'pushed'>): boolean {
  return source.plugin === 'cli-push' && source.pushed === false;
}

/** The enabled sources still waiting for their first push: a preview of the site cannot be built until they get one. */
export function waitingForPush<T extends PushSource>(sources: readonly T[]): T[] {
  return sources.filter((source) => source.enabled && awaitingPush(source));
}

/**
 * What the path strip says of a `cli-push` source it cannot check: how its pages arrive. Nothing before the first
 * push, when the strip's disabled preview action already gives that reason.
 */
export function cliPushLine(source: Pick<SourceView, 'plugin' | 'pushed'> | undefined): string | null {
  if (source && awaitingPush(source)) return null;
  return `Pages arrive when you run ${PUSH_COMMAND} in the project folder`;
}
