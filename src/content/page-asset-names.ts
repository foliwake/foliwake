// The catalog items one page names, read from its text alone (docs/contracts/media-catalog.md §6.2, "Where the working
// files name an item"): the same tree, front matter and rules as a build, and nothing is rendered, resolved or opened.
// A part that cannot be read is told, so that no caller takes it for a page that names nothing.
import type { Root, Yaml } from 'mdast';
import { type SourcePosition, isMap, isScalar, nodeOffset, parseYaml } from '@foliwake/release-formats/yaml';

import { type FrontMatterResult, validateFrontMatter } from './frontmatter.js';
import { type NamedAsset, namedAssets } from './page-assets.js';
import { unreadComponents } from './page-image-references.js';
import { type PageMapping, frontMatterOptions, mergeMapping } from './page-mapping.js';
import { dialectOf, parsePage } from './page.js';
import { readSections } from './sections.js';

/** A part of a page that could not be read, and why. */
export interface UnreadPart {
  line: number;
  why: string;
}

export interface PageAssetNames {
  /** The page's ID and path, as its front matter or its mapping gives them; null: none. */
  id: string | null;
  path: string | null;
  named: NamedAsset[];
  unread: UnreadPart[];
}

export interface PageCode {
  mapping: PageMapping | null;
  /** The default dialect of the site code. */
  authoringDefault: string | null;
}

const FIRST: SourcePosition = { line: 1, column: 1 };
const PAGE_IMAGE = 'image';

/** Where the front matter writes the page image; the first line when it does not (a mapping gives it). */
function pageImageAt(yaml: Yaml | null): SourcePosition {
  if (yaml === null) return FIRST;
  const { contents, position } = parseYaml(yaml.value, { line: 2, column: 1 });
  if (!isMap(contents)) return FIRST;
  const pair = contents.items.find(({ key }) => isScalar(key) && key.value === PAGE_IMAGE);
  return pair === undefined ? FIRST : position(nodeOffset(pair.key));
}

const NOT_ONE_IMAGE = 'The page image must be one image path.';

/** Why the page image is not known: broken front matter, or an `image` that is no text. */
function unreadFrontMatter({ diagnostics, fields }: FrontMatterResult, { line }: SourcePosition): UnreadPart[] {
  const image = fields[PAGE_IMAGE];
  if (image !== undefined && typeof image !== 'string') return [{ line, why: NOT_ONE_IMAGE }];
  const hides = (code: string, field: string | null) =>
    code.startsWith('YAML_') || code === 'CONTENT_FRONT_MATTER_NOT_MAPPING' || field === PAGE_IMAGE;
  const hiding = diagnostics.filter(({ severity, code, field }) => severity === 'error' && hides(code, field ?? null));
  return hiding.slice(0, 1).map(({ line, message }) => ({ line, why: message }));
}

const UNCLOSED: UnreadPart = { line: 1, why: 'The front matter has no closing `---` line.' };

const frontMatterNode = ({ children: [first] }: Root): Yaml | null => (first?.type === 'yaml' ? first : null);

export function pageAssetNames(text: string, { mapping, authoringDefault }: PageCode): PageAssetNames {
  const tree = parsePage(text);
  const yaml = frontMatterNode(tree);
  const isUnclosed = yaml === null && /^---[ \t]*(?:\r?\n|\r|$)/u.test(text);
  const imageAt = pageImageAt(yaml);
  const front = validateFrontMatter(yaml, '', frontMatterOptions(mapping));
  if (mapping?.kind === 'page') mergeMapping(front, mapping, () => undefined);
  // Metadata values are literal: nothing in them is an image.
  if (dialectOf(front, authoringDefault) === 'blocks-v3') readSections(tree, text, [], () => undefined);
  return {
    id: front.meta.id,
    path: front.meta.path,
    named: namedAssets(tree, front.fields[PAGE_IMAGE], imageAt),
    unread: [...(isUnclosed ? [UNCLOSED] : []), ...unreadFrontMatter(front, imageAt), ...unreadComponents(tree)],
  };
}
