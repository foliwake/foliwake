// `foliwake drive to-docs --tree`: which Markdown files of a local Drive folder move to Google Docs.
// The folder is the source's root (its `subfolder`, e.g. …/Lessons/Georgia). Every `.md` file is mapped by the
// source's own `mappings` rules, exactly as a sync would map it; a file moves when a rule makes it a page in the
// chosen language (`lang`) and of a chosen kind (the rule's `kind` value; a page without one is a `lesson`).
// The rest stays where it is and is listed: pages in other languages or kinds, files an `ignore` rule skips,
// and files no rule fits (an error: the tree is not the source's folder, or the rules miss a file).
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import type { PageMapping } from '../../content/page-mapping.js';
import { type CompiledRule, type MappingRule, mapDocument, parseMappings } from '../mappings.js';

/** A page file that moves: its path in the tree, the document's name and folder, its page and kind. */
export interface BulkItem {
  /** POSIX path inside the tree, NFC (`1. Полив [plant_basics]/…/lesson/ru.md`) */
  document: string;
  /** the folder path inside the tree ('' for the tree itself), the folders the new tree mirrors */
  folder: string;
  /** the document's name: the file name without `.md` (`ru`, `questions`) */
  name: string;
  /** the page path the rules give it */
  page: string;
  kind: string;
  /** the rule's values for the page (fields, title, lang …): the check compiles both versions with them */
  mapping: Extract<PageMapping, { kind: 'page' }>;
}

/** A Markdown file that stays, and why. */
export interface LeftFile {
  document: string;
  reason: string;
  /** a file no rule fits: the run fails */
  error: boolean;
}

export interface Selection {
  items: BulkItem[];
  left: LeftFile[];
  /** files an `ignore` rule skips (not pages; counted, not listed) */
  ignored: number;
}

const SOURCE_LABEL = 'source';
const DEFAULT_KIND = 'lesson';

/** The rules of a mappings file: a list of rules, or a source (`{ "mappings": […] }`) as `site show --json` has it. */
export function rulesOf(raw: unknown): CompiledRule[] {
  const list = Array.isArray(raw) ? raw : (raw as { mappings?: unknown } | null)?.mappings;
  const parsed = parseMappings(list);
  if (!parsed.ok) throw new Error(`the mappings file: ${parsed.problems.join('; ')}`);
  return parsed.rules;
}

/** Every `.md` file under `root`, as POSIX paths relative to it (NFC), sorted; hidden entries are skipped. */
export async function markdownFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    const relative = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (relative.split('/').some((segment) => segment.startsWith('.'))) continue;
    files.push(relative.normalize('NFC'));
  }
  return files.sort();
}

/** The files that move and those that stay, by the rules, the language and the kinds (null: every kind). */
export function selectFiles(
  files: readonly string[],
  rules: readonly MappingRule[] | readonly CompiledRule[],
  options: { lang: string; kinds: readonly string[] | null },
): Selection {
  const compiled = compiledOf(rules);
  const selection: Selection = { items: [], left: [], ignored: 0 };
  for (const document of files) {
    const mapping = mapDocument(compiled, document, SOURCE_LABEL);
    if (mapping.kind === 'ignore') selection.ignored += 1;
    else if (mapping.kind === 'problem') selection.left.push({ document, reason: mapping.message, error: true });
    else if (mapping.kind === 'page') classify(selection, document, mapping, options);
  }
  return selection;
}

function compiledOf(rules: readonly MappingRule[] | readonly CompiledRule[]): CompiledRule[] {
  const first = rules[0] as CompiledRule | MappingRule | undefined;
  if (first !== undefined && 'segments' in first) return rules as CompiledRule[];
  return rulesOf(rules);
}

type Options = { lang: string; kinds: readonly string[] | null };

function classify(selection: Selection, document: string, mapping: BulkItem['mapping'], options: Options) {
  const { values } = mapping;
  const kind = typeof values.fields.kind === 'string' ? values.fields.kind : DEFAULT_KIND;
  const lang = values.lang ?? null;
  if (lang !== options.lang) {
    selection.left.push({ document, reason: `language ${lang ?? '(none)'}, not ${options.lang}`, error: false });
    return;
  }
  if (options.kinds !== null && !options.kinds.includes(kind)) {
    selection.left.push({ document, reason: `kind ${kind}, not in --include`, error: false });
    return;
  }
  const folder = path.posix.dirname(document);
  const name = path.posix.basename(document).replace(/\.md$/i, '');
  selection.items.push({ document, folder: folder === '.' ? '' : folder, name, page: values.path ?? '', kind, mapping });
}
