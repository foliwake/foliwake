// Front matter rules (§2.2–2.3, §2.5).

import type { Yaml } from 'mdast';
import type { Pair } from 'yaml';
import { type Diagnostic, makeDiagnostic, suggestName } from './diagnostics.js';
import { PATH_SEGMENT_RULE, isNormalizedPath, isReservedPath, isValidId, normalizePathSuggestion, suggestId } from './paths.js';
import { describeNode, isMap, isScalar, nodeOffset, parseYaml, type SourcePosition } from '@foliwake/release-formats/yaml';
import { AUTHORING_DIALECTS } from './blocks.js';
import { PAGE_FIELD_LIMITS, type PageFields, isPageFieldName, readPageField } from './page-fields.js';
import type { PageIndex, PageResult } from './page.js';

/** Front matter keys (§2.2–2.3, §2.5). */
export type FrontMatterField = 'id' | 'path' | 'title' | 'description' | 'lang';

/**
 * Validated front matter: every key present; null when absent or invalid.
 * `lang` is optional in the source and null when not written.
 */
export interface FrontMatter {
  id: string | null;
  path: string | null;
  title: string | null;
  description: string | null;
  lang: string | null;
}

/** Positions of the valid `id` and `path` values (used for duplicate checks). */
export interface FrontMatterPositions {
  id?: SourcePosition;
  path?: SourcePosition;
  template?: SourcePosition;
}

export interface FrontMatterResult {
  meta: FrontMatter;
  positions: FrontMatterPositions;
  /**
   * Source dialect (`authoring: blocks-v1`, markdown-authoring-plan.md §4):
   * null when absent or invalid. Not page metadata: never copied into the
   * page result or the release.
   */
  authoring: string | null;
  /** `authoring` is written but empty or unknown: an error, and it does not mean the site default. */
  authoringInvalid: boolean;
  /** The template the page names; null when it names none. Kept out of `meta` so pages without one keep their result. */
  template: string | null;
  /** Page fields (open front matter keys, page-fields.ts), in front matter order; {} when none. */
  fields: PageFields;
  /** The keys written with a value (a key without one is as no key), valid or not. */
  written: string[];
  diagnostics: Diagnostic[];
}

/** What a source path mapping (page-mapping.ts) supplies for the file, for the front matter rules. */
export interface FrontMatterOptions {
  /** Front matter keys the mapping gives a value: not required in the file, and a key without a value is as no key. */
  provided?: ReadonlySet<string>;
  /** Page field names the source's mapping rules write: a page field one letter away from one is suspect. */
  ruleFields?: readonly string[];
  /** How the mapping rule that matched the file is named in messages (`rule 3 of source "lessons"`); absent: no rule. */
  rule?: string;
}

// Optional source-dialect control key; not a metadata field (see FrontMatterResult.authoring).
const AUTHORING_KEY = 'authoring';
const TEMPLATE_KEY = 'template';

const FIELDS: Readonly<Record<FrontMatterField, { required: boolean; placeholder: string }>> = Object.freeze({
  id: { required: true, placeholder: 'page-id' },
  path: { required: true, placeholder: '/page-path' },
  title: { required: true, placeholder: 'Page title' },
  description: { required: false, placeholder: 'Short description' },
  // Page language for <html lang>, when it differs from the shell's.
  lang: { required: false, placeholder: 'ru' },
});

// The page field name rule in words (PAGE_FIELD_NAME_PATTERN), for messages.
const FIELD_NAME_RULE = `a lower-case letter, then lower-case letters, digits and _ (at most ${PAGE_FIELD_LIMITS.nameLength} characters)`;

// A BCP 47 language tag in its common form: `ru`, `en-GB`, `sr-Latn`.
const LANG_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** Whether `text` is a language tag `lang` accepts (BCP 47 in its common form). */
export function isLanguageTag(text: string): boolean {
  return LANG_PATTERN.test(text);
}
const FIELD_NAMES = Object.keys(FIELDS) as FrontMatterField[]; // the keys of FIELDS above
// Every key with a meaning of its own: a page field this close to one is probably a typo of it.
const KNOWN_KEYS: readonly string[] = [...FIELD_NAMES, AUTHORING_KEY, TEMPLATE_KEY];
// What goes between the `---` lines, for the fixes of front matter that cannot be read.
const KEY_VALUE_HINT = 'Between the `---` lines write one `key: value` per line, such as `description: Short description`.';

/**
 * The required keys a file must write itself (those its mapping, FrontMatterOptions `provided`, does not
 * give), as fix text: "`id:`, `path:` and `title:`"; null when it needs none.
 */
export function requiredKeysFix({ provided = new Set() }: FrontMatterOptions = {}): string | null {
  const keys = FIELD_NAMES.filter((name) => FIELDS[name].required && !provided.has(name)).map((name) => `\`${name}:\``);
  if (keys.length === 0) return null;
  return keys.length === 1 ? keys[0] : `${keys.slice(0, -1).join(', ')} and ${keys[keys.length - 1]}`;
}

// The fix of a required key the file does not write: the rule that matched the file could give it, except `id`.
function missingKeyFix(name: FrontMatterField, options: FrontMatterOptions, hasBlock: boolean): string {
  const line = `\`${name}: ${FIELDS[name].placeholder}\``;
  const own = hasBlock ? `Add ${line}.` : `Start the file with front matter: a \`---\` line, ${line} and a closing \`---\` line.`;
  if (options.rule === undefined || name === 'id') return own;
  return `${own} Or give it in ${options.rule}: ${name === 'path' ? 'its "path"' : `"metadata.${name}"`}.`;
}

/**
 * @param yamlNode  mdast `yaml` node from remark-frontmatter; null: the file has none (only a file a
 *                  mapping rule matched may leave it out), read as an empty mapping
 * @param file      cwd-relative file for diagnostics
 * @param options   what a source path mapping supplies (absent: nothing)
 */
export function validateFrontMatter(yamlNode: Yaml | null, file: string, options: FrontMatterOptions = {}): FrontMatterResult {
  const { provided = new Set(), ruleFields = [] } = options;
  const diagnostics: Diagnostic[] = [];
  const meta: FrontMatter = { id: null, path: null, title: null, description: null, lang: null };
  const positions: FrontMatterPositions = {};
  let authoring: string | null = null;
  let authoringInvalid = false;
  let template: string | null = null;
  const fields: PageFields = {};
  const written: string[] = [];
  if (yamlNode !== null && !yamlNode.position) throw new TypeError('validateFrontMatter: the front matter node has no position');
  const origin = { line: yamlNode?.position ? yamlNode.position.start.line + 1 : 1, column: 1 };
  // No front matter: the empty mapping `{}`, so every value comes from the mapping and positions are 1:1.
  const parsed = parseYaml(yamlNode === null ? '{}' : yamlNode.value, origin);
  const at = (node: unknown): SourcePosition => parsed.position(nodeOffset(node));
  const report = (code: string, position: SourcePosition, field: string | null, message: string, fix: string): number =>
    diagnostics.push(makeDiagnostic({ code, file, ...position, field, message, fix }));

  if (parsed.issues.length > 0) {
    for (const issue of parsed.issues) {
      const fix = issue.code === 'YAML_SYNTAX' ? `${issue.fix} ${KEY_VALUE_HINT}` : issue.fix;
      diagnostics.push(makeDiagnostic({ ...issue, fix, file, component: null }));
    }
    return { meta, positions, authoring, authoringInvalid, template, fields, written, diagnostics };
  }

  const contents = parsed.contents;
  if (!isMap(contents)) {
    const needs = requiredKeysFix(options);
    report(
      'CONTENT_FRONT_MATTER_NOT_MAPPING',
      contents ? at(contents) : { line: 1, column: 1 },
      null,
      `Front matter must be a YAML mapping, found ${describeNode(contents)}.`,
      needs === null ? KEY_VALUE_HINT : `${KEY_VALUE_HINT} This page needs ${needs}.`,
    );
    return { meta, positions, authoring, authoringInvalid, template, fields, written, diagnostics };
  }

  // One page field: kept when its value is text or a list of texts (page-fields.ts), with a warning
  // when its name is one edit away from a known key.
  const readField = (name: string, pair: Pair<unknown, unknown>): void => {
    const read = readPageField(name, pair, parsed.sourceOf);
    if (read.problem) {
      report(read.problem.code, at(read.problem.node), name, read.problem.message, read.problem.fix);
      return;
    }
    if (read.value === null) return; // no value: as no key
    if (Object.keys(fields).length >= PAGE_FIELD_LIMITS.fields) {
      report(
        'CONTENT_FRONT_MATTER_FIELD_LIMIT',
        at(pair.key),
        name,
        `Front matter has more than ${PAGE_FIELD_LIMITS.fields} page fields.`,
        'Remove the page fields the site does not use.',
      );
      return;
    }
    const near = suggestName(name, KNOWN_KEYS, 1);
    // A field a mapping rule writes is overridden by its own name, never suspect of being another one.
    const nearRule = near === null && !ruleFields.includes(name) ? suggestName(name, ruleFields, 1) : null;
    if (near !== null || nearRule !== null) {
      report(
        'CONTENT_FRONT_MATTER_FIELD_SUSPECT',
        at(pair.key),
        name,
        near !== null
          ? `Front matter key "${name}" is kept as a page field; it is one letter away from "${near}".`
          : `Front matter key "${name}" is kept as a page field; it is one letter away from "${nearRule}", a field the source's path mappings write.`,
        `Did you mean "${near ?? nearRule}"? Rename the key if so.`,
      );
    }
    fields[name] = read.value;
  };

  const present = new Map<string, Pair<unknown, unknown>>();
  for (const pair of contents.items) {
    const key = pair.key;
    const name = isScalar(key) && key.value !== null ? String(key.value) : parsed.sourceOf(key);
    if (pair.value && !(isScalar(pair.value) && pair.value.value === null)) written.push(name);
    if (isScalar(key) && typeof key.value === 'string' && Object.hasOwn(FIELDS, name)) {
      if (!present.has(name)) present.set(name, pair);
      continue;
    }
    if (isScalar(key) && key.value === AUTHORING_KEY) {
      if (authoring !== null || present.has(AUTHORING_KEY)) continue;
      present.set(AUTHORING_KEY, pair);
      const value = pair.value;
      if (isScalar(value) && typeof value.value === 'string' && AUTHORING_DIALECTS.includes(value.value)) {
        authoring = value.value;
      } else {
        authoringInvalid = true;
        report(
          'CONTENT_AUTHORING_UNKNOWN',
          value ? at(value) : at(key),
          AUTHORING_KEY,
          `Unknown authoring dialect ${isScalar(value) ? JSON.stringify(value.value) : describeNode(value)}.`,
          `Write \`authoring: ${AUTHORING_DIALECTS[0]}\` to use Markdown blocks, or remove the key.`,
        );
      }
      continue;
    }
    if (isScalar(key) && key.value === TEMPLATE_KEY) {
      const value = pair.value;
      const hasNoValue = !value || (isScalar(value) && value.value === null);
      if (hasNoValue) continue;
      if (isScalar(value) && typeof value.value === 'string') {
        template = value.value;
        positions.template = at(value);
      } else {
        report(
          'CONTENT_FRONT_MATTER_FIELD_TYPE',
          at(value),
          TEMPLATE_KEY,
          `Front matter key "template" must be a template name, found ${describeNode(value)}.`,
          'Write `template: <name>`, with the name of a template of the site code.',
        );
      }
      continue;
    }
    if (isScalar(key) && typeof key.value === 'string' && isPageFieldName(name)) {
      readField(name, pair);
      continue;
    }
    const suggestion = suggestName(name, FIELD_NAMES);
    const allowed = `Allowed keys: ${FIELD_NAMES.join(', ')}; other keys are page fields named with ${FIELD_NAME_RULE}.`;
    report(
      'CONTENT_FRONT_MATTER_FIELD_UNKNOWN',
      at(key),
      name,
      `Unknown front matter key "${name}", and not a page field name.`,
      suggestion ? `Did you mean "${suggestion}"? ${allowed}` : allowed,
    );
  }

  for (const name of FIELD_NAMES) {
    const spec = FIELDS[name];
    const pair = present.get(name);
    const value = pair ? pair.value : null;
    const isNull = !value || (isScalar(value) && value.value === null);
    // A key the mapping supplies is not required, and without a value it is as no key (the mapping's value is used).
    if (!pair || (isNull && (spec.required || provided.has(name)))) {
      if (spec.required && !provided.has(name)) {
        report(
          'CONTENT_FRONT_MATTER_FIELD_MISSING',
          pair ? at(pair.key) : at(contents),
          name,
          yamlNode === null
            ? `The file has no front matter, and ${options.rule ?? 'no rule'} gives no "${name}".`
            : `Front matter is missing required key "${name}".`,
          missingKeyFix(name, options, yamlNode !== null),
        );
      }
      continue;
    }
    if (!isScalar(value) || typeof value.value !== 'string') {
      const fix = isScalar(value) && value.value !== null
        ? `Quote it: \`${name}: "${parsed.sourceOf(value)}"\`.`
        : `Write \`${name}\` as a single line of text.`;
      report('CONTENT_FRONT_MATTER_FIELD_TYPE', at(value), name, `Front matter key "${name}" must be a string, found ${describeNode(value)}.`, fix);
      continue;
    }
    const text = value.value;
    const position = at(value);
    if (name === 'id') {
      if (!isValidId(text)) {
        report(
          'CONTENT_ID_INVALID',
          position,
          name,
          `Page ID ${JSON.stringify(text)} is invalid; use lowercase letters, digits and single hyphens (at most 64 characters).`,
          `\`id: ${suggestId(text)}\``,
        );
        continue;
      }
      meta.id = text;
      positions.id = position;
    } else if (name === 'path') {
      if (!isNormalizedPath(text)) {
        report(
          'CONTENT_PATH_INVALID',
          position,
          name,
          `Page path ${JSON.stringify(text)} is not normalized (${PATH_SEGMENT_RULE}).`,
          `\`path: ${normalizePathSuggestion(text)}\``,
        );
        continue;
      }
      if (isReservedPath(text)) {
        report(
          'CONTENT_PATH_RESERVED',
          position,
          name,
          `Page path ${JSON.stringify(text)} uses a reserved prefix.`,
          'Avoid /media, /components, /scripts, /styles, /_dev, /code, /_preview, /references and /editor.',
        );
        continue;
      }
      meta.path = text;
      positions.path = position;
    } else if (name === 'lang') {
      if (!LANG_PATTERN.test(text)) {
        report(
          'CONTENT_LANG_INVALID',
          position,
          name,
          `Language ${JSON.stringify(text)} is not a language tag.`,
          'Write a BCP 47 tag such as `lang: ru` or `lang: en-GB`.',
        );
        continue;
      }
      meta.lang = text;
    } else {
      if (text.trim() === '') {
        report('CONTENT_FRONT_MATTER_FIELD_TYPE', position, name, `Front matter key "${name}" must not be empty.`, `Write \`${name}: ${spec.placeholder}\`.`);
        continue;
      }
      meta[name] = text;
    }
  }
  return { meta, positions, authoring, authoringInvalid, template, fields, written, diagnostics };
}

/**
 * Copies validated front matter into a page result and its index facts: the metadata keys, the
 * `id`/`path` positions, and `template` and `fields` only when the page has them (so other results
 * keep their keys).
 */
export function applyFrontMatter(result: PageResult, index: PageIndex, frontMatter: FrontMatterResult): void {
  Object.assign(result, frontMatter.meta);
  index.idPosition = frontMatter.positions.id ?? null;
  index.pathPosition = frontMatter.positions.path ?? null;
  if (frontMatter.template !== null) result.template = frontMatter.template;
  if (Object.keys(frontMatter.fields).length > 0) result.fields = frontMatter.fields;
}
