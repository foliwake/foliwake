// The two tables of a Google Docs lesson that are not content (the reader: google-docs meta-tables.js), written from
// a Markdown lesson:
//   - `page`: the front matter fields the document has no place for (`exam`, `subtopics` …), and `title` when it is
//     not the `# …` heading's text; written at the end of the document, like Metadata in EDS. A list is bulleted
//     items, an empty list an empty cell. `description` is the Subtitle; `id`, `path`, `template` and `authoring`
//     come from the source's rules and cannot be written (a problem);
//   - `section`: the `key: value` lines of a `:::section-metadata` block, right before its slide's Heading 2.
import type { Heading } from 'mdast';
import { parse as parseYaml } from 'yaml';

import { BULLETS, type DocsCell, type DocsParagraph, type DocsTable, cell, paragraph, styled, table, textRun } from './docs-json.js';
import { CAPTION_RULE, CAPTION_SPACE, CAPTION_STYLE, formCellStyle, padForm } from './layout.js';
import { mergedRow } from './docs-json.js';

/** Columns of a page or section table in points: the name | the value. */
const META_COLUMNS: readonly number[] = [120, 331];
const NOT_WRITTEN = new Map([
  ['id', 'the page ID comes from the engine'],
  ['path', 'the address comes from the source rules'],
  ['template', 'the template comes from the source rules'],
  ['authoring', 'the dialect is the site default'],
]);
/** Front matter the document carries elsewhere: `title` (the Title, or a page row), `description` (the Subtitle). */
const ELSEWHERE = new Set(['title', 'description']);

export interface FrontMatter {
  title: string | null;
  description: string | null;
  /** every key in front matter order (title and description too) */
  data: Record<string, unknown>;
}

/** The front matter of a lesson (its YAML), problems for what is not a mapping. */
export function frontMatterOf(yaml: string, problems: string[]): FrontMatter {
  const parsed = (yaml === '' ? {} : parseYaml(yaml)) as unknown;
  const data = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  if (parsed !== null && parsed !== undefined && data !== parsed) problems.push('front matter: not a list of `key: value` lines');
  const text = (key: string) => (typeof data[key] === 'string' ? (data[key] as string) : null);
  return { title: text('title'), description: text('description'), data };
}

/**
 * The page table of the front matter, or null when every key has another place. `h1`: the plain text of the
 * `# …` heading (the document's Title): a different `title` is written as a row.
 */
export function pageTable(front: FrontMatter, h1: string | null, problems: string[]): DocsTable | null {
  const rows: DocsCell[][] = [];
  for (const [key, value] of Object.entries(front.data)) {
    const why = NOT_WRITTEN.get(key);
    if (why !== undefined) problems.push(`front matter: "${key}" cannot be written in Google Docs (${why})`);
    else if (key === 'title' && front.title !== null && front.title !== h1) rows.push(fieldRow(key, front.title));
    else if (!ELSEWHERE.has(key)) {
      const cells = valueCell(value);
      if (cells === null) problems.push(`front matter: "${key}" is not one line of text or a list of them`);
      else rows.push(nameRow(key, cells));
    }
  }
  return rows.length === 0 ? null : metaTable('page', rows);
}

/** The section table of the `key: value` lines between `:::section-metadata` and `:::`. */
export function sectionTable(lines: readonly string[], problems: string[], at: string): DocsTable {
  const rows: DocsCell[][] = [];
  for (const line of lines) {
    const match = /^([^:]+):[ \t]*(.*)$/.exec(line.trim());
    if (match) rows.push(fieldRow((match[1] ?? '').trim(), (match[2] ?? '').trim()));
    else if (line.trim() !== '') problems.push(`${at}: "${line.trim()}" in :::section-metadata is not a \`key: value\` line`);
  }
  return metaTable('section', rows);
}

/** The plain text of a heading (what the document's Title paragraph says), whitespace collapsed. */
export function headingText(heading: Heading): string {
  const parts: string[] = [];
  const walk = (node: { type: string; value?: string; children?: unknown[] }) => {
    if (typeof node.value === 'string' && node.type !== 'html') parts.push(node.value);
    for (const child of (node.children ?? []) as Array<typeof node>) walk(child);
  };
  walk(heading as unknown as { type: string; children: unknown[] });
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** A text value as one paragraph, a list as bulleted items, an empty list as an empty cell; null: neither. */
function valueCell(value: unknown): DocsParagraph[] | null {
  if (typeof value === 'string') return [paragraph([textRun(value)])];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return null;
  if (value.length === 0) return [paragraph([])];
  return value.map((item: string) => paragraph([textRun(item)], 'NORMAL_TEXT', { listId: BULLETS, nestingLevel: 0 }));
}

const fieldRow = (name: string, value: string): DocsCell[] => nameRow(name, [paragraph([textRun(value)])]);

function nameRow(name: string, value: DocsParagraph[]): DocsCell[] {
  return [cell([paragraph([textRun(name)])], formCellStyle(true)), cell(value, formCellStyle(false))];
}

/** A table with its caption (`page` / `section`) over both columns, laid out like a block form. */
function metaTable(caption: 'page' | 'section', rows: DocsCell[][]): DocsTable {
  const line = styled(paragraph([textRun(caption, CAPTION_STYLE)]), { borderBottom: CAPTION_RULE, spaceBelow: CAPTION_SPACE });
  const head = mergedRow([line], META_COLUMNS.length, formCellStyle(true), formCellStyle(false));
  return table(padForm([head, ...rows]), META_COLUMNS);
}
