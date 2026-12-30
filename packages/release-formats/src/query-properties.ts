// The properties an index of query.yaml may list: their names, their limit and how the list is read.
import { PAGE_FIELD_NAME_MAX_LENGTH, PAGE_FIELD_NAME_PATTERN } from './constants.js';
import type { Field, Report } from './query.js';
import { describeNode, isScalar, isSeq } from './yaml.js';

/** Built-in row properties; `path` is always the first column and never declared. */
export const QUERY_PROPERTIES = ['id', 'title', 'description', 'lang'] as const;
export type QueryProperty = (typeof QUERY_PROPERTIES)[number];

// Front matter keys that are neither built-in properties nor page fields: an index cannot list them.
const NOT_PROPERTIES: readonly string[] = ['path', 'template', 'authoring'];

/** Whether `property` is a built-in property. One that is neither built-in nor computed reads a page field. */
export function isBuiltInProperty(property: string): property is QueryProperty {
  const builtIn: readonly string[] = QUERY_PROPERTIES;
  return builtIn.includes(property);
}

/**
 * Computed row properties: values the engine works out for a page, not text the author wrote. Their names have a
 * dot, which no page field name has. `image.src` is the URL of the page image (`entry.metadata.image`), and
 * `image.srcset` its candidates for `<img srcset>` (`entry.metadata.image_srcset`).
 */
export const QUERY_COMPUTED_PROPERTIES = ['image.src', 'image.srcset'] as const;
export type QueryComputedProperty = (typeof QUERY_COMPUTED_PROPERTIES)[number];

/** Whether `property` is a computed property. */
export function isComputedProperty(property: string): property is QueryComputedProperty {
  const computed: readonly string[] = QUERY_COMPUTED_PROPERTIES;
  return computed.includes(property);
}

/** The most properties one index may list. */
export const QUERY_PROPERTIES_LIMIT = 20;

// A declared property: a built-in property, a computed property or the name of a page field.
const isPropertyName = (name: string): boolean => isComputedProperty(name) || isPageFieldName(name);
const isPageFieldName = (name: string): boolean =>
  name.length <= PAGE_FIELD_NAME_MAX_LENGTH && PAGE_FIELD_NAME_PATTERN.test(name);
const PROPERTY_RULE =
  `use a built-in property (${QUERY_PROPERTIES.join(', ')}), ` +
  `a computed property (${QUERY_COMPUTED_PROPERTIES.join(', ')}) or a page field name ` +
  `(a lower-case letter, then lower-case letters, digits and _, at most ${PAGE_FIELD_NAME_MAX_LENGTH} characters)`;

/** The declared `properties` of an index, or null when they were reported. */
export function readProperties(found: Field | undefined, owner: unknown, field: string, at: Report): string[] | null {
  if (!found) {
    const kinds =
      `built-in properties (${QUERY_PROPERTIES.join(', ')}), ` +
      `computed properties (${QUERY_COMPUTED_PROPERTIES.join(', ')}) and page field names`;
    at(owner, field, `\`properties\` is required: a list of ${kinds}; \`path\` is always included`);
    return null;
  }
  if (!isSeq(found.value)) {
    at(found.value ?? found.key, field, `\`properties\` must be a list, found ${describeNode(found.value)}`);
    return null;
  }
  if (found.value.items.length > QUERY_PROPERTIES_LIMIT) {
    at(
      found.value,
      field,
      `${found.value.items.length} properties are listed; at most ${QUERY_PROPERTIES_LIMIT} are allowed`,
    );
    return null;
  }
  const properties: string[] = [];
  let ok = true;
  found.value.items.forEach((item, i) => {
    const value = isScalar(item) ? item.value : undefined;
    if (value === 'path') {
      at(item, `${field}[${i}]`, '`path` is always the first column; do not declare it');
      ok = false;
    } else if (typeof value !== 'string' || !isPropertyName(value)) {
      const name = JSON.stringify(typeof value === 'string' ? value : describeNode(item));
      at(item, `${field}[${i}]`, `property ${name} is not a property name; ${PROPERTY_RULE}`);
      ok = false;
    } else if (NOT_PROPERTIES.includes(value)) {
      at(item, `${field}[${i}]`, `"${value}" is a front matter key the index cannot list; ${PROPERTY_RULE}`);
      ok = false;
    } else if (properties.includes(value)) {
      at(item, `${field}[${i}]`, `property "${value}" is listed twice`);
      ok = false;
    } else properties.push(value);
  });
  return ok ? properties : null;
}
