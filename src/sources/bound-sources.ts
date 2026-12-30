// Whether the configured sources still fit the identity state of the site: no bound source is missing or names
// another plugin, no source taken out for good is back, and the ledger is not left behind.
import type { SourceConfig, SourceProblem } from './config.js';
import { SourceError } from './source-error.js';
import type { IdentityState, RetiredSource } from './identity-schema.js';
import { LOCAL_MARKDOWN_ID } from './local-markdown/index.js';

/** How a source is taken out for good, as a message names it. */
export const REMOVAL = 'on the Sources screen of the dashboard, or with foliwake source remove';

type ListedSource = Pick<SourceConfig, 'id' | 'plugin'>;

/**
 * True when page identity needs the ledger: every layout except a single local
 * working folder (it publishes front-matter IDs as they are and writes nothing).
 */
export function needsLedger(sources: readonly Pick<SourceConfig, 'plugin'>[]): boolean {
  return !(sources.length === 1 && sources[0].plugin === LOCAL_MARKDOWN_ID);
}

const dayOf = (time: string): string => time.slice(0, 10);

function retiredProblem({ source, retired_at }: RetiredSource): SourceProblem {
  return {
    code: 'SOURCE_RETIRED',
    message:
      `source "${source}" was removed for good on ${dayOf(retired_at)}, and it is still among the sources here. ` +
      'Work that began before the removal has to be started again, and a server that was running then restarted. If the ' +
      `settings still name the source, remove it again (${REMOVAL}): that takes it out of them.`,
  };
}

/** Sources taken out for good that are listed all the same, and a list that would leave the ledger behind. */
export function retiredSourceProblems(
  retired: readonly RetiredSource[],
  sources: readonly ListedSource[],
): SourceProblem[] {
  if (retired.length === 0) return [];
  const listed = retired.filter((row) => sources.some(({ id }) => id === row.source));
  if (listed.length > 0) return listed.map(retiredProblem);
  if (needsLedger(sources)) return [];
  const message =
    `only the local folder "${sources[0].id}" is left, and a site with one folder keeps no page ledger: its pages ` +
    `would lose the ids they have beside the removed ${retired.map((row) => `"${row.source}"`).join(', ')}. ` +
    'Add another source with a remote upstream.';
  return [{ code: 'SOURCE_ONLY_FOLDER_LEFT', message }];
}

function missingMessage(source: string, pages: number): string {
  return (
    `source "${source}" has ${pages} bound page(s) but is no longer configured; keep it (it may be disabled: ` +
    'enabled: false). Renaming a bound source is not supported. If it was removed for good before, this state ' +
    `database is an older copy that does not know it: remove the source again (${REMOVAL}).`
  );
}

function changedPluginMessage(source: string, before: string, now: string): string {
  return (
    `source "${source}" was bound with plugin "${before}" and now names "${now}"; a bound source cannot change its ` +
    'plugin (add a new source instead).'
  );
}

/**
 * Bound sources missing from the configuration (a rename is not supported) or now naming another plugin, and what
 * retiredSourceProblems() finds. A source taken out for good may be missing. displayName changes are free.
 */
export function boundSourceProblems(state: IdentityState, sources: readonly ListedSource[]): SourceProblem[] {
  const problems = retiredSourceProblems(state.retired, sources);
  for (const row of state.sourceIds) {
    if (state.retired.some((one) => one.source === row.source)) continue;
    const count = state.bindings.filter((b) => b.source === row.source).length;
    if (count === 0) continue;
    const source = sources.find((s) => s.id === row.source);
    if (!source) {
      problems.push({ code: 'SOURCE_BOUND_ID_REMOVED', message: missingMessage(row.source, count) });
    } else if (source.plugin !== row.plugin) {
      const message = changedPluginMessage(row.source, row.plugin, source.plugin);
      problems.push({ code: 'SOURCE_BOUND_PLUGIN_CHANGED', message });
    }
  }
  return problems;
}

/** The refusal of such problems. It names sources only, so whoever does not sit at this computer reads it too. */
export function boundSourceError(problems: readonly SourceProblem[]): SourceError {
  const message = `${problems.map((problem) => problem.message).join(' ')} Nothing was changed.`;
  return new SourceError(problems[0].code, message, message);
}

/** Throws the problems of boundSourceProblems(), before anything is read or written. */
export function refuseBoundProblems(state: IdentityState, sources: readonly ListedSource[]): void {
  const problems = boundSourceProblems(state, sources);
  if (problems.length > 0) throw boundSourceError(problems);
}
