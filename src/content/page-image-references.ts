// Image references and link destinations of a page as written, read lexically (moved out of content/page.ts): for
// pages that are not rendered and for source plugins (page.ts documentImageReferences, documentLinkUrls).
import type { Code, Definition, Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import { parseYaml, type SourcePosition } from '@foliwake/release-formats/yaml';
import { imageReferencePath } from './media.js';
import { validateComponent } from './schemas.js';

function startOf(node: Nodes): SourcePosition {
  if (!node.position) throw new TypeError('processPage: the parser gave a node without a position');
  return { line: node.position.start.line, column: node.position.start.column };
}

/**
 * Image references of a page that is not rendered: Markdown images (inline
 * and reference style) and component `image` fields, resolved lexically.
 * Nothing is read from disk and nothing is reported.
 */
export function listImageReferences(tree: Root, contentRoot: string, absoluteFile: string): string[] {
  const found = new Set<string>();
  for (const reference of rawImageReferences(tree)) {
    const resolved = imageReferencePath({ contentRoot, sourceFile: absoluteFile, reference });
    if (resolved) found.add(resolved);
  }
  return [...found].sort();
}

/** Markdown links and reference links (their destinations), in document order. */
export const rawLinkUrls = (tree: Root): string[] => placedLinks(tree).map(({ reference }) => reference);

/** The same, each with its place. */
export function placedLinks(tree: Root): Array<SourcePosition & { reference: string }> {
  const definitions = definitionsOf(tree);
  const links: Array<SourcePosition & { reference: string }> = [];
  visitParents(tree, (node) => {
    if (node.type !== 'link' && node.type !== 'linkReference') return;
    const reference = node.type === 'link' ? node.url : definitions.get(node.identifier)?.url;
    if (reference !== undefined) links.push({ ...startOf(node), reference });
  });
  return links;
}

/** The link and image definitions of a document; the first of a name wins. */
export function definitionsOf(tree: Root): Map<string, Definition> {
  const definitions = new Map<string, Definition>();
  visitParents(tree, 'definition', (node) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  return definitions;
}

/** Markdown images, reference images and component image fields, in document order. */
export const rawImageReferences = (tree: Root): string[] =>
  placedImageReferences(tree).map(({ reference }) => reference);

/** An image reference and its place; `field`: of a component, whose fields have the place of its fence. */
export interface PlacedImage extends SourcePosition {
  reference: string;
  field?: string;
}

/** The same, each with its place. */
export function placedImageReferences(tree: Root): PlacedImage[] {
  const definitions = definitionsOf(tree);
  const references: PlacedImage[] = [];
  const add = (node: Nodes, reference: string) => references.push({ ...startOf(node), reference });
  visitParents(tree, (node, ancestors) => {
    if (node.type === 'image') add(node, node.url);
    else if (node.type === 'imageReference') {
      const definition = definitions.get(node.identifier);
      if (definition) add(node, definition.url);
    } else if (node.type === 'code') {
      const images = componentOf(node, ancestors)?.images ?? [];
      references.push(...images.map(({ field, value }) => ({ ...startOf(node), reference: value, field })));
    }
  });
  return references;
}

/** What a component fence says of images; `problem`: why it is refused, so that nobody knows them all. */
interface ComponentImages {
  images: Array<{ field: string; value: string }>;
  problem: string | null;
}

/** The images of a node that is a component fence of the page; null for any other node. */
function componentOf(node: Code, ancestors: readonly Nodes[]): ComponentImages | null {
  if (node.lang !== 'component' || node.meta) return null;
  if (ancestors[ancestors.length - 1]?.type !== 'root' || startOf(node).column !== 1) return null;
  const parsed = parseYaml(node.value, { line: startOf(node).line + 1, column: 1 });
  if (parsed.issues.length > 0) return { images: [], problem: parsed.issues[0]!.message };
  const { name, images, diagnostics } = validateComponent(parsed.contents, parsed.sourceOf);
  const nameless = name === null ? 'The component has no known name.' : null;
  const problem = diagnostics[0]?.message ?? nameless;
  return { images: images.map(({ field, value }) => ({ field, value })), problem };
}

const NOT_AT_TOP = 'A component fence must be at the top level of the page, with nothing after `component`.';

/** The component fences that are refused, so that it is not known what they would name, each with its line. */
export function unreadComponents(tree: Root): Array<{ line: number; why: string }> {
  const unread: Array<{ line: number; why: string }> = [];
  visitParents(tree, 'code', (node, ancestors) => {
    if (node.lang !== 'component') return;
    const component = componentOf(node, ancestors);
    const why = component === null ? NOT_AT_TOP : component.problem;
    if (why !== null) unread.push({ line: startOf(node).line, why });
  });
  return unread;
}
