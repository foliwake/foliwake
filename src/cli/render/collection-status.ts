// What `collection status` and `collection diff` print: lines for people and the --json result, from the sanitized
// results only (P7): pages by path, references and entities by their collection and the short hash of their scope
// and key, never a key or a value.
import type { CollectionDiff, DiffEntity } from '../../collections/collection-diff.js';
import type { LookupChange } from '../../collections/lookup-changes.js';
import type { CollectionState, CollectionStatus, MarkedPage } from '../../collections/status.js';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function collectionLines(state: CollectionState): string[] {
  const now = state.now === null ? `✗ ${state.problem?.code ?? 'no version'}` : `${state.now.version}`;
  const rows = state.now === null ? '' : `, ${plural(state.now.count, 'row')}`;
  const lines = [`  ${state.name}: now ${now}${rows}`];
  for (const { version, pages } of state.bound) {
    const same = state.now?.version === version ? ' (current)' : '';
    lines.push(`    ${plural(pages, 'page')} bound to ${version}${same}`);
  }
  return lines;
}

function updateText(page: MarkedPage): string {
  const parts = [
    ...page.changed.map((as) => `${as} changed`),
    ...page.removed.map((as) => `${as} removed`),
    ...page.unavailable.map((as) => `${as} unavailable`),
  ];
  return parts.join(', ');
}

const LISTED = 20;

/** Keys as an app writes them: a record of a lookup is public, and so is its key. */
function keyText(ids: ReadonlyArray<{ scope: string; key: string }>): string {
  const names = ids.slice(0, LISTED).map(({ scope, key }) => (scope === '' ? key : `${scope}/${key}`));
  return [...names, ...(ids.length > LISTED ? [`and ${ids.length - LISTED} more`] : [])].join(', ');
}

/** What waits in a lookup of the preview. */
function changeLines(change: LookupChange): string[] {
  const head = `    waits in preview: ${change.isPublic ? change.preview : 'nothing public changed'}`;
  // A changed record counts whatever changed in it, also a private field.
  const groups = { added: change.added, removed: change.removed, 'changed in any field': change.changed };
  const filled = Object.entries(groups).filter(([, ids]) => ids.length > 0);
  return [head, ...filled.map(([word, ids]) => `      ${ids.length} ${word}: ${keyText(ids)}`)];
}

function lookupLines({ current, changes }: CollectionStatus['lookups']): string[] {
  const names = Object.keys(current).sort();
  if (names.length === 0) return [];
  const lines = names.flatMap((name) => {
    const { target, version } = current[name]!;
    const change = changes.find((item) => item.name === name);
    return [`  ${name}: ${target}.json, ${version ?? 'no version'}`, ...(change ? changeLines(change) : [])];
  });
  return ['Lookups:', ...lines];
}

/** The lines of `collection status`. */
export function statusLines(status: CollectionStatus): string[] {
  const { pages, usage } = status;
  const lines = [`${status.channel} ${status.siteRelease}, code ${status.code ?? 'none'}`, 'Collections:'];
  lines.push(...status.collections.flatMap(collectionLines), ...lookupLines(status.lookups));
  const origin = usage.origin === null ? 'no usage index' : `usage index ${usage.origin}`;
  const counts = `${plural(pages.bound, 'bound page')}, ${pages.compared} compared`;
  lines.push(`Data updated: ${plural(pages.marked.length, 'page')} (${counts}; ${origin}; ${usage.markingMs} ms)`);
  for (const page of pages.marked) lines.push(`  ${page.path}: ${updateText(page)}`);
  if (pages.unknown.length > 0) lines.push(`Unknown (uses record missing; preview again): ${pages.unknown.length}`);
  for (const page of pages.unknown) lines.push(`  ${page.path}`);
  return lines;
}

/** The --json result of `collection status`: the status, or `{ status: null }` when the channel has no release. */
export function statusJson(status: CollectionStatus | null) {
  // oclif prints a --json result only when it is truthy: a channel without a release is { status: null }.
  return status ?? { status: null };
}

/** How many pages use an entity: exact, "at least" when some pages are unknown, nothing when not known. */
function pagesText(pages: number | null, unknown: number | null): string {
  if (pages === null || (pages === 0 && !unknown)) return '';
  return ` (${unknown ? 'at least ' : ''}${plural(pages, 'page')})`;
}

function entityLines(word: string, entities: DiffEntity[], unknown: number | null): string[] {
  if (entities.length === 0) return [];
  const listed = entities.map(({ entity, pages }) => `    ${entity}${pagesText(pages, unknown)}`);
  return [`  ${word}: ${entities.length}`, ...listed];
}

/** The lines of one diff of `collection diff`. */
export function diffLines(diff: CollectionDiff): string[] {
  const head = `${diff.name}: ${diff.from} → ${diff.to}`;
  if (diff.diff.equal) return [head, '  equal'];
  const lines = [head];
  if (diff.diff.rules) lines.push('  the rules differ: every entity may show differently');
  if (!diff.diff.keyed) return [...lines, '  keyless: the rows differ'];
  if (diff.diff.reordered) lines.push('  reordered: the same entities in another order');
  const unknown = diff.unknownPages;
  if (unknown) lines.push(`  ${plural(unknown, 'bound page')} with unknown usage: page counts are lower bounds`);
  lines.push(...entityLines('added', diff.added, unknown), ...entityLines('removed', diff.removed, unknown));
  return [...lines, ...entityLines('changed', diff.changed, unknown)];
}
