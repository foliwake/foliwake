// HTML of a site block as trees: one element, and children on lines of their own.
import type { Element, ElementContent } from 'hast';

export function elementOf(tagName: string, properties: Element['properties'], children: ElementContent[]): Element {
  return { type: 'element', tagName, properties, children };
}

/** Block children separated by newlines, like mdast-util-to-hast does. */
export function onLines(children: readonly ElementContent[]): ElementContent[] {
  const out: ElementContent[] = [{ type: 'text', value: '\n' }];
  for (const child of children) out.push(child, { type: 'text', value: '\n' });
  return out;
}
