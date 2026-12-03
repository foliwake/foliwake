// The page's heading outline checks (moved unchanged out of content/page.ts): exactly one `#`,
// and no skipped levels. A fragment page (page field `fragment`: the site's header or footer, site-chrome.ts)
// is placed inside other pages, so it has no outline of its own and none of these rules apply to it.
import type { SourcePosition } from '@foliwake/release-formats/yaml';

export type HeadingMark = { level: number; line: number; column: number };
type Report = (code: string, position: SourcePosition, message: string, fix?: string | null) => unknown;

/** The values of the page field `fragment`: where the page is placed in other pages. */
export const FRAGMENT_KINDS = ['header', 'footer'];

/** Whether the page is a fragment; a `fragment` field with another value is reported. */
export function isFragmentField(fields: Readonly<Record<string, unknown>> | undefined, report: Report): boolean {
  if (fields === undefined || !Object.hasOwn(fields, 'fragment')) return false;
  if (FRAGMENT_KINDS.includes(fields.fragment as string)) return true;
  report(
    'CONTENT_FRONT_MATTER_FIELD_TYPE',
    { line: 1, column: 1 },
    `Front matter field "fragment" must be header or footer, found ${JSON.stringify(fields.fragment)}.`,
    'Write `fragment: header` on a header page, `fragment: footer` on a footer page; remove it on other pages.',
  );
  return false;
}

export function checkHeadings(headings: HeadingMark[], report: Report): void {
  headings.sort((a, b) => a.line - b.line || a.column - b.column);
  const h1s = headings.filter((heading) => heading.level === 1);
  if (h1s.length === 0) {
    report('CONTENT_H1_COUNT', { line: 1, column: 1 }, 'The page has no `#` heading; it needs exactly one.', 'Add one `# Page heading` line.');
  } else if (h1s.length > 1) {
    report(
      'CONTENT_H1_COUNT',
      { line: h1s[1].line, column: h1s[1].column },
      `The page has ${h1s.length} \`#\` headings; it needs exactly one.`,
      'Change the extra `#` headings to `##`.',
    );
  }
  let previous = 0;
  for (const heading of headings) {
    if (previous === 0 && heading.level !== 1) {
      report(
        'CONTENT_HEADING_SKIP',
        { line: heading.line, column: heading.column },
        `The first heading is h${heading.level}; the page should start with its \`#\` heading.`,
        'Move the `#` heading before this one.',
      );
    } else if (previous !== 0 && heading.level > previous + 1) {
      report(
        'CONTENT_HEADING_SKIP',
        { line: heading.line, column: heading.column },
        `Heading level jumps from h${previous} to h${heading.level}.`,
        `Use h${previous + 1} here, or add the missing level.`,
      );
    }
    previous = heading.level;
  }
}
