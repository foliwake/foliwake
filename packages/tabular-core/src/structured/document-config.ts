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

export function documentMappingAt(value: Json | undefined, path: string): DocumentMapping {
  const object = objectAt(
    value,
    path,
    ['primaryLanguage', 'languages'],
    ['metadata', 'sections', 'ignoreHeadings', 'defaults', 'headingStyle'],
  );
  if (object.headingStyle !== undefined && object.headingStyle !== 'atx') {
    throw invalid(member(path, 'headingStyle'), 'must be "atx" when present');
  }
  const primaryLanguage = languageAt(object.primaryLanguage, member(path, 'primaryLanguage'));
  const listPath = member(path, 'languages');
  const languages = listAt(object.languages, listPath, 1, 32).map((each, i) => languageAt(each, item(listPath, i)));
  uniqueAt(languages, listPath);
  if (!languages.includes(primaryLanguage))
    throw invalid(member(path, 'primaryLanguage'), 'must be listed in languages');

  function fields<T>(key: string, read: (value: Json, path: string) => T) {
    return mapping(object[key], member(path, key), (value, at, name) => {
      matchAt(name, at, FIELD_NAME, FIELD_NAME_RULE);
      return read(value, at);
    });
  }
  const locale = (key: string, at: string) => {
    if (!languages.includes(key)) throw invalid(at, 'must name a configured language');
  };
  const metadata = fields('metadata', (value, at) => textAt(value, at, 128));
  uniqueAt(Object.values(metadata), member(path, 'metadata'));
  const sections = fields('sections', (value, at) =>
    mapping(value, at, (heading, position, language) => {
      locale(language, position);
      return headingAt(heading, position);
    }),
  );
  const ignoreHeadings = mapping(object.ignoreHeadings, member(path, 'ignoreHeadings'), (value, at, language) => {
    locale(language, at);
    return listAt(value, at, 0, 128).map((heading, index) => ignoredHeadingAt(heading, item(at, index)));
  });
  const defaults: JsonObject = fields('defaults', (value, at) => {
    // Configuration numbers come through the strict JSON reader; do not silently turn a rejected number into null.
    function check(each: Json): void {
      if (typeof each === 'number' && !Number.isSafeInteger(each))
        throw invalid(at, 'numbers must be whole safe integers');
      if (each !== null && typeof each === 'object') for (const child of Object.values(each)) check(child);
    }
    check(value);
    return value;
  });
  for (const language of languages) {
    const at = member(path, 'sections');
    const mapped = Object.values(sections).flatMap((byLanguage) =>
      byLanguage[language] ? [byLanguage[language]!] : [],
    );
    const headings = [...mapped, ...(ignoreHeadings[language] ?? [])];
    for (const [index, heading] of headings.entries()) {
      if (
        headings
          .slice(0, index)
          .some(
            (other) =>
              heading.heading === other.heading &&
              (heading.depth === undefined || other.depth === undefined || heading.depth === other.depth),
          )
      ) {
        throw invalid(at, `heading selectors overlap for ${language}`);
      }
    }
  }
  return {
    primaryLanguage,
    languages,
    metadata,
    sections,
    ignoreHeadings,
    defaults,
    ...(object.headingStyle === 'atx' ? { headingStyle: 'atx' as const } : {}),
  };
}
