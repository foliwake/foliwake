// What changed between two releases for the asked pages: a comparison of two graphs built from records alone. Presence
// and size are never compared. It is given only when both graphs are complete, so an addition or a removal is never
// an effect of something that was not read.
import type { ReleaseGraph } from './graph-build.js';
import { type GraphEdge, type GraphNode, rolesInOrder } from './graph-model.js';

/** `assets`: of a page, which catalog versions it is bound to, or how it names them; of a version, its file. */
export type ChangedField = 'rendering' | 'source' | 'markdown' | 'assets' | 'path' | 'title' | 'inRelease' | 'roles';

export interface GraphDiff {
  added: string[];
  removed: GraphNode[];
  changed: Array<{ id: string; fields: ChangedField[] }>;
  addedEdges: string[];
  removedEdges: GraphEdge[];
}

function comparable(node: GraphNode): Record<ChangedField, string | null> {
  return {
    rendering: node.facts.rendering ?? null,
    source: node.facts.source ?? null,
    markdown: node.facts.markdown ?? null,
    assets: node.facts.assets ?? node.originalKey,
    path: node.path,
    title: node.label,
    inRelease: node.inRelease === null ? null : String(node.inRelease),
    roles: rolesInOrder(node.roles).join(' '),
  };
}

function changedFields(before: GraphNode, after: GraphNode): ChangedField[] {
  const [old, now] = [comparable(before), comparable(after)];
  return (Object.keys(now) as ChangedField[]).filter((field) => old[field] !== now[field]);
}

const missingIn = <T>(items: ReadonlyMap<string, T>, other: ReadonlyMap<string, T>): Array<[string, T]> =>
  [...items].filter(([id]) => !other.has(id));

/** The change from `base` to `target`; null when either graph is not complete. */
export function diffGraphs(base: ReleaseGraph, target: ReleaseGraph): GraphDiff | null {
  if (!base.complete || !target.complete) return null;
  const changed: GraphDiff['changed'] = [];
  for (const [id, node] of target.nodes) {
    const before = base.nodes.get(id);
    const fields = before === undefined ? [] : changedFields(before, node);
    if (fields.length > 0) changed.push({ id, fields });
  }
  return {
    added: missingIn(target.nodes, base.nodes).map(([id]) => id),
    removed: missingIn(base.nodes, target.nodes).map(([, node]) => node),
    changed,
    addedEdges: missingIn(target.edges, base.edges).map(([id]) => id),
    removedEdges: missingIn(base.edges, target.edges).map(([, edge]) => edge),
  };
}

/** No change: also what releases that hold the same content differ in (a code release). */
export const noChange = (): GraphDiff => ({ added: [], removed: [], changed: [], addedEdges: [], removedEdges: [] });
