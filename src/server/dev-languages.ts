// What `foliwake dev` says of the working pages that `languages` of site.yaml leaves out: a warning on each such
// page, where its author looks, since such a page simply has no language switcher and nothing else shows why. The
// same rule a preview and a publication go by (language-groups.ts), among the working pages that are no header or
// footer.
import { leftOutReason, placeOf, previewGroupReads } from '@foliwake/release-formats/language-groups';
import type { LanguageFolder, LanguageSettings } from '@foliwake/release-formats/language-settings';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';

import { type Diagnostic, makeDiagnostic, sortDiagnostics } from '../content/diagnostics.js';
import type { SiteResult } from '../content/index.js';
import type { PageResult } from '../content/page.js';
import type { SiteCode } from '../content/site-code.js';

export const LANGUAGE_LEFT_OUT = 'CONTENT_LANGUAGE_LEFT_OUT';

const WHY = {
  'no-lang': 'has no `lang`',
  'other-lang': 'has a `lang` of another language',
};

/** The warning of one page; null: the page is in no folder of `languages`, or its `lang` fits. */
function warningOf(settings: LanguageSettings, page: PageResult, folder: LanguageFolder): Diagnostic | null {
  const why = leftOutReason({ lang: page.lang, noindex: false }, folder);
  if (why === null) return null;
  const where = settings.at === 'end' ? `ends in ${folder.folder}` : `is in ${folder.folder}`;
  const { tag } = folder.audience;
  return makeDiagnostic({
    code: LANGUAGE_LEFT_OUT,
    file: page.file,
    message: `The page ${page.path} ${where} and ${WHY[why]}: no page in another language names it.`,
    fix: `Write \`lang: ${tag}\` in its front matter, or in a path mapping rule of the source.`,
  });
}

/** The warnings of the working pages that are left out; none without `languages` in site.yaml. */
export function leftOutWarnings(code: SiteCode, pages: readonly PageResult[]): Diagnostic[] {
  const settings = code.languages;
  if (settings === undefined) return [];
  const entryOf = ({ path, lang, fields }: PageResult) => [path ?? '', { metadata: { lang, fields } }];
  const entries = Object.fromEntries(pages.map(entryOf));
  const reads = previewGroupReads(entries, fragmentPaths(code.chrome, entries));
  return pages.flatMap((page) => {
    const place = page.path === null || reads.page(page.path) === null ? null : placeOf(settings, page.path);
    const warning = place === null ? null : warningOf(settings, page, place.folder);
    return warning === null ? [] : [warning];
  });
}

/** The built site with these warnings among its problems, in their order. */
export function withLeftOutWarnings(site: SiteResult, code: SiteCode): SiteResult {
  const warnings = leftOutWarnings(code, site.pages);
  return warnings.length === 0 ? site : { ...site, diagnostics: sortDiagnostics([...site.diagnostics, ...warnings]) };
}
