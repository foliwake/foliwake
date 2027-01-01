import {
  type DocumentHeading,
  type DocumentRow,
  type Collection,
  KEY,
  type Model,
  TabularError,
  TABLE_LIMITS,
} from '@foliwake/tabular-core';
import { parseYaml, nodeOffset } from '@foliwake/release-formats/yaml';
import type { JsonValue } from '@foliwake/indexed-file';
import type { Heading } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import { isMap, isPair, isScalar, isSeq } from 'yaml';

import { plainText } from '../content/phrasing-text.js';

const parser = unified().use(remarkParse).use(remarkFrontmatter);

export interface DocumentSection {
  heading: string;
  depth: number;
  line: number;
  body: string;
}

export interface CollectionMarkdown {
  frontMatter: Record<string, JsonValue>;
  sections: DocumentSection[];
  preamble: string;
}

function documentError(file: string, line: number, message: string): never {
  throw new TabularError('INPUT_INVALID', `${file}:${line}: ${message}`);
}

function frontMatterOf(file: string, value: string, line: number): Record<string, JsonValue> {
  const yaml = parseYaml(value, { line, column: 1 });
  const issue = yaml.issues[0];
  if (issue) documentError(file, issue.line, 'invalid or unsupported YAML front matter');
  if (!isMap(yaml.contents)) documentError(file, line, 'front matter must be a mapping');
  function read(node: unknown, depth = 0): JsonValue {
    const at = yaml.position(nodeOffset(node)).line;
    if (depth > 16) documentError(file, at, 'front matter is nested too deeply');
    if (node == null) return null;
    if (isScalar(node)) {
      const { value } = node;
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
      if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value))
      )
        return value;
    }
    if (isSeq(node)) return node.items.map((item) => read(item, depth + 1));
    if (isMap(node))
      return Object.fromEntries(
        node.items.map((pair) => {
          if (!isPair(pair) || !isScalar(pair.key) || typeof pair.key.value !== 'string') {
            documentError(file, at, 'front matter keys must be text');
          }
          return [pair.key.value, read(pair.value, depth + 1)];
        }),
      );
    return documentError(file, at, 'front matter values must be JSON-compatible');
  }
  return read(yaml.contents) as Record<string, JsonValue>;
}

/** Reads top-level headings and their direct Markdown bodies, without using page metadata or rendering HTML. */
export function parseCollectionMarkdown(text: string, file: string, headingStyle?: 'atx'): CollectionMarkdown {
  const tree = parser.parse(text);
  const head = tree.children[0];
  const yaml = head?.type === 'yaml' ? head : null;
  const frontMatter = yaml ? frontMatterOf(file, yaml.value, yaml.position!.start.line + 1) : {};
  const headings = tree.children.filter(
    (node): node is Heading =>
      node.type === 'heading' &&
      (headingStyle !== 'atx' ||
        /^ {0,3}#{1,6}(?:[ \t\r\n]|$)/.test(
          text.slice(node.position!.start.offset, (node.position!.start.offset ?? 0) + 11),
        )),
  );
  const preamble = text.slice(yaml?.position?.end.offset ?? 0, headings[0]?.position?.start.offset).trim();
  const sections = headings.map((node, index) => ({
    heading: plainText(node.children).trim().normalize('NFC'),
    depth: node.depth,
    line: node.position!.start.line,
    body: text.slice(node.position!.end.offset, headings[index + 1]?.position?.start.offset).trim(),
  }));
  return { frontMatter, sections, preamble };
}

export interface CollectionDocument {
  /** `<record key>/<language>.md`, relative to the collection root. */
  path: string;
  markdown: string;
}

const matches = (selector: DocumentHeading, section: DocumentSection) =>
  selector.heading === section.heading && (selector.depth === undefined || selector.depth === section.depth);

/** Groups one Markdown document per language into typed model fields, in record-folder order. */
export function collectDocumentRows(
  input: readonly CollectionDocument[],
  model: Model,
  collection: Collection,
): DocumentRow[] {
  const docs = collection.from.documents;
  if (!docs || model.key === null)
    throw new TabularError('COLLECTION_CONFIG_INVALID', 'a document collection needs a mapping and a model key');
  const groups = new Map<string, Map<string, CollectionDocument>>();
  let bytes = 0;
  for (const document of input) {
    const [key, file, ...rest] = document.path.split('/');
    const language = file?.endsWith('.md') ? file.slice(0, -3) : '';
    if (!key || !KEY.test(key) || key.startsWith('.') || rest.length || !docs.languages.includes(language)) {
      documentError(document.path, 1, 'expected a record folder and a configured language filename');
    }
    const group = groups.get(key) ?? new Map<string, CollectionDocument>();
    if (group.has(language)) documentError(document.path, 1, 'a document for this language already exists');
    group.set(language, document);
    groups.set(key, group);
    bytes += Buffer.byteLength(document.markdown);
    if (bytes > TABLE_LIMITS.maxBytes || groups.size > TABLE_LIMITS.maxRows) {
      throw new TabularError('COLLECTION_TOO_LARGE', 'document input exceeds the collection row or byte limit');
    }
  }
  if (!groups.size)
    throw new TabularError('INPUT_INVALID', `${collection.from.path}: no collection documents were found`);

  const seen = new Set<string>();
  return [...groups.keys()].sort().map((key) => {
    const group = groups.get(key)!;
    if (seen.has(key.toLowerCase())) documentError(key, 1, 'record folders differ only in case');
    seen.add(key.toLowerCase());
    const fields: Record<string, JsonValue> = Object.assign(Object.create(null), docs.defaults);
    fields[model.key!] = key;
    const languages = [docs.primaryLanguage, ...docs.languages.filter((language) => language !== docs.primaryLanguage)];
    for (const language of languages) {
      const expected = `${key}/${language}.md`;
      const document = group.get(language);
      if (!document) documentError(expected, 1, 'a configured language document is missing');
      mapLanguageDocument(document, language, docs, model, fields);
    }
    return { path: key, fields };
  });
}

/** Maps one language's authored sections and shared metadata into its record. */
function mapLanguageDocument(
  document: CollectionDocument,
  language: string,
  docs: NonNullable<Collection['from']['documents']>,
  model: Model,
  fields: Record<string, JsonValue>,
): void {
  const { frontMatter, preamble, sections } = parseCollectionMarkdown(
    document.markdown,
    document.path,
    docs.headingStyle,
  );
  if (preamble) documentError(document.path, 1, 'text appears before a mapped heading');
  const primary = language === docs.primaryLanguage;
  for (const name of Object.keys(frontMatter)) {
    if (!primary) documentError(document.path, 1, 'translations cannot set shared front matter fields');
    const target = Object.keys(docs.metadata).find((field) => docs.metadata[field] === name);
    if (!target) documentError(document.path, 1, 'front matter contains an unmapped field');
    fields[target] = frontMatter[name]!;
  }
  const found = new Set<string>();
  for (const section of sections) {
    const target = Object.keys(docs.sections).find((field) => {
      const selector = docs.sections[field]![language];
      return selector && matches(selector, section);
    });
    if (!target) {
      const ignored = docs.ignoreHeadings[language]?.find((selector) => matches(selector, section));
      if (ignored) {
        if (section.body && !ignored.allowContent)
          documentError(document.path, section.line, 'ignored heading contains unmapped content');
        continue;
      }
      documentError(document.path, section.line, 'heading does not match a configured field');
    }
    if (found.has(target)) documentError(document.path, section.line, `more than one heading maps to field ${target}`);
    found.add(target);
    if (section.body) {
      const values = (fields[target] ??= Object.create(null) as Record<string, JsonValue>) as Record<string, JsonValue>;
      values[language] = section.body;
    }
  }
  for (const field of model.fields) {
    if (!field.localized || !field.required) continue;
    const translations = fields[field.name] as Record<string, JsonValue> | undefined;
    if (!translations?.[language])
      documentError(document.path, 1, `required field ${field.name} is missing for this language`);
  }
}
