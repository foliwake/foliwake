// The HTML document of an author's view: the page body inside the live code's page shell, as preview shows
// a page (composeReleasePage, `/code/<cd>/` on the same preview host), with the view's banner and meta tags
// (`noindex`, which document, revision and code it shows). A page that could not be compiled shows its
// problems and the Markdown the document became, so the author sees what to fix.
import { escapeHtml } from '@foliwake/release-formats/html';
import { composeReleasePage } from '@foliwake/release-formats/release-page';

import type { PageResult } from '../../content/page.js';
import type { ContentEntry } from '../../publish/records.js';
import type { ViewCode } from './live-code.js';
import { type BannerFacts, problemsScript, viewBanner } from './banner.js';

export interface ViewPageFacts extends BannerFacts {
  site: string;
  document: string;
  pageId: string;
}

/** The meta tags a view adds to <head> (read by the browser extension). */
function metaTags(facts: ViewPageFacts): string {
  const view = `document=${facts.document}; revision=${facts.revision}; code=${facts.code}`;
  return [
    '<meta name="robots" content="noindex, nofollow">',
    `<meta name="foliwake:site" content="${escapeHtml(facts.site)}">`,
    `<meta name="foliwake:page" content="${escapeHtml(facts.pageId)}">`,
    `<meta name="foliwake:view" content="${escapeHtml(view)}">`,
  ].join('\n');
}

/** Banner after <body>, meta tags after the charset: the body inside <main> stays as compiled. */
function decorate(document: string, facts: ViewPageFacts): string {
  const head = document.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n${metaTags(facts)}`);
  return head.replace('<body>\n', `<body>\n${viewBanner(facts)}\n${problemsScript(facts.diagnostics)}\n`);
}

/** The entry composeReleasePage needs, from the compiled page (no stored body: the digest is unused). */
function entryOf(page: PageResult, pageId: string): ContentEntry {
  const metadata = {
    title: page.title,
    description: page.description ?? null,
    components: [...page.components],
    ...(page.lang ? { lang: page.lang } : {}),
    ...(page.template ? { template: page.template } : {}),
    ...(page.fields ? { fields: page.fields } : {}),
    ...(page.image ? { image: page.image } : {}),
  };
  return { page_id: pageId, body: 'sha256:view' as ContentEntry['body'], metadata, media: [], source_digest: 'sha256:view' as ContentEntry['body'] };
}

/** The view of a compiled page. */
export function renderedView(page: PageResult & { body: string }, code: ViewCode, facts: ViewPageFacts): string {
  const { artifact } = code;
  const document = composeReleasePage({
    entry: entryOf(page, facts.pageId),
    codeBase: `/code/${code.id}/`,
    shell: artifact.shell,
    htmlContract: artifact.record.html_contract,
    body: Buffer.from(page.body, 'utf8'),
    env: 'preview',
    descriptor: page.components.length > 0 ? artifact.descriptor : null,
    templates: page.template ? artifact.templates : null,
  });
  return decorate(document, facts);
}

/** The view of a page that could not be compiled: its problems and its Markdown. */
export function problemView(markdown: string | null, facts: ViewPageFacts): string {
  const shown = markdown === null ? '' : `<h2>The Markdown of the document</h2>\n<pre style="white-space:pre-wrap">${escapeHtml(markdown)}</pre>`;
  const title = escapeHtml(facts.title ?? 'Author view');
  const body = `<main>\n<h1>${title}</h1>\n<p>This document cannot be shown as a page yet; the problems are listed above.</p>\n${shown}\n</main>`;
  const document = `<!doctype html>\n<html lang="en" data-env="preview">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
  return decorate(document, facts);
}
