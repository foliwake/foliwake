// What `collection status` and `collection diff` print: lines for people and the --json result. Pages are named by
// path, references as the pages wrote them, entities of a diff by the short hash of their key (P7), never a value.
import type { DataUpdate } from '../../collections/data-updated.js';
import type { CollectionDiff, CollectionState, CollectionStatus, DiffEntity } from '../../collections/status.js';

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

function updateText(update: DataUpdate): string {
  const parts = [
    ...update.changed.map((as) => `${as} changed`),
    ...update.removed.map((as) => `${as} removed`),
    ...update.unavailable.map((as) => `${as} unavailable`),
  ];
  return parts.join(', ');
}

/** The lines of `collection status`. */
export function statusLines(status: CollectionStatus): string[] {
  const { pages, usage } = status;
  const lines = [`${status.channel} ${status.siteRelease}, code ${status.code ?? 'none'}`, 'Collections:'];
  lines.push(...status.collections.flatMap(collectionLines));
  const origin = usage.origin === null ? 'no usage index' : `usage index ${usage.origin}`;
  const counts = `${plural(pages.bound, 'bound page')}, ${pages.compared} compared`;
  lines.push(`Data updated: ${plural(pages.marked.length, 'page')} (${counts}; ${origin}; ${usage.markingMs} ms)`);
  for (const page of pages.marked) lines.push(`  ${page.path}: ${updateText(page.update)}`);
  if (pages.unknown.length > 0) lines.push(`Unknown (uses record missing; preview again): ${pages.unknown.length}`);
  for (const page of pages.unknown) lines.push(`  ${page.path}`);
  return lines;
}

/** The --json result of `collection status`. */
export function statusJson(status: CollectionStatus | null) {
  return status;
}

function entityLines(word: string, entities: DiffEntity[]): string[] {
  if (entities.length === 0) return [];
  const listed = entities.map(({ entity, pages }) => `    ${entity}${pages > 0 ? ` (${plural(pages, 'page')})` : ''}`);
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
  lines.push(...entityLines('added', diff.added), ...entityLines('removed', diff.removed));
  return [...lines, ...entityLines('changed', diff.changed)];
}
