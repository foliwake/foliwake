// How a collection reads a folder of documents (docs/contracts/structured-content.md §5.7): `from.documents`, checked.
import {
  type Json,
  type JsonObject,
  intAt,
  invalid,
  isObject,
  item,
  listAt,
  matchAt,
  member,
  objectAt,
  textAt,
  uniqueAt,
} from './json-reader.js';
import { FIELD_NAME, FIELD_NAME_RULE, LANGUAGE } from './names.js';

/** A heading by its text, and its level when that text occurs on several. */
export interface DocumentHeading {
  heading: string;
  depth?: number;
}

interface IgnoredHeading extends DocumentHeading {
  allowContent?: boolean;
}

export interface DocumentMapping {
  primaryLanguage: string;
  languages: string[];
  headingStyle?: 'atx';
  metadata: Record<string, string>;
  sections: Record<string, Record<string, DocumentHeading>>;
  ignoreHeadings: Record<string, IgnoredHeading[]>;
  defaults: Record<string, Json>;
}

function mapping<T>(value: Json | undefined, path: string, read: (value: Json, path: string, key: string) => T) {
  if (value === undefined) return Object.create(null) as Record<string, T>;
  if (!isObject(value)) throw invalid(path, 'must be an object');
  return Object.fromEntries(Object.entries(value).map(([key, value]) => [key, read(value, member(path, key), key)]));
}

function languageAt(value: Json | undefined, path: string): string {
  return matchAt(value, path, LANGUAGE, 'a language tag');
}

function headingAt(value: Json, path: string): DocumentHeading {
  if (typeof value === 'string') return { heading: textAt(value, path, 256) };
  const object = objectAt(value, path, ['heading', 'depth'], []);
  return {
    heading: textAt(object.heading, member(path, 'heading'), 256),
    depth: intAt(object.depth, member(path, 'depth'), 1, 6),
  };
}

function ignoredHeadingAt(value: Json, path: string): IgnoredHeading {
  if (typeof value === 'string') return headingAt(value, path);
  const object = objectAt(value, path, ['heading', 'depth'], ['allowContent']);
  if (object.allowContent !== undefined && typeof object.allowContent !== 'boolean') {
    throw invalid(member(path, 'allowContent'), 'must be true or false');
  }
  const heading = headingAt({ heading: object.heading!, depth: object.depth! }, path);
  return object.allowContent === true ? { ...heading, allowContent: true } : heading;
}

type Headings = Pick<DocumentMapping, 'sections' | 'ignoreHeadings'>;

/** The languages, and the one of them that holds the shared fields. */
function languagesAt(object: JsonObject, path: string): Pick<DocumentMapping, 'primaryLanguage' | 'languages'> {
  const primaryPath = member(path, 'primaryLanguage');
  const primaryLanguage = languageAt(object.primaryLanguage, primaryPath);
  const listPath = member(path, 'languages');
  const languages = listAt(object.languages, listPath, 1, 32).map((each, i) => languageAt(each, item(listPath, i)));
  uniqueAt(languages, listPath);
  if (!languages.includes(primaryLanguage)) throw invalid(primaryPath, 'must be listed in languages');
  return { primaryLanguage, languages };
}

/** An object whose members are model fields. */
function fieldsAt<T>(value: Json | undefined, path: string, read: (value: Json, path: string) => T) {
  return mapping(value, path, (each, at, name) => {
    matchAt(name, at, FIELD_NAME, FIELD_NAME_RULE);
    return read(each, at);
  });
}

function headingsAt(object: JsonObject, path: string, languages: readonly string[]): Headings {
  const byLanguage = <T>(value: Json | undefined, at: string, read: (value: Json, path: string) => T) =>
    mapping(value, at, (each, position, language) => {
      if (!languages.includes(language)) throw invalid(position, 'must name a configured language');
      return read(each, position);
    });
  return {
    sections: fieldsAt(object.sections, member(path, 'sections'), (value, at) => byLanguage(value, at, headingAt)),
    ignoreHeadings: byLanguage(object.ignoreHeadings, member(path, 'ignoreHeadings'), (value, at) =>
      listAt(value, at, 0, 128).map((heading, index) => ignoredHeadingAt(heading, item(at, index))),
    ),
  };
}

/** Whether one heading of a document could match both. */
const isSameHeading = (a: DocumentHeading, b: DocumentHeading): boolean =>
  a.heading === b.heading && (a.depth === undefined || b.depth === undefined || a.depth === b.depth);

function refuseOverlap({ sections, ignoreHeadings }: Headings, languages: readonly string[], path: string): void {
  for (const language of languages) {
    const mapped = Object.values(sections).flatMap((byLanguage) => byLanguage[language] ?? []);
    const headings = [...mapped, ...(ignoreHeadings[language] ?? [])];
    const isTwice = headings.some((heading, i) => headings.slice(0, i).some((other) => isSameHeading(heading, other)));
    if (isTwice) throw invalid(member(path, 'sections'), `heading selectors overlap for ${language}`);
  }
}

/** A default as written: a number the strict reader could not hold is refused, never turned into null. */
function defaultAt(value: Json, path: string): Json {
  if (typeof value === 'number' && !Number.isSafeInteger(value))
    throw invalid(path, 'numbers must be whole safe integers');
  if (value !== null && typeof value === 'object') Object.values(value).forEach((each) => defaultAt(each, path));
  return value;
}

const OPTIONAL = ['metadata', 'sections', 'ignoreHeadings', 'defaults', 'headingStyle'];

/** `from.documents` of a collection (structured-content.md §5.7). */
export function documentMappingAt(value: Json | undefined, path: string): DocumentMapping {
  const object = objectAt(value, path, ['primaryLanguage', 'languages'], OPTIONAL);
  if (object.headingStyle !== undefined && object.headingStyle !== 'atx')
    throw invalid(member(path, 'headingStyle'), 'must be "atx" when present');
  const { primaryLanguage, languages } = languagesAt(object, path);
  const metadataPath = member(path, 'metadata');
  const metadata = fieldsAt(object.metadata, metadataPath, (each, at) => textAt(each, at, 128));
  uniqueAt(Object.values(metadata), metadataPath);
  const headings = headingsAt(object, path, languages);
  refuseOverlap(headings, languages, path);
  return {
    primaryLanguage,
    languages,
    metadata,
    ...headings,
    defaults: fieldsAt(object.defaults, member(path, 'defaults'), defaultAt),
    ...(object.headingStyle === 'atx' ? { headingStyle: 'atx' as const } : {}),
  };
}
