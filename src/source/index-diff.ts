// What changed between two accepted indexes, moved from index.ts: removed, renamed, changed, added files and new
// id collisions, in that order; and the fingerprint that decides whether the generation moves.
import { compareText } from './scan.js';
import type { DiffEvent, FileState, IndexState } from './source-types.js';

export function fingerprintOf(index: IndexState): string {
  return JSON.stringify([...index.files.values()]);
}

export function diffIndexes(before: IndexState, after: IndexState): DiffEvent[] {
  const events: DiffEvent[] = [];
  const removed: Array<Readonly<FileState>> = [];
  const added: Array<Readonly<FileState>> = [];
  for (const [file, state] of before.files) {
    if (!after.files.has(file)) removed.push(state);
  }
  for (const [file, state] of after.files) {
    const previous = before.files.get(file);
    if (!previous) added.push(state);
    else if (
      previous.sourceDigest !== state.sourceDigest ||
      (state.sourceDigest === null && JSON.stringify(previous.diagnostics) !== JSON.stringify(state.diagnostics))
    ) {
      const event: DiffEvent & { type: 'changed' } = { type: 'changed', id: state.id ?? previous.id, file };
      if (previous.id !== null && state.id !== previous.id) event.previousId = previous.id;
      events.push(event);
    }
  }
  // Renames: a vanished file and an appeared file with the same id (and no
  // other appeared file claiming it) are one page that moved.
  const addedById = new Map<string, Array<Readonly<FileState>>>();
  for (const state of added) {
    if (state.id === null) continue;
    let group = addedById.get(state.id);
    if (!group) {
      group = [];
      addedById.set(state.id, group);
    }
    group.push(state);
  }
  const renamedTargets = new Set<string>();
  for (const state of removed) {
    const targets = state.id === null ? undefined : addedById.get(state.id);
    if (targets && targets.length === 1 && !renamedTargets.has(targets[0].file)) {
      renamedTargets.add(targets[0].file);
      events.push({ type: 'renamed', id: state.id, file: targets[0].file, previousFile: state.file });
    } else {
      events.push({ type: 'removed', id: state.id, file: state.file });
    }
  }
  for (const state of added) {
    if (!renamedTargets.has(state.file)) events.push({ type: 'added', id: state.id, file: state.file });
  }
  const known = new Set(before.collisions.map((c) => `${c.id}\n${c.files.join('\n')}`));
  for (const collision of after.collisions) {
    if (!known.has(`${collision.id}\n${collision.files.join('\n')}`)) {
      events.push({ type: 'collision', id: collision.id, file: collision.files[0], files: [...collision.files] });
    }
  }
  const order: Readonly<Record<DiffEvent['type'], number>> = {
    removed: 0,
    renamed: 1,
    changed: 2,
    added: 3,
    collision: 4,
  };
  return events.sort((a, b) => order[a.type] - order[b.type] || compareText(a.file, b.file));
}
