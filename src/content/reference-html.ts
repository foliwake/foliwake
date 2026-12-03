// The HTML of an inline reference (content-components.md §3.7), and the site sanitizer's
// allowances for it. Attribute order is fixed: class, data-ref, then the rest.

import type { Element, ElementContent, Properties } from 'hast';
import type { Options as SanitizeSchema } from 'rehype-sanitize';
import { DATA_REF_PATTERN, type ReferenceNode } from './reference-resolve.js';

/** The hast of a reference node; `children` renders the link text of `[text](kind:value)`. */
export function referenceHast(node: ReferenceNode, children: () => ElementContent[]): Element {
  const { data } = node;
  if (data.render === 'image') {
    const properties: Properties = {
      className: ['ref', `ref-${data.kind}`],
      dataRef: data.ref,
      src: data.src,
      alt: data.alt,
      title: node.value.slice(data.kind.length + 1), // the value without `kind:`
    };
    if (data.width !== undefined) properties.width = data.width;
    if (data.height !== undefined) properties.height = data.height;
    return element('img', properties, []);
  }
  if (data.render === 'term') {
    const properties: Properties = { className: ['ref', `ref-${data.kind}`], dataRef: data.ref };
    if (data.href !== null) properties.href = data.href;
    if (data.title !== null) properties.title = data.title;
    const content = data.text === null ? children() : [{ type: 'text' as const, value: data.text }];
    return element(data.href === null ? 'span' : 'a', properties, content);
  }
  // Unknown: the value stays visible, marked; a reference that matched no value rule has no data-ref.
  const properties: Properties = { className: ['ref-unknown'] };
  if (data.ref !== null) properties.dataRef = data.ref;
  if (data.form === 'link') return element('span', properties, children());
  return element('code', properties, [{ type: 'text', value: node.value }]);
}

function element(tagName: string, properties: Properties, children: ElementContent[]): Element {
  return { type: 'element', tagName, properties, children };
}

type AttributeRules = NonNullable<SanitizeSchema['attributes']>;
type Rule = AttributeRules[string][number];

function propertyOf(rule: Rule): unknown {
  return Array.isArray(rule) ? rule[0] : rule;
}

// Merges `extra` into one tag's rules: a property already allowed with a value list gets the extra
// values on the same entry (the sanitizer reads only the first entry of a property).
function merged(rules: readonly Rule[] | undefined, extra: readonly Rule[]): Rule[] {
  const out: Rule[] = [...(rules ?? [])];
  for (const rule of extra) {
    const index = out.findIndex((existing) => propertyOf(existing) === propertyOf(rule));
    if (index === -1) {
      out.push(rule);
      continue;
    }
    const existing = out[index];
    if (!Array.isArray(existing) || !Array.isArray(rule)) continue;
    out[index] = [...(existing as unknown[]), ...rule.slice(1)] as Rule;
  }
  return out;
}

/** The site schema's attributes plus what references of `kinds` emit; nothing is added without kinds. */
export function withReferenceAllowances(attributes: AttributeRules, kinds: readonly string[]): AttributeRules {
  if (kinds.length === 0) return attributes;
  const classes = ['ref', ...kinds.map((kind) => `ref-${kind}`)];
  const dataRef: Rule = ['dataRef', DATA_REF_PATTERN];
  return {
    ...attributes,
    img: merged(attributes.img, [['className', ...classes], dataRef, 'title']),
    a: merged(attributes.a, [['className', ...classes], dataRef]),
    span: merged(attributes.span, [['className', ...classes, 'ref-unknown'], dataRef, 'title']),
    code: merged(attributes.code, [['className', 'ref-unknown'], dataRef]),
  };
}
