// What a source path mapping (sources[i].mappings, src/sources/mappings.ts) gives one Markdown file of a
// content root, and how it meets the file's front matter (content-components.md §2.2, "Values from a
// source path mapping"). The rules themselves belong to the source; the content pipeline only sees,
// per file, the values the first matching rule produced, or why there are none.

import type { SourcePosition } from '@foliwake/release-formats/yaml';
import type { FrontMatterOptions, FrontMatterResult } from './frontmatter.js';
import { type PageFields, PAGE_FIELD_LIMITS } from './page-fields.js';

/** The front matter values a mapping rule produced for one file (each already checked by the rule's value rules). */
export interface MappedValues {
  path?: string;
  title?: string;
  description?: string;
  lang?: string;
  template?: string;
  /** Page fields, in the rule's order; {} when the rule writes none. */
  fields: PageFields;
}

/** The mapping of one Markdown file. */
export type PageMapping =
  /**
   * A rule matched: its values are the file's defaults; the front matter wins key by key. `pageId`: as in
   * `assigned`, when the engine bound the file's page (never part of `values`, so not of its input digest).
   * `isConverted`: its source made the Markdown of a document (access-marks.ts reads such a page in its own way).
   */
  | { kind: 'page'; rule: string; values: MappedValues; ruleFields: readonly string[]; pageId?: string; isConverted?: boolean }
  /** An `ignore` rule matched: the file is not a page. */
  | { kind: 'ignore'; rule: string }
  /** No rule matched (`SOURCE_PATH_UNMAPPED`) or a captured value broke a rule (`SOURCE_MAPPING_VALUE_INVALID`): an error. */
  | { kind: 'problem'; code: 'SOURCE_PATH_UNMAPPED' | 'SOURCE_MAPPING_VALUE_INVALID'; message: string; fix: string }
  /**
   * No rule applies, but the engine bound the file's page (a synced document of a source that needs the
   * page ledger): the file may leave `id` out, and then its page ID is `pageId` (a written `id` must equal it).
   */
  | { kind: 'assigned'; pageId: string; isConverted?: boolean };

/**
 * The mapping of a content-root-relative `.md` file (`help/intro.md`, `<source-id>/…` in a combined root),
 * or null when neither mapping rules nor an engine-assigned page ID apply to it (its front matter alone
 * decides, as without mappings).
 */
export type PageMapper = (source: string) => PageMapping | null;

const RULE_POSITION: SourcePosition = { line: 1, column: 1 };

// The front matter keys a mapping can supply; a page field never takes these names.
const MAPPED_KEYS = ['path', 'title', 'description', 'lang', 'template'] as const;

/** The front matter options for a file with this mapping (validateFrontMatter). */
export function frontMatterOptions(mapping: PageMapping | null): FrontMatterOptions {
  if (mapping?.kind === 'assigned') return { provided: new Set(['id']) };
  if (mapping?.kind !== 'page') return {};
  const provided = new Set<string>(MAPPED_KEYS.filter((key) => mapping.values[key] !== undefined));
  if (mapping.pageId !== undefined) provided.add('id');
  return { provided, ruleFields: mapping.ruleFields, rule: mapping.rule };
}

/** Whether the source of the file made its Markdown of a document. */
export const isConvertedPage = (mapping: PageMapping | null): boolean =>
  (mapping?.kind === 'assigned' || mapping?.kind === 'page') && mapping.isConverted === true;

/** The page ID the engine assigned to the file (`assigned`, or `page` with `pageId`); null: none. */
export function assignedPageId(mapping: PageMapping | null): string | null {
  if (mapping?.kind === 'assigned') return mapping.pageId;
  return mapping?.kind === 'page' ? (mapping.pageId ?? null) : null;
}

/**
 * Gives validated front matter that writes no `id` the engine-assigned page ID (content-source-plugins.md
 * §5, "Page identity without `id`"). A written `id` stays as it is: the sync checks it equals the page ID.
 */
export function mergeAssignedId(frontMatter: FrontMatterResult, mapping: PageMapping | null): void {
  const pageId = assignedPageId(mapping);
  if (pageId === null || frontMatter.written.includes('id')) return;
  frontMatter.meta.id = pageId;
  frontMatter.positions.id = RULE_POSITION;
}

type Report = (code: string, position: SourcePosition, field: string, message: string, fix: string) => void;

/**
 * Adds a page mapping's values to validated front matter, key by key: a key written in the file wins
 * (a page field too, a list as a whole); a key it does not write takes the rule's value. A `path` written
 * in the file while the rule gives one is reported with the warning CONTENT_PATH_OVERRIDES_MAPPING.
 * Values from the rule are positioned at the first line (the rule is not in the file).
 */
export function mergeMapping(frontMatter: FrontMatterResult, mapping: Extract<PageMapping, { kind: 'page' }>, report: Report): void {
  const { values } = mapping;
  const written = new Set(frontMatter.written);
  const { meta, positions } = frontMatter;
  if (values.path !== undefined) {
    if (!written.has('path')) {
      meta.path = values.path;
      positions.path = RULE_POSITION;
    } else if (meta.path !== null) {
      const same = meta.path === values.path;
      report(
        'CONTENT_PATH_OVERRIDES_MAPPING',
        positions.path ?? RULE_POSITION,
        'path',
        `The page path ${meta.path} is taken from the front matter; ${mapping.rule} ${same ? 'gives the same path' : `would give ${values.path}`}.`,
        same
          ? 'Remove `path:` from the front matter: the rule gives this path.'
          : 'Remove `path:` from the front matter to use the path of the rule, or keep it if this page must have its own path.',
      );
    }
  }
  for (const key of ['title', 'description', 'lang'] as const) {
    const value = values[key];
    if (value !== undefined && !written.has(key)) meta[key] = value;
  }
  if (values.template !== undefined && !written.has('template')) {
    frontMatter.template = values.template;
    positions.template = RULE_POSITION;
  }
  const fields: PageFields = {};
  for (const [name, value] of Object.entries(values.fields)) if (!Object.hasOwn(frontMatter.fields, name)) fields[name] = value;
  frontMatter.fields = { ...fields, ...frontMatter.fields };
  const count = Object.keys(frontMatter.fields).length;
  if (count > PAGE_FIELD_LIMITS.fields) {
    report(
      'CONTENT_FRONT_MATTER_FIELD_LIMIT',
      RULE_POSITION,
      'fields',
      `The page has ${count} page fields with those of ${mapping.rule}; at most ${PAGE_FIELD_LIMITS.fields} are allowed.`,
      'Remove page fields the site does not use, from the front matter or the rule.',
    );
  }
}
