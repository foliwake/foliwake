// Occurrence ids of the references of a page, from source order (structured-content.md §6.1): every reference-shaped
// code span or link (`<name>:<value>` with a name that could be a reference kind or a collection), declared by the
// compiling code or not, gets its ordinal before anything is resolved or rendered; also one that the rendering then
// hides (inside a reference shown as an image). Only references to entities record a use. So the ids depend on the
// source alone, never on which kinds or collections a code declares or how the references around them render, and
// two equal uses cannot trade places unseen between two codes.
import type { Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';

import { bodyReferenceIds } from '../bindings/occurrences.js';

/** Node → its occurrence id (`body:ref:<n>`), for the nodes `isReference` names, in document order. */
export function sourceOccurrences(
  tree: Root,
  isReference: (node: Nodes, ancestors: Nodes[]) => boolean,
): ReadonlyMap<Nodes, string> {
  const next = bodyReferenceIds();
  const occurrences = new Map<Nodes, string>();
  visitParents(tree, (node, ancestors) => {
    if (isReference(node, ancestors)) occurrences.set(node, next());
  });
  return occurrences;
}
