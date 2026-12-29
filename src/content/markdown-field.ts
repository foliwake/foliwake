// Markdown inside a component string field (the lesson `body`,
// content-components.md §4.5): a small subset only — paragraphs, emphasis,
// strong, lists, safe (never nested) links and hard line breaks. No headings, images, code,
// quotes, raw HTML, reference definitions or component fences.

import type { Nodes, Root } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { visitParents } from 'unist-util-visit-parents';
import { isNode, type Scalar } from 'yaml';
import { LESSON_LINK_UNNAMED, isLinkUnnamed } from './link-name.js';
import { aboutAsset, checkLinkUrl } from './urls.js';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

/** A problem in a Markdown field; `position` is 1-based within the value. */
export interface MarkdownFieldIssue {
  code: string;
  position: SourcePosition;
  message: string;
  fix: string;
  /** The address in it that would name an item of the media catalog elsewhere (DiagnosticInput `asset`). */
  asset?: string;
}

/** A path-absolute link in a Markdown field (checked against the site's pages). */
export interface MarkdownFieldLink {
  pathname: string;
  url: string;
  position: SourcePosition;
}

export interface MarkdownFieldCheck {
  root: Root;
  /** What stops the component from being rendered. */
  issues: MarkdownFieldIssue[];
  /** What is only reported: the component is rendered. */
  warnings: MarkdownFieldIssue[];
  links: MarkdownFieldLink[];
}

const parser = unified().use(remarkParse).freeze();

const ALLOWED = new Set(['root', 'paragraph', 'text', 'emphasis', 'strong', 'list', 'listItem', 'link', 'break']);

const NAMES: Readonly<Partial<Record<string, string>>> = {
  heading: 'Headings',
  image: 'Images',
  imageReference: 'Images',
  code: 'Code blocks',
  inlineCode: 'Inline code',
  blockquote: 'Block quotes',
  thematicBreak: 'Thematic breaks',
  definition: 'Link reference definitions',
  linkReference: 'Reference-style links',
};

/** A link node, or a reference link that page.ts has not resolved yet. */
export function isLinkNode(node: Nodes): boolean {
  return node.type === 'link' || node.type === 'linkReference';
}

/**
 * CONTENT_LINK_NESTED (content-components.md §5.1): a link inside the text of
 * another link (an autolink such as `<https://…>` in link text, directly or
 * through emphasis/strong) would render `<a>` inside `<a>`, which HTML does
 * not allow. CommonMark itself turns `[a [b](/z) c](/y)` into text plus the
 * inner link, so only constructs the parser does nest reach this check.
 * The page is not repaired: neither link is removed or turned into text.
 */
export function nestedLinkIssue(inner: string): { code: 'CONTENT_LINK_NESTED'; message: string; fix: string } {
  return {
    code: 'CONTENT_LINK_NESTED',
    message: `The link ${JSON.stringify(preview(inner))} is inside the text of another link; HTML does not allow a link inside a link.`,
    fix: "Move the inner link out of the outer link's text (for example after it), or remove one of the two links.",
  };
}

function preview(value: string): string {
  return value.length > 60 ? `${value.slice(0, 60)}…` : value;
}

const FIX =
  'Lesson text supports paragraphs, *emphasis*, **strong**, lists, [links](https://…) and line breaks. Put a picture in the step `image` field.';

/**
 * Parses and checks one Markdown field value.
 *
 * Positions are 1-based within `value`.
 */
export function checkMarkdownField(value: string): MarkdownFieldCheck {
  const root = parser.parse(value);
  const issues: MarkdownFieldIssue[] = [];
  const warnings: MarkdownFieldIssue[] = [];
  const links: MarkdownFieldLink[] = [];
  const at = (node: Nodes): SourcePosition => {
    if (!node.position) throw new TypeError('checkMarkdownField: the parser gave a node without a position');
    return { line: node.position.start.line, column: node.position.start.column };
  };
  visitParents(root, (node, ancestors) => {
    if (node.type === 'html') {
      issues.push({
        code: 'CONTENT_RAW_HTML',
        position: at(node),
        message: 'Raw HTML is not allowed in lesson text.',
        fix: 'Remove the HTML or write it as Markdown. To show it as text, write `&lt;` instead of `<`.',
      });
      return 'skip';
    }
    if (!ALLOWED.has(node.type)) {
      issues.push({
        code: 'COMPONENT_MARKDOWN_UNSUPPORTED',
        position: at(node),
        message: `${NAMES[node.type] ?? `Markdown "${node.type}"`} ${NAMES[node.type] ? 'are' : 'is'} not supported in lesson text.`,
        fix: FIX,
        ...(node.type === 'image' ? aboutAsset(node.url) : {}),
      });
      return 'skip';
    }
    if (node.type === 'link') {
      if (isLinkUnnamed(node)) warnings.push({ ...LESSON_LINK_UNNAMED, position: at(node), ...aboutAsset(node.url) });
      if (ancestors.some(isLinkNode)) {
        issues.push({ ...nestedLinkIssue(node.url), position: at(node), ...aboutAsset(node.url) });
      }
      const checked = checkLinkUrl(node.url);
      if (!checked.ok) {
        const { message, fix } = checked;
        issues.push({ code: 'CONTENT_URL_SCHEME', position: at(node), message, fix, ...aboutAsset(node.url) });
      } else if (checked.pathname !== null) {
        links.push({ pathname: checked.pathname, url: node.url, position: at(node) });
      }
    }
    return undefined;
  });
  return { root, issues, warnings, links };
}

/**
 * File position of a position inside a YAML string value. Exact for literal
 * block scalars (`|`, the recommended form); other scalar styles report the
 * start of the value.
 *
 * Content indentation of a literal block scalar: with an explicit indentation
 * indicator (`|2`, `|2-`, `|-2`) it is the parent mapping's indentation (the
 * column of the key) plus the indicator; otherwise YAML detects it from the
 * first non-empty content line.
 *
 * @param yamlText  the fence's YAML text
 * @param node      the YAML scalar node
 * @param keyNode   the scalar's key node (for the parent indentation)
 * @param inner     1-based position inside the value
 * @returns offset in `yamlText`
 */
export function scalarOffset(yamlText: string, node: Scalar, keyNode: unknown, inner: SourcePosition): number {
  if (!node.range) throw new TypeError('scalarOffset: the scalar has no source range');
  const start = node.range[0];
  if (node.type !== 'BLOCK_LITERAL') return start;
  const headerEnd = yamlText.indexOf('\n', start);
  if (headerEnd === -1) return start;
  const header = yamlText.slice(start, headerEnd);
  const explicit = /^\|(?:([1-9])[-+]?|[-+]([1-9]))/.exec(header);
  let indent: number;
  if (explicit && isNode(keyNode) && Array.isArray(keyNode.range)) {
    const keyOffset = keyNode.range[0];
    const keyColumn = keyOffset - (yamlText.lastIndexOf('\n', keyOffset - 1) + 1);
    indent = keyColumn + Number(explicit[1] ?? explicit[2]);
  } else {
    const rest = yamlText.slice(headerEnd + 1, node.range[1]);
    const firstContent = rest.split('\n').find((line) => line.trim() !== '');
    indent = firstContent ? firstContent.length - firstContent.trimStart().length : 0;
  }
  let offset = headerEnd + 1;
  for (let line = 1; line < inner.line; line += 1) {
    const next = yamlText.indexOf('\n', offset);
    if (next === -1 || next >= node.range[1]) return start;
    offset = next + 1;
  }
  return offset + indent + inner.column - 1;
}
