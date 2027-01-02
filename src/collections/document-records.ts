// The records of a collection of documents (structured-content.md §5.7): a folder per record, a document per language.
// Every way documents are read (a folder, a snapshot, a sync) comes through collectDocumentRows.
import {
  type Collection,
  type DocumentHeading,
  type DocumentMapping,
  type DocumentRow,
  KEY,
  type Model,
  TABLE_LIMITS,
  TabularError,
} from '@foliwake/tabular-core';
import type { JsonValue } from '@foliwake/indexed-file';

import { type CodeReaders, markedDocumentLine, refuseMarkedDocument } from './access-marks.js';
import { headingMeant, lostHeading } from './document-headings.js';
import {
  type CollectionMarkdown,
  documentError,
  type DocumentSection,
  isHeadingOf,
  parseCollectionMarkdown,
} from './document-markdown.js';

/** What documents are read by: a collection, its model and the `readers` of their code. */
export interface DocumentReading {
  collection: Collection;
  model: Model;
  readers: CodeReaders;
}

export interface CollectionDocument {
  /** `<record key>/<language>.md`, relative to the collection root. */
  path: string;
  markdown: string;
}

type Fields = Record<string, JsonValue>;
/** Language → its document. */
type RecordDocuments = Map<string, CollectionDocument>;

/** The key and the language a path names. */
function placeOf({ path }: CollectionDocument, { languages }: DocumentMapping): { key: string; language: string } {
  const [key = '', file = '', ...rest] = path.split('/');
  const language = file.endsWith('.md') ? file.slice(0, -3) : '';
  const isKey = KEY.test(key) && !key.startsWith('.');
  if (isKey && rest.length === 0 && languages.includes(language)) return { key, language };
  return documentError(path, 1, 'expected a record folder and a configured language filename');
}

function grouped(input: readonly CollectionDocument[], docs: DocumentMapping): Map<string, RecordDocuments> {
  const groups = new Map<string, RecordDocuments>();
  let bytes = 0;
  for (const document of input) {
    const { key, language } = placeOf(document, docs);
    const group: RecordDocuments = groups.get(key) ?? new Map();
    if (group.has(language)) documentError(document.path, 1, 'a document for this language already exists');
    groups.set(key, group.set(language, document));
    bytes += Buffer.byteLength(document.markdown);
    if (bytes <= TABLE_LIMITS.maxBytes && groups.size <= TABLE_LIMITS.maxRows) continue;
    throw new TabularError('COLLECTION_TOO_LARGE', 'document input exceeds the collection row or byte limit');
  }
  return groups;
}

/** The record keys in order; two that differ only in case are one folder on some computers. */
function orderedKeys(groups: ReadonlyMap<string, RecordDocuments>): string[] {
  const seen = new Set<string>();
  for (const key of groups.keys()) {
    if (seen.has(key.toLowerCase())) documentError(key, 1, 'record folders differ only in case');
    seen.add(key.toLowerCase());
  }
  return [...groups.keys()].sort();
}

/** Groups the documents into records of typed model fields, in the order of the record folders. */
export function collectDocumentRows(
  input: readonly CollectionDocument[],
  model: Model,
  collection: Collection,
  readers: CodeReaders,
): DocumentRow[] {
  const docs = collection.from.documents;
  if (!docs || model.key === null)
    throw new TabularError('COLLECTION_CONFIG_INVALID', 'a document collection needs a mapping and a model key');
  const groups = grouped(input, docs);
  if (groups.size === 0)
    throw new TabularError('INPUT_INVALID', `${collection.from.path}: no collection documents were found`);
  const { primaryLanguage } = docs;
  const languages = [primaryLanguage, ...docs.languages.filter((language) => language !== primaryLanguage)];
  return orderedKeys(groups).map((key) => {
    const fields: Fields = Object.assign(Object.create(null), docs.defaults);
    fields[model.key!] = key;
    for (const language of languages) {
      const document = groups.get(key)!.get(language);
      if (!document) documentError(`${key}/${language}.md`, 1, 'a configured language document is missing');
      addLanguage(fields, document, { language, docs, model, readers });
    }
    return { path: key, fields };
  });
}

interface LanguageMapping {
  language: string;
  docs: DocumentMapping;
  model: Model;
  readers: CodeReaders;
}

/** Adds what one language's document says to its record. */
function addLanguage(fields: Fields, document: CollectionDocument, mapping: LanguageMapping): void {
  const parsed = parseCollectionMarkdown(document.markdown, document.path, mapping.docs.headingStyle);
  refuseMarks(parsed, document.path, mapping);
  refuseLostHeadings(parsed, document, mapping);
  if (parsed.preamble) documentError(document.path, 1, 'text appears before a mapped heading');
  addMetadata(fields, parsed.frontMatter, document.path, mapping);
  addSections(fields, parsed.sections, document.path, mapping);
  requireTexts(fields, document.path, mapping);
}

/** Refuses a document with the mark of a closed block: before its other mistakes, since a mark may be their cause. */
function refuseMarks(parsed: CollectionMarkdown, path: string, mapping: LanguageMapping): void {
  if (!mapping.readers) return;
  const line = markedDocumentLine(parsed.tree, mapping.readers);
  if (line !== null) refuseMarkedDocument(path, line, fieldAt(line, parsed, mapping));
}

/** Every heading that the documents of a language may have. */
function headingsOf({ language, docs }: LanguageMapping): DocumentHeading[] {
  const mapped = Object.values(docs.sections).flatMap((byLanguage) => byLanguage[language] ?? []);
  return [...mapped, ...(docs.ignoreHeadings[language] ?? [])];
}

/** Refuses a heading that is written so that it is none: its section would be a part of the one above. */
function refuseLostHeadings(parsed: CollectionMarkdown, document: CollectionDocument, mapping: LanguageMapping): void {
  const lost = lostHeading(document.markdown, parsed, headingsOf(mapping));
  if (lost !== null) documentError(document.path, lost.line, lost.message);
}

/** The field that the text on a line is for; null: none. */
function fieldAt(line: number, { frontMatterLines, sections }: CollectionMarkdown, mapping: LanguageMapping) {
  const section = sections.findLast((each) => each.line <= line);
  if (section) return mappedField(section, mapping) ?? null;
  const name = [...frontMatterLines].findLast(([, start]) => start <= line)?.[0];
  return name === undefined ? null : (metadataField(name, mapping) ?? null);
}

const metadataField = (name: string, { docs }: LanguageMapping): string | undefined =>
  Object.keys(docs.metadata).find((field) => docs.metadata[field] === name);

function mappedField(section: DocumentSection, { language, docs }: LanguageMapping): string | undefined {
  const target = Object.entries(docs.sections).find(([, byLanguage]) => {
    const selector = byLanguage[language];
    return selector !== undefined && isHeadingOf(selector, section);
  });
  return target?.[0];
}

/** The shared fields, which only the primary language's document has. */
function addMetadata(fields: Fields, frontMatter: Fields, path: string, mapping: LanguageMapping): void {
  const { language, docs } = mapping;
  for (const [name, value] of Object.entries(frontMatter)) {
    if (language !== docs.primaryLanguage) documentError(path, 1, 'translations cannot set shared front matter fields');
    const target = metadataField(name, mapping);
    if (!target) documentError(path, 1, 'front matter contains an unmapped field');
    fields[target] = value;
  }
}

/** The field a heading names; null for an ignored heading. */
function fieldOf(section: DocumentSection, path: string, mapping: LanguageMapping): string | null {
  const target = mappedField(section, mapping);
  if (target !== undefined) return target;
  const { language, docs } = mapping;
  const ignored = docs.ignoreHeadings[language]?.find((selector) => isHeadingOf(selector, section));
  if (!ignored) {
    const meant = headingMeant(section.heading, headingsOf(mapping));
    const wayOut = meant === null ? '' : `; write it as \`${meant}\``;
    return documentError(path, section.line, `heading does not match a configured field${wayOut}`);
  }
  if (section.body && !ignored.allowContent)
    documentError(path, section.line, 'ignored heading contains unmapped content');
  return null;
}

function addSections(
  fields: Fields,
  sections: readonly DocumentSection[],
  path: string,
  mapping: LanguageMapping,
): void {
  const found = new Set<string>();
  for (const section of sections) {
    const target = fieldOf(section, path, mapping);
    if (target === null) continue;
    if (found.has(target)) documentError(path, section.line, `more than one heading maps to field ${target}`);
    found.add(target);
    if (!section.body) continue;
    const texts = (fields[target] ??= Object.create(null) as Fields) as Fields;
    texts[mapping.language] = section.body;
  }
}

/** A localized field that is required has a text in every language: no silent fallback to another one. */
function requireTexts(fields: Fields, path: string, { language, model }: LanguageMapping): void {
  for (const field of model.fields) {
    if (!field.localized || !field.required) continue;
    const texts = fields[field.name] as Fields | undefined;
    if (!texts?.[language]) documentError(path, 1, `required field ${field.name} has no text in ${language}`);
  }
}
