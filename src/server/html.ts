// HTML produced by the local server itself: the page shell (contract §9) and
// the diagnostics pages. Every author-controlled value is escaped here.

import type { Diagnostic } from '../content/diagnostics.js';
import type { PageResult } from '../content/page.js';
import { escapeHtml } from '@foliwake/release-formats/html';

import { SHELL_LANG } from '@foliwake/release-formats/constants';
import { importMapScript } from '@foliwake/release-formats/import-map';
import { pageFieldMetaTags } from '@foliwake/release-formats/release-page';
import { siteHeadTags, socialTags } from '@foliwake/release-formats/head-tags';
import type { SiteHead } from '@foliwake/release-formats/site-head';
import { type CounterpartFact, translationsScript } from '@foliwake/release-formats/translations';
import { type ChromeHtml, chromeAfterMain, chromeBeforeMain } from '@foliwake/release-formats/site-chrome';


export { escapeHtml };

// Local shell: code base is `/`, environment is `local`; the import map maps
// `@foliwake/block-kit` to /_foliwake/block-kit.js, which the dev server serves. `componentCss` names
// the components whose stylesheet is linked after the global one (see
// shellStylesheets in src/shared/descriptor.ts); the loader reuses those links.
// `template` is the page's template (pageTemplate in release-formats/templates.ts),
// placed as composeReleasePage places it.
/** What of a page the local shell renders. */
export type ShellPage = Pick<PageResult, 'title' | 'description' | 'body'> &
  Partial<Pick<PageResult, 'fields' | 'image'>>;

// `devBanner` (dev server HTML, already escaped) is placed before <main>, so
// the content inside <main> is exactly the page body; local Markdown pages
// have none. `headFields` (site.yaml `head.fields`): the page fields named in
// <head> after the description, as composeReleasePage names them. `chrome`: the site's header and footer
// fragments (site.yaml `chrome`), around <main> as composeReleasePage places them. `head`: site.yaml head
// settings, written as composeReleasePage writes them for a page without a public address (no og:url, og:image).
// `translations`: the other languages of the page for the site's own code, as composeReleasePage writes them.
export interface PageShellOptions {
  page: ShellPage;
  lang?: string;
  htmlContract: number;
  devBanner?: string;
  componentCss?: readonly string[];
  template?: { name: string; css: boolean; js: boolean } | null;
  headFields?: readonly string[];
  chrome?: ChromeHtml | null;
  head?: SiteHead | null;
  translations?: readonly CounterpartFact[];
}

// The icons, theme colour and social preview of a local page: its code base is `/`, it has no public address.
function localHeadTags(page: ShellPage, head: SiteHead | null | undefined): string {
  const social = { title: page.title, description: page.description ?? null, image: page.image };
  const place = { codeBase: '/', assetPrefix: '', canonicalUrl: null };
  const tags = [...siteHeadTags(head, '/'), ...socialTags(head, social, place)];
  return tags.map((tag) => `\n  ${tag}`).join('');
}

export function renderPageShell(options: PageShellOptions): string {
  const { page, lang = SHELL_LANG, htmlContract, devBanner = '', componentCss = [], template = null } = options;
  const { headFields = [], chrome = null, head = null } = options;
  const templateBase = template ? `/templates/${template.name}/${template.name}` : '';
  const templateAttribute = template ? ` data-template="${escapeHtml(template.name)}"` : '';
  const templateStyle = template?.css ? `\n  <link rel="stylesheet" href="${escapeHtml(`${templateBase}.css`)}" data-template-css>` : '';
  const templateScript = template?.js ? `\n  <script type="module" src="${escapeHtml(`${templateBase}.js`)}"></script>` : '';
  const componentStyles = componentCss.map((name) => `\n  <link rel="stylesheet" href="${escapeHtml(`/components/${name}/${name}.css`)}" data-component-css="${escapeHtml(name)}">`).join('');
  const description =
    page.description == null
      ? ''
      : `\n  <meta name="description" content="${escapeHtml(page.description)}">`;
  const pageFields = pageFieldMetaTags(page.fields, headFields).map((tag) => `\n  ${tag}`).join('');
  const headTags = localHeadTags(page, head) + translationsScript(options.translations ?? [], '  ');
  return `<!doctype html>
<html lang="${escapeHtml(lang)}" data-env="local" data-html-contract="${htmlContract}"${templateAttribute}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${importMapScript('/')}
  <title>${escapeHtml(page.title)}</title>${description}${pageFields}${headTags}
  <link rel="stylesheet" href="/styles/styles.css">${templateStyle}${componentStyles}
  <script type="module" src="/scripts/components.js"></script>${templateScript}
</head>
<body>${devBanner ? `\n${devBanner}` : ''}
${chromeBeforeMain(chrome, '  ')}  <main>
${page.body}
  </main>
${chromeAfterMain(chrome, '  ')}</body>
</html>
`;
}

const DIAGNOSTICS_STYLE = `
  body { font: 15px/1.5 system-ui, sans-serif; margin: 2rem auto; max-width: 60rem; padding: 0 1rem; color: #1b1b1b; }
  h1 { font-size: 1.4rem; }
  ol { padding-left: 1.2rem; }
  li { margin: 0 0 1rem; padding: .6rem .8rem; border-left: 4px solid #b00020; background: #fff5f5; }
  li.warning { border-color: #a15c00; background: #fffaf0; }
  code { font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .where { font-weight: 600; }
  .fix { margin-top: .3rem; }
  .muted { color: #555; }
`;

function renderDiagnosticItem(d: Diagnostic): string {
  const where = `${d.file}:${d.line}:${d.column}`;
  const scope = [d.component, d.field].filter((v) => v != null).join(' ');
  return `    <li class="${escapeHtml(d.severity)}">
      <div><code class="where">${escapeHtml(where)}</code> <strong>${escapeHtml(d.severity)}</strong> <code>${escapeHtml(d.code)}</code>${scope ? ` <code>${escapeHtml(scope)}</code>` : ''}</div>
      <div>${escapeHtml(d.message)}</div>${d.fix ? `\n      <div class="fix">Fix: ${escapeHtml(d.fix)}</div>` : ''}
    </li>`;
}

export function renderDiagnosticsPage({ title, intro, diagnostics }: { title: string; intro: string; diagnostics: readonly Diagnostic[] | null }): string {
  let items = '';
  if (diagnostics) {
    items = diagnostics.length
      ? `  <ol>\n${diagnostics.map(renderDiagnosticItem).join('\n')}\n  </ol>`
      : '  <p>No diagnostics.</p>';
  }
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>${DIAGNOSTICS_STYLE}</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <p class="muted">${escapeHtml(intro)} Fix the source file and refresh. All diagnostics: <a href="/_dev/diagnostics">/_dev/diagnostics</a>.</p>
${items}
</body>
</html>
`;
}

export function renderNotFoundPage(pathname: string): string {
  return renderDiagnosticsPage({
    title: 'Not found',
    intro: `No valid page has the path ${pathname}. A page whose front matter has errors may be listed in the diagnostics.`,
    diagnostics: null,
  });
}
