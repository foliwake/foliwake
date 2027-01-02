// Source path mappings (`sources[i].mappings`, content-source-plugins.md "Path mappings"): ordered rules
// that give a document of a source its page path and metadata from its source-relative path, the
// `document` every plugin reports. Pure: no I/O, no plugin. The engine checks the rules when the
// configuration loads (parseMappings) and applies them to every Markdown document of the source
// (mapDocument): the first rule whose `match` fits wins; a document no rule fits is an error. The
// grammar of `match` and its matching are in mapping-match.ts.

import { isLanguageTag } from '../content/frontmatter.js';
import { type PageFields, PAGE_FIELD_LIMITS, isPageFieldName, pageFieldTextIssue } from '../content/page-fields.js';
import type { MappedValues, PageMapper, PageMapping } from '../content/page-mapping.js';
import { PATH_SEGMENT_RULE, isNormalizedPath, isReservedPath } from '../content/paths.js';
import type { LocationMap } from './plugin-api.js';
import { MAPPING_LIMITS, type MatchSegment, NAME_RULE, type Token, choicesByName, compileMatch, matchSegments, tokenize } from './mapping-match.js';

export { MAPPING_LIMITS } from './mapping-match.js';

/** One rule as written in the configuration (checked by parseMappings). */
export interface MappingRule {
  match: string;
  /** Page path template: `/`-separated literal text and `{name}` captures of `match`. */
  path?: string;
  /** Front matter values: a template text, or a list of them (page fields only). */
  metadata?: Readonly<Record<string, string | readonly string[]>>;
  /** The documents it matches are not pages. */
  ignore?: true;
  /** For people; never read. */
  note?: string;
}

const RULE_KEYS = ['match', 'path', 'metadata', 'ignore', 'note'];
// Front matter keys a rule gives values; `id` (identity), `path` (the rule's own `path`) and `authoring` it never does.
const KNOWN_METADATA = ['title', 'description', 'lang', 'template'];
const NOT_METADATA: Readonly<Record<string, string>> = {
  id: 'the page id is the identity of the document, never derived from its path',
  path: 'the page path is the rule\'s own "path"',
  authoring: 'the dialect is written in the file or set by the site',
};

/** A rule ready to be applied (compileRule). */
export interface CompiledRule {
  rule: MappingRule;
  /** 1-based, as people count rules. */
  number: number;
  segments: MatchSegment[];
  path: Token[] | null;
  /** `metadata` compiled: each key with its templates (one, or the items of a list). */
  metadata: Array<{ key: string; list: boolean; items: Token[][] }>;
}

// A template of `path` or `metadata` compiled against the captures of `match`, or a problem.
function compileTemplate(text: string, names: readonly string[]): Token[] | string {
  const tokens = tokenize(text.normalize('NFC'));
  if (typeof tokens === 'string') return tokens;
  for (const token of tokens) {
    if ('any' in token || 'anySegments' in token) return 'uses {*} or {**}; only captures of "match" ({name}) can be used here';
    if ('choices' in token) return `uses {${token.name}:…}; a list of values belongs in "match", write {${token.name}} here`;
    if ('name' in token && !names.includes(token.name)) return `uses {${token.name}}, which "match" does not capture`;
  }
  return tokens;
}

// The text of a template with the captures in place of their names.
function substitute(tokens: readonly Token[], captures: ReadonlyMap<string, string>): string {
  return tokens.map((t) => ('literal' in t ? t.literal : 'name' in t ? (captures.get(t.name) ?? '') : '')).join('');
}

// Why a value cannot be the front matter key `key` (null: it can).
function valueProblem(key: string, value: string): string | null {
  if (key === 'lang' && !isLanguageTag(value)) return 'is not a language tag (BCP 47, such as ru or en-GB)';
  if (KNOWN_METADATA.includes(key) && value.trim() === '') return 'is empty';
  const issue = pageFieldTextIssue(value);
  if (issue === 'control') return 'contains control characters';
  if (issue === 'length') return `is longer than ${PAGE_FIELD_LIMITS.valueChars} characters`;
  return null;
}

// Why a path cannot be a page path (null: it can).
function pathProblem(value: string): string | null {
  if (!isNormalizedPath(value)) return `is not a normalized page path (${PATH_SEGMENT_RULE}; at most 200 characters)`;
  if (isReservedPath(value)) return 'is a reserved route';
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// One template text of `metadata.<key>` compiled, or a problem; a constant is checked with its key's rules now.
function compileValue(key: string, text: string, names: readonly string[]): Token[] | string {
  const tokens = compileTemplate(text, names);
  if (typeof tokens === 'string') return tokens;
  const constant = tokens.every((t) => 'literal' in t) ? valueProblem(key, text.normalize('NFC')) : null;
  return constant === null ? tokens : `${JSON.stringify(text)} ${constant}`;
}

// One rule checked and compiled; problems are pushed with the rule's number.
function compileRule(raw: unknown, number: number, problems: string[]): CompiledRule | null {
  const before = problems.length;
  const invalid = (message: string): number => problems.push(`"mappings": rule ${number}: ${message}`);
  if (!isRecord(raw)) {
    invalid('must be an object like {"match": "…", "path": "…"}');
    return null;
  }
  for (const key of Object.keys(raw)) if (!RULE_KEYS.includes(key)) invalid(`unknown key "${key}" (rules have ${RULE_KEYS.join(', ')})`);
  const { match, path, metadata, ignore, note } = raw;
  if (note !== undefined && (typeof note !== 'string' || note.length > MAPPING_LIMITS.noteChars)) {
    invalid(`"note" must be text of at most ${MAPPING_LIMITS.noteChars} characters`);
  }
  if (ignore !== undefined && ignore !== true) invalid('"ignore" can only be true');
  if (ignore === true && (path !== undefined || metadata !== undefined)) invalid('an "ignore" rule gives no "path" or "metadata"');
  if (typeof match !== 'string') {
    invalid('"match" is required: a path pattern such as "{topic}/{lang}.md"');
    return null;
  }
  const compiled = compileMatch(match);
  if (typeof compiled === 'string') {
    invalid(`"match" ${compiled}`);
    return null;
  }
  let pathTokens: Token[] | null = null;
  if (path !== undefined) {
    const template = typeof path === 'string' && path.startsWith('/');
    const tokens = template ? compileTemplate(path, compiled.names) : 'must be a page path template such as "/lessons/{topic}"';
    // Every capture as a one-letter segment: the literal text must already be a page path.
    const sample = typeof tokens === 'string' ? null : pathProblem(substitute(tokens, new Map(compiled.names.map((n) => [n, 'a']))));
    if (typeof tokens === 'string') invalid(`"path" ${tokens}`);
    else if (sample !== null) invalid(`"path" ${JSON.stringify(path)} ${sample}`);
    else pathTokens = tokens;
  }
  const entries: CompiledRule['metadata'] = [];
  if (metadata !== undefined) {
    if (!isRecord(metadata) || Object.keys(metadata).length > MAPPING_LIMITS.metadataKeys) {
      invalid(`"metadata" must be an object of at most ${MAPPING_LIMITS.metadataKeys} front matter keys`);
    } else {
      for (const [key, value] of Object.entries(metadata)) {
        const field = `"metadata.${key}"`;
        const isList = Array.isArray(value) && !KNOWN_METADATA.includes(key) && value.length <= PAGE_FIELD_LIMITS.listItems;
        const texts = typeof value === 'string' ? [value] : isList && value.every((item) => typeof item === 'string') ? (value as string[]) : null;
        if (Object.hasOwn(NOT_METADATA, key)) invalid(`${field} cannot be set by a rule: ${NOT_METADATA[key]}`);
        else if (!isPageFieldName(key)) invalid(`${field} is not a front matter key (${NAME_RULE})`);
        else if (texts === null) {
          invalid(KNOWN_METADATA.includes(key) ? `${field} must be text` : `${field} must be text or a list of at most ${PAGE_FIELD_LIMITS.listItems} texts`);
        } else {
          const items: Token[][] = [];
          for (const text of texts) {
            const tokens = compileValue(key, text, compiled.names);
            if (typeof tokens === 'string') invalid(`${field}${isList ? ` item ${JSON.stringify(text)}` : ''} ${tokens}`);
            else items.push(tokens);
          }
          entries.push({ key, list: isList, items });
        }
      }
    }
  }
  if (problems.length > before) return null;
  const rule: MappingRule = {
    match,
    ...(typeof path === 'string' ? { path } : {}),
    ...(isRecord(metadata) ? { metadata: structuredClone(metadata) as MappingRule['metadata'] } : {}),
    ...(ignore === true ? { ignore: true as const } : {}),
    ...(typeof note === 'string' ? { note } : {}),
  };
  return { rule, number, segments: compiled.segments, path: pathTokens, metadata: entries };
}

/** The rules of a `mappings` value, checked and compiled, or every problem (`"mappings": rule N: …`). */
export function parseMappings(raw: unknown): { ok: true; rules: CompiledRule[] } | { ok: false; problems: string[] } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAPPING_LIMITS.rules) {
    return { ok: false, problems: [`"mappings" must be a list of 1 to ${MAPPING_LIMITS.rules} rules (leave the key out for none)`] };
  }
  const problems: string[] = [];
  const rules: CompiledRule[] = [];
  const seen = new Map<string, number>();
  for (const [i, entry] of raw.entries()) {
    const compiled = compileRule(entry, i + 1, problems);
    if (!compiled) continue;
    const key = compiled.rule.match.normalize('NFC');
    const first = seen.get(key);
    if (first !== undefined) problems.push(`"mappings": rule ${i + 1}: "match" is the same as rule ${first}'s, so it never applies`);
    else seen.set(key, i + 1);
    rules.push(compiled);
  }
  return problems.length ? { ok: false, problems } : { ok: true, rules };
}

/** How a source and one of its rules are named in messages. */
const ruleLabel = (sourceId: string, number: number): string => `rule ${number} of source "${sourceId}"`;

/** The page field names any rule of the source writes (for the suspect-field warning). */
export function ruleFieldNames(rules: readonly CompiledRule[]): string[] {
  const names = new Set<string>();
  for (const rule of rules) for (const { key } of rule.metadata) if (!KNOWN_METADATA.includes(key)) names.add(key);
  return [...names].sort();
}

/**
 * The mapping of one Markdown document of a source (its source-relative path, as the plugin reports
 * it) by the source's compiled rules: the first rule that fits decides.
 */
export function mapDocument(
  rules: readonly CompiledRule[],
  document: string,
  sourceId: string,
  ruleFields: readonly string[] = ruleFieldNames(rules),
): PageMapping {
  const segments = document.normalize('NFC').split('/');
  for (const rule of rules) {
    const captures = matchSegments(rule.segments, segments);
    if (!captures) continue;
    const label = ruleLabel(sourceId, rule.number);
    if (rule.rule.ignore) return { kind: 'ignore', rule: label };
    const invalid = (what: string, value: string, problem: string, fix: string): PageMapping => ({
      kind: 'problem',
      code: 'SOURCE_MAPPING_VALUE_INVALID',
      message: `${JSON.stringify(document)}: ${what} ${JSON.stringify(value)} ${problem} (${label}).`,
      fix,
    });
    const values: MappedValues = { fields: {} };
    if (rule.path) {
      for (const token of rule.path) {
        if (!('name' in token)) continue;
        const value = captures.get(token.name) ?? '';
        if (isNormalizedPath(`/${value}`)) continue;
        const fix = 'Rename the folder or file so the captured part is a path segment (no other characters are changed for you), or change the rule.';
        return invalid(`{${token.name}} =`, value, `cannot be part of a page path (${PATH_SEGMENT_RULE})`, fix);
      }
      const pagePath = substitute(rule.path, captures);
      const problem = pathProblem(pagePath);
      if (problem !== null) return invalid('the page path', pagePath, problem, 'Shorten the names the rule captures, or change its "path".');
      values.path = pagePath;
    }
    const fields: PageFields = {};
    for (const { key, list, items } of rule.metadata) {
      const texts = items.map((tokens) => substitute(tokens, captures));
      for (const value of texts) {
        const problem = valueProblem(key, value);
        const fix = 'Rename the folder or file so the captured part is a valid value, or change the rule.';
        if (problem !== null) return invalid(`"${key}" =`, value, problem, fix);
      }
      if (list) fields[key] = texts;
      else if (KNOWN_METADATA.includes(key)) values[key as 'title' | 'description' | 'lang' | 'template'] = texts[0];
      else fields[key] = texts[0];
    }
    values.fields = fields;
    return { kind: 'page', rule: label, values, ruleFields };
  }
  const ignore = `ignore it on purpose: {"match": ${JSON.stringify(document)}, "ignore": true}`;
  const near = outsideList(rules, segments);
  return {
    kind: 'problem',
    code: 'SOURCE_PATH_UNMAPPED',
    message: `${JSON.stringify(document)} fits no path mapping rule of source "${sourceId}".${near ? ` ${near.because}` : ''}`,
    fix: near ? `Add ${JSON.stringify(near.value)} to the list of rule ${near.rule}, or ${ignore}.` : `Add a rule for it, or ${ignore}.`,
  };
}

// The first rule that would fit the document if one of its lists of values allowed any text (the other
// lists still applied), and the value that list lacks (for the fix of SOURCE_PATH_UNMAPPED); null: none.
function outsideList(rules: readonly CompiledRule[], segments: readonly string[]): { rule: number; value: string; because: string } | null {
  for (const rule of rules) {
    for (const [name, list] of choicesByName(rule.segments)) {
      const value = matchSegments(rule.segments, segments, name)?.get(name);
      if (value !== undefined) {
        return { rule: rule.number, value, because: `Rule ${rule.number} lists {${name}:${list.join('|')}}, without ${JSON.stringify(value)}.` };
      }
    }
  }
  return null;
}

/** The numbers of every rule whose `match` fits the document (in rule order; the first one gives its values). */
export function rulesMatching(rules: readonly CompiledRule[], document: string): number[] {
  const segments = document.normalize('NFC').split('/');
  return rules.filter((rule) => matchSegments(rule.segments, segments) !== null).map((rule) => rule.number);
}

/** Rules already checked (a resolved source's, a snapshot manifest's), compiled; throws when they fail the check. */
export function compileMappings(rules: readonly MappingRule[]): CompiledRule[] {
  const parsed = parseMappings(rules);
  if (!parsed.ok) throw new Error(parsed.problems.join('; '));
  return parsed.rules;
}

/** A source's configured or recorded rules, compiled ([] for none); throws when they fail the check. */
export function compileRules(rules: readonly MappingRule[] | undefined): CompiledRule[] {
  return rules !== undefined && rules.length > 0 ? compileMappings(rules) : [];
}

/** The rules of one source in a content root: its documents are the root's files under `prefix` (`<source-id>/`, or '' for the whole root). */
export interface MappedRoot {
  prefix: string;
  source: string;
  rules: readonly MappingRule[];
  /**
   * The engine-assigned page ID of each synced document (prefix-relative path → page ID, from the sync
   * or the snapshot manifest): such a file may leave `id` out (PageMapping `assigned`). Absent: none.
   */
  pageIds?: ReadonlyMap<string, string>;
  /** Those of them that are no author's own file: the source made their Markdown of a document. Absent: none. */
  converted?: ReadonlySet<string>;
}

/** What the engine knows of synced documents, for their mapper. Only an author's own file maps to itself. */
export function syncedDocuments(
  documents: ReadonlyArray<{ document: string; pageId: string; locations: LocationMap }>,
): Required<Pick<MappedRoot, 'pageIds' | 'converted'>> {
  const converted = documents.filter(({ locations }) => locations.kind !== 'identity');
  return {
    pageIds: new Map(documents.map(({ document, pageId }) => [document, pageId])),
    converted: new Set(converted.map(({ document }) => document)),
  };
}

/** The mapper of a content root (buildSite `mapper`), or null when none of its sources has rules or assigned page IDs. */
export function pageMapperOf(roots: readonly MappedRoot[]): PageMapper | null {
  const mapped = roots.filter((root) => root.rules.length > 0 || (root.pageIds?.size ?? 0) > 0).map((root) => {
    const rules = compileRules(root.rules);
    return { ...root, rules, fields: ruleFieldNames(rules) };
  });
  if (mapped.length === 0) return null;
  return (file) => {
    const root = mapped.find((r) => file.startsWith(r.prefix));
    if (!root) return null;
    const document = file.slice(root.prefix.length);
    const pageId = root.pageIds?.get(document);
    const mapping = root.rules.length > 0 ? mapDocument(root.rules, document, root.source, root.fields) : null;
    if (pageId === undefined) return mapping;
    const synced = { pageId, ...(root.converted?.has(document) ? { isConverted: true } : {}) };
    if (mapping === null) return { kind: 'assigned', ...synced };
    return mapping.kind === 'page' ? { ...mapping, ...synced } : mapping;
  };
}
