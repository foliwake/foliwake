// What `code prepare` says of a `sitemap` line that will show nothing, as far as the code and the site's settings tell
// it: whether a page may be listed is known only at a release.
import { ACCESS_FILE } from '@foliwake/release-formats/access';
import { accessRulesOf, sitemapClosedProblem } from '@foliwake/release-formats/advertised';
import { SITE_FILE, type SiteConfig, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { sitemapRoutes } from '@foliwake/release-formats/sitemap-files';

import type { Diagnostic } from '../content/diagnostics.js';
import { digestBytes } from '../shared/canonical.js';

function closedBy(files: ReadonlyMap<string, Buffer>, target: string, closedWithoutRules: boolean): string | null {
  const bytes = files.get(ACCESS_FILE);
  const access = bytes === undefined ? accessRulesOf(null, null) : accessRulesOf(digestBytes(bytes), bytes);
  return sitemapClosedProblem(sitemapRoutes(target, 1), { access, closedWithoutRules });
}

const warning = (message: string, fix: string): Diagnostic => ({
  code: 'SITEMAP_NOT_SHOWN',
  severity: 'warning',
  file: SITE_FILE,
  line: 1,
  column: 1,
  component: null,
  field: 'sitemap',
  message: `${SITE_FILE} asks for a sitemap, and there will be none: ${message}.`,
  fix,
});

type AskedSettings = Pick<SiteConfig, 'sitemap' | 'languages'>;

/** The `sitemap` and `languages` lines of captured code, as `CompilationCode.rememberSettings` takes them. */
export function sitemapSettingOf(files: ReadonlyMap<string, Buffer>): AskedSettings {
  const bytes = files.get(SITE_FILE);
  const { sitemap, languages } = (bytes === undefined ? undefined : parseSiteConfig(bytes).config) ?? {};
  return { ...(sitemap ? { sitemap } : {}), ...(languages ? { languages } : {}) };
}

export function sitemapWarnings(
  files: ReadonlyMap<string, Buffer>,
  liveOrigin: string | null,
  closedWithoutRules: boolean,
): Diagnostic[] {
  const { sitemap: setting } = sitemapSettingOf(files);
  if (setting === undefined) return [];
  if (liveOrigin === null) {
    const fix = 'Set "liveUrl" of the site to its public address, such as "https://www.example.com".';
    return [warning('the site has no live address', fix)];
  }
  const closed = closedBy(files, setting.target, closedWithoutRules);
  if (closed === null) return [];
  return [warning(closed, `Open the pages in ${ACCESS_FILE}, and let no deny match the sitemap; or remove the line.`)];
}
