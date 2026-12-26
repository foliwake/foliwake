// Where the art keys of a page stand in its text, to the character: the destination of an image in Markdown, or of the
// definition it goes through; the value of an image field of a component fence; the page image in the front matter.
// Told by the parser plugins of the generator (src/content/page.ts), so a key in code, in an alt text or in a title is
// none.
import { parseYaml } from '@foliwake/release-formats/yaml';
import type { Definition, Image, ImageReference, Nodes, Root } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkParse from 'remark-parse';
import { type Processor, unified } from 'unified';
import { visitParents } from 'unist-util-visit-parents';

import { artKeyOf } from '../content/art-keys.js';
import { validateFrontMatter } from '../content/frontmatter.js';
import { definitionsOf } from '../content/page-image-references.js';
import { PAGE_IMAGE_FIELD } from '../content/page-images.js';
import { validateComponent } from '../content/schemas.js';
import { readSections } from '../content/sections.js';
import { remarkTables } from '../content/tables.js';

/** A stretch of the text, end not included. */
interface Span {
  start: number;
  end: number;
}

export interface ArtPlace extends Span {
  key: string;
  line: number;
}

/** A key whose characters are not in the text as they are, but as an escape or an entity. */
export class EscapedArtKey extends Error {
  constructor(
    readonly reference: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${reference} is written with escaped characters`);
  }
}

type Token = { start: { offset: number }; end: { offset: number } };

/** The page parser, which also tells every destination it reads, in document order. */
function parseWithDestinations(text: string): { tree: Root; destinations: Span[] } {
  const destinations: Span[] = [];
  const tell = ({ start, end }: Token) => void destinations.push({ start: start.offset, end: end.offset });
  function telling(this: Processor) {
    const data = this.data() as { fromMarkdownExtensions?: object[] };
    (data.fromMarkdownExtensions ??= []).push({ enter: { resourceDestination: tell, definitionDestination: tell } });
  }
  const parser = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']).use(remarkTables).use(telling);
  return { tree: parser.parse(text), destinations };
}

const spanOf = ({ position }: Nodes): Span => ({ start: position!.start.offset!, end: position!.end.offset! });

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/** The one place of the reference inside `span`, where nothing else can stand. */
function placeIn(text: string, span: Span, reference: string): ArtPlace {
  const written = reference.trim();
  const at = text.slice(span.start, span.end).indexOf(written);
  const line = lineAt(text, span.start);
  if (at === -1) throw new EscapedArtKey(written, line);
  const start = span.start + at;
  return { key: artKeyOf(written)!, start, end: start + written.length, line };
}

/** The values a YAML node of the page holds for images: what each names, and where in the node's own text. */
type YamlImages = Array<{ value: string; range: [number, number] }>;

interface Scalar {
  value: unknown;
  range?: [number, number, number] | null;
}

function fenceImages(yaml: string): YamlImages {
  const parsed = parseYaml(yaml, { line: 1, column: 1 });
  if (parsed.issues.length > 0) return [];
  const { images } = validateComponent(parsed.contents, parsed.sourceOf);
  return images.map(({ value, node }) => {
    const [start, end] = (node as Scalar).range!;
    return { value, range: [start, end] };
  });
}

function frontMatterImage(yaml: string): YamlImages {
  const { contents } = parseYaml(yaml, { line: 1, column: 1 });
  const pairs = (contents as { items?: Array<{ key: Scalar; value: Scalar | null }> } | null)?.items ?? [];
  const image = pairs.find(({ key }) => key.value === PAGE_IMAGE_FIELD)?.value;
  if (typeof image?.value !== 'string' || !image.range) return [];
  return [{ value: image.value, range: [image.range[0], image.range[1]] }];
}

/** The places in a fence or the front matter, whose lines stand in the text as they are in the node. */
function yamlPlaces(text: string, node: Nodes & { value: string }, images: YamlImages): ArtPlace[] {
  const { start, end } = spanOf(node);
  const from = text.indexOf('\n', start) + 1;
  const isVerbatim = from > 0 && from + node.value.length <= end && text.startsWith(node.value, from);
  return images
    .filter(({ value }) => artKeyOf(value) !== null)
    .map(({ value, range }) => {
      if (!isVerbatim) throw new EscapedArtKey(value.trim(), lineAt(text, start));
      return placeIn(text, { start: from + range[0], end: from + range[1] }, value);
    });
}

/**
 * Every place of the page's text that names a valid art key, in order, each once however many images go through it.
 * Throws EscapedArtKey for one that cannot be told to the character. `text`: without a byte order mark, as it is read.
 */
export function artPlaces(text: string, authoringDefault: string | null): ArtPlace[] {
  const { tree, destinations } = parseWithDestinations(text);
  // Section metadata is literal: nothing in it is an image.
  const first = tree.children[0];
  const own = first?.type === 'yaml' ? validateFrontMatter(first, '').authoring : null;
  if ((own ?? authoringDefault) === 'blocks-v3') readSections(tree, text, [], () => undefined);
  const definitions = definitionsOf(tree);
  const places = new Map<number, ArtPlace>();
  const add = (place: ArtPlace) => places.set(place.start, place);
  // The last destination inside a node is its own: those before it belong to what its text holds.
  const addNode = (node: Image | Definition) => {
    if (artKeyOf(node.url) === null) return;
    const span = spanOf(node);
    const own = destinations.filter(({ start, end }) => start >= span.start && end <= span.end).at(-1)!;
    add(placeIn(text, own, node.url));
  };
  visitParents(tree, (node: Nodes, ancestors: Nodes[]) => {
    if (node.type === 'image') addNode(node);
    else if (node.type === 'imageReference') {
      const definition = definitions.get((node as ImageReference).identifier);
      if (definition) addNode(definition);
    } else if (node.type === 'yaml') yamlPlaces(text, node, frontMatterImage(node.value)).forEach(add);
    else if (node.type === 'code' && node.lang === 'component' && !node.meta && ancestors.at(-1)?.type === 'root') {
      yamlPlaces(text, node, fenceImages(node.value)).forEach(add);
    }
  });
  return [...places.values()].sort((a, b) => a.start - b.start);
}

