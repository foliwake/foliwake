// Occurrence ids of the entity references of a page, from source order (structured-content.md §6.1): every written
// reference to an entity gets its ordinal before anything is resolved or rendered, also one that the rendering then
// hides (inside a reference shown as an image). Its place stays reserved, so the ids of the others never depend on
// how the references around them render, and two equal uses cannot trade places unseen.
import type { Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';

import { bodyReferenceIds } from '../bindings/occurrences.js';

/** Node → its occurrence id (`body:ref:<n>`), for the nodes `isEntity` names, in document order. */
export function sourceOccurrences(
  tree: Root,
  isEntity: (node: Nodes, ancestors: Nodes[]) => boolean,
): ReadonlyMap<Nodes, string> {
  const next = bodyReferenceIds();
  const occurrences = new Map<Nodes, string>();
  visitParents(tree, (node, ancestors) => {
    if (isEntity(node, ancestors)) occurrences.set(node, next());
  });
  return occurrences;
}
