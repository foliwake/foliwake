// Builds a page's Foliwake Markdown document line by line, with the location map that ties line ranges
// to their origin in Drupal (element origins), and the front matter of a page.
import type { LocationMap, Origin } from 'foliwake/plugin-api';

import type { Language } from './settings.js';

export type Composer = {
  add(text: string, origin: Origin | null): void;
  blank(): void;
  done(): { markdown: Uint8Array; locations: LocationMap };
};

/** Builds a document line by line with a location map. */
export function composer(): Composer {
  const lines: string[] = [];
  const ranges: Array<{ fromLine: number; toLine: number; origin: Origin }> = [];
  return {
    add(text, origin) {
      const from = lines.length + 1;
      lines.push(...text.split('\n'));
      if (origin) ranges.push({ fromLine: from, toLine: lines.length, origin });
    },
    blank() {
      lines.push('');
    },
    done() {
      return { markdown: new TextEncoder().encode(`${lines.join('\n')}\n`), locations: { kind: 'ranges', ranges } };
    },
  };
}

/** Front matter lines. */
export function frontMatter(
  pageId: string,
  path: string,
  title: string,
  description: string | null,
  lang: Language,
): string {
  return [
    '---',
    `id: ${pageId}`,
    `path: ${path}`,
    `title: ${JSON.stringify(title)}`,
    ...(description ? [`description: ${JSON.stringify(description)}`] : []),
    `lang: ${lang.langcode}`,
    '---',
  ].join('\n');
}
