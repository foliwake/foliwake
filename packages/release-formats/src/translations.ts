// The other languages of a page, as data for the site's own code: one element in <head>,
//
//   <script type="application/json" data-foliwake="translations">[{"lang":"en","path":"/prices"},…]</script>
//
// with every language of the page, itself too (language-groups.ts `readerFacts`), only on a page that has a
// counterpart. A site's language switcher reads it; the engine makes none. The type is no script type, so a browser
// runs nothing and a Content-Security-Policy has nothing to allow: the element is a data block, read with
// `JSON.parse(element.textContent)`. Paths, never addresses: the same on live, on a preview and in `foliwake dev`.
import type { CounterpartFact } from './language-groups.js';

export type { CounterpartFact };

/** The attribute value that names the element: `script[data-foliwake="translations"]`. */
export const TRANSLATIONS_DATA = 'translations';

/** The facts as the text of the element: JSON in which no `<` is left, so nothing in it can end the element. */
export function translationsText(facts: readonly CounterpartFact[]): string {
  const plain = facts.map(({ lang, path }) => ({ lang, path }));
  return JSON.stringify(plain).replaceAll('<', '\\u003c');
}

const isFact = (value: unknown): value is CounterpartFact => {
  const { lang, path } = (value ?? {}) as Record<string, unknown>;
  return typeof lang === 'string' && typeof path === 'string';
};

/** The facts in the text of such an element of another page; none when it is not a list of them. */
export function parseTranslations(text: string): CounterpartFact[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) && parsed.every(isFact) ? parsed.map(({ lang, path }) => ({ lang, path })) : [];
  } catch {
    return [];
  }
}

/** The element on a line of its own, as <head> takes it; '' for a page without counterparts. */
export function translationsScript(facts: readonly CounterpartFact[], indent = ''): string {
  if (facts.length === 0) return '';
  const open = `<script type="application/json" data-foliwake="${TRANSLATIONS_DATA}">`;
  return `\n${indent}${open}${translationsText(facts)}</script>`;
}
