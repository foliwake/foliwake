// A document of a collection as Markdown text: its front matter, and the text below each of its headings. Neither page
// metadata nor HTML: what the headings mean is the collection's mapping (document-records.ts).
import { type DocumentHeading, TabularError } from '@foliwake/tabular-core';
import type { JsonValue } from '@foliwake/indexed-file';
import { nodeOffset, parseYaml } from '@foliwake/release-formats/yaml';
import type { Heading, Root } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { isMap, isPair, isScalar, isSeq } from 'yaml';

import { plainText } from '../content/phrasing-text.js';

const parser = unified().use(remarkParse).use(remarkFrontmatter);

/** Levels of a front matter value. */
const MAX_DEPTH = 16;

export interface DocumentSection {
  heading: string;
  depth: number;
  line: number;
  /** The last line of the heading itself; an underlined one has two and more. */
  endLine: number;
  body: string;
}

export interface CollectionMarkdown {
  tree: Root;
  frontMatter: Record<string, JsonValue>;
  /** Name → the line it stands on, in the order of the front matter. */
  frontMatterLines: ReadonlyMap<string, number>;
  sections: DocumentSection[];
  /** The text before the first heading. */
  preamble: string;
}

/** Refuses a document: its path, a line, and the rule; never its text. */
export function documentError(file: string, line: number, message: string): never {
  throw new TabularError('INPUT_INVALID', `${file}:${line}: ${message}`);
}

type Yaml = ReturnType<typeof parseYaml>;

/** The values of a front matter as JSON, with the line of whatever JSON cannot hold. */
function yamlReader(file: string, yaml: Yaml) {
  const refuse = (node: unknown, message: string) => documentError(file, yaml.position(nodeOffset(node)).line, message);

  function scalar(node: unknown, value: unknown): JsonValue {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    const isExact = typeof value === 'number' && Number.isFinite(value);
    if (isExact && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
    return refuse(node, 'front matter values must be JSON-compatible');
  }

  function read(node: unknown, depth = 0): JsonValue {
    if (depth > MAX_DEPTH) return refuse(node, 'front matter is nested too deeply');
    if (node == null) return null;
    if (isScalar(node)) return scalar(node, node.value);
    if (isSeq(node)) return node.items.map((item) => read(item, depth + 1));
    if (!isMap(node)) return refuse(node, 'front matter values must be JSON-compatible');
    const members = node.items.map((pair): [string, JsonValue] => {
      if (!isPair(pair) || !isScalar(pair.key) || typeof pair.key.value !== 'string')
        return refuse(node, 'front matter keys must be text');
      return [pair.key.value, read(pair.value, depth + 1)];
    });
    return Object.fromEntries(members);
  }
  return read;
}

type FrontMatter = Pick<CollectionMarkdown, 'frontMatter' | 'frontMatterLines'>;

function frontMatterOf(file: string, value: string, line: number): FrontMatter {
  const yaml = parseYaml(value, { line, column: 1 });
  const [issue] = yaml.issues;
  if (issue) documentError(file, issue.line, 'invalid or unsupported YAML front matter');
  if (!isMap(yaml.contents)) documentError(file, line, 'front matter must be a mapping');
  const frontMatter = yamlReader(file, yaml)(yaml.contents) as Record<string, JsonValue>;
  const pairs = yaml.contents.items.filter(isPair);
  const lineOf = ({ key }: (typeof pairs)[number]) => yaml.position(nodeOffset(key)).line;
  return { frontMatter, frontMatterLines: new Map(pairs.map((pair) => [String(pair.key), lineOf(pair)])) };
}

/** A heading written with `#`, not one underlined with `=` or `-`. */
const ATX = /^ {0,3}#{1,6}(?:[ \t\r\n]|$)/;

function headingsOf(tree: Root, text: string, headingStyle: 'atx' | undefined): Heading[] {
  const headings = tree.children.filter((node) => node.type === 'heading');
  if (headingStyle !== 'atx') return headings;
  return headings.filter((node) => {
    const start = node.position!.start.offset!;
    return ATX.test(text.slice(start, start + 11));
  });
}

/** Reads top-level headings and the Markdown directly below each. */
export function parseCollectionMarkdown(text: string, file: string, headingStyle?: 'atx'): CollectionMarkdown {
  const tree = parser.parse(text);
  const [head] = tree.children;
  const yaml = head?.type === 'yaml' ? head : null;
  const none: FrontMatter = { frontMatter: {}, frontMatterLines: new Map() };
  const metadata = yaml ? frontMatterOf(file, yaml.value, yaml.position!.start.line + 1) : none;
  const headings = headingsOf(tree, text, headingStyle);
  const startOf = (node: Heading | undefined) => node?.position?.start.offset;
  const sections = headings.map((node, index) => ({
    heading: plainText(node.children).trim().normalize('NFC'),
    depth: node.depth,
    line: node.position!.start.line,
    endLine: node.position!.end.line,
    body: text.slice(node.position!.end.offset, startOf(headings[index + 1])).trim(),
  }));
  const preamble = text.slice(yaml?.position?.end.offset ?? 0, startOf(headings[0])).trim();
  return { tree, ...metadata, sections, preamble };
}

/** Whether a heading of the mapping is this one. */
export const isHeadingOf = (selector: DocumentHeading, section: DocumentSection): boolean =>
  selector.heading === section.heading && (selector.depth === undefined || selector.depth === section.depth);
