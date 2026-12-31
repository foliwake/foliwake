// The HTML document of one release page, shared by the origin, the history view and integration review.
import type { Channel, ContentEntry } from '@foliwake/versioned-repository/foliwake-records';

import { type ComponentDescriptor, shellStylesheets } from './descriptor.js';
import { siteHeadTags, socialTags } from './head-tags.js';
import { escapeHtml } from './html.js';
import { importMapScript } from './import-map.js';
import { type CounterpartFact, translationsScript } from './translations.js';
import type { ShellRecord } from './shell.js';
import { type ChromeHtml, chromeAfterMain, chromeBeforeMain } from './site-chrome.js';
import { pageTemplate } from './templates.js';

// compose/2: the shell also links the stylesheets of the components a page uses.
// compose/3: the shell also applies the page's template (attribute, stylesheet, script).
// compose/4: the shell maps the bare specifier `@foliwake/block-kit` to the release's block-kit (import map).
// compose/5: a shell with `chrome` puts the site's header and footer fragments around <main> (site-chrome.ts).
export const COMPOSE_VERSION = 'compose/5';

/** What a page's template adds to the document: all empty for a page without one. */
function templateMarkup(name: unknown, registry: unknown, codeBase: string): { attribute: string; stylesheet: string; script: string } {
  const template = pageTemplate(name, registry);
  if (template === null) return { attribute: '', stylesheet: '', script: '' };
  const base = `${codeBase}templates/${template.name}/${template.name}`;
  return {
    attribute: ` data-template="${escapeHtml(template.name)}"`,
    stylesheet: template.css ? `\n<link rel="stylesheet" href="${escapeHtml(`${base}.css`)}" data-template-css>` : '',
    script: template.js ? `\n<script type="module" src="${escapeHtml(`${base}.js`)}"></script>` : '',
  };
}

const BODY_START = '<body>\n';

/**
 * A composed document with `html` (a banner or a toolbar outside the page's landmarks) as the first thing in
 * <body>, before <header> and <main>. Throws when the document has no `<body>` line: nothing is dropped.
 */
export function insertAfterBodyStart(document: string, html: string): string {
  const at = document.indexOf(BODY_START);
  if (at < 0) throw new Error('Generator bug: the composed document has no <body> line');
  const end = at + BODY_START.length;
  return `${document.slice(0, end)}${html}\n${document.slice(end)}`;
}

/** The `name` of a page field's <meta> in <head>: `foliwake:field:<field name>`. */
export const PAGE_FIELD_META_PREFIX = 'foliwake:field:';

type PageFieldValues = Readonly<Record<string, string | readonly string[]>>;

/** The texts of one page field: a text alone, a list item by item; none when the page lacks the field. */
function pageFieldTexts(fields: PageFieldValues, name: string): string[] {
  if (!Object.hasOwn(fields, name)) return [];
  const value = fields[name];
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * The <meta> tags of the page fields `names` lists (site.yaml `head.fields`), in that order: one tag per
 * text, so a list gives one tag per item, in list order. A field the page does not have gives none.
 */
export function pageFieldMetaTags(fields: PageFieldValues | undefined, names: readonly string[] | undefined): string[] {
  if (fields === undefined || names === undefined) return [];
  return names.flatMap((name) =>
    pageFieldTexts(fields, name).map(
      (text) => `<meta name="${escapeHtml(PAGE_FIELD_META_PREFIX + name)}" content="${escapeHtml(text)}">`,
    ),
  );
}

/** One `hreflang` link of a page: a tag, or `x-default`, and the absolute address it names. */
export interface Alternate {
  hreflang: string;
  href: string;
}

const alternateLink = ({ hreflang, href }: Alternate): string =>
  `\n<link rel="alternate" hreflang="${escapeHtml(hreflang)}" href="${escapeHtml(href)}">`;

/**
 * The canonical link of a page at `canonicalUrl` (null: none), and, when the page has an authored
 * language, its own hreflang alternate. `alternates`: the set of a page that is one of several languages
 * (language-groups.ts), itself among them; it takes the place of the page's own link.
 */
function seoLinks(canonicalUrl: string | null, entry: ContentEntry, alternates: readonly Alternate[]): string {
  if (canonicalUrl === null) return '';
  const lang = entry.metadata.lang;
  const own = typeof lang === 'string' && lang !== '' ? [{ hreflang: lang, href: canonicalUrl }] : [];
  const links = (alternates.length > 0 ? alternates : own).map(alternateLink);
  return `\n<link rel="canonical" href="${escapeHtml(canonicalUrl)}">${links.join('')}`;
}

/**
 * The marker a page's ETag validator gets when its head has the site head settings or a page image, so an
 * engine that composes them never shares a validator with one that does not. Nothing for any other page.
 */
export function headValidator(shell: ShellRecord, entry: ContentEntry): { head?: string } {
  return shell.head !== undefined || entry.metadata.image !== undefined ? { head: 'head/1' } : {};
}

type HeadPlace = { codeBase: string; assetPrefix: string; canonicalUrl: string | null };

/** The icons, theme colour and social preview of a page (head-tags.ts); '' for a page with neither. */
function headSettingTags(shell: ShellRecord, entry: ContentEntry, place: HeadPlace): string {
  const { title, description, image } = entry.metadata;
  const page = { title: title ?? null, description: description ?? null, image };
  const tags = [...siteHeadTags(shell.head, place.codeBase), ...socialTags(shell.head, page, place)];
  return tags.map((tag) => `\n${tag}`).join('');
}

/**
 * The HTML document of one release page: the stored body inside the code
 * release's page shell (title/description per the shell's metadata fields,
 * its stylesheets and module scripts under `codeBase`). Shared by the origin
 * listeners (`codeBase` = `/code/<cd>/`), the history view and the integration
 * review route, which mounts a fixed release under its own prefix.
 *
 * `descriptor` is the code release's component descriptor (null: none read).
 * After the shell stylesheets, the page links the stylesheet of each component
 * it uses that the descriptor declares with "css": true, so blocks are styled
 * at first paint; the loader reuses these links (data-component-css).
 *
 * The import map (import-map.ts) comes first in <head>, before any module script:
 * blocks import the release's block-kit as `@foliwake/block-kit`.
 *
 * `templates` is the code release's template registry (null: none read). A page whose
 * template it declares gets data-template on <html>, the template stylesheet between
 * the shell's and the components', and the template script after the shell's.
 *
 * `canonicalUrl` (live only: the site's public address and the page path) adds the canonical link
 * after the description; without it the document is as compose/4 made it.
 *
 * A shell with `page_fields` (site.yaml `head.fields`) adds a <meta> per page field text after the
 * description (pageFieldMetaTags); a shell without them composes exactly as before.
 *
 * `chrome` is the page's header and footer fragment HTML (site-chrome.ts readPageChrome), given only for a
 * shell with `chrome`: <header> before <main> and <footer> after it, each only when its fragment exists.
 * Without it the document is exactly as compose/4 made it.
 *
 * A shell with `head` (site.yaml head settings) or an entry with `image` adds the icon links, theme colour
 * and social preview after the canonical link (headSettingTags); `assetPrefix` places the page image's URL.
 * Without them the document is exactly as before.
 *
 * `translations`: the other languages of the page for the site's own code (translations.ts), after the links for
 * search engines. A page without counterparts has no such element.
 */
export function composeReleasePage({
  entry, codeBase, shell, htmlContract, body, env, descriptor = null, templates = null, canonicalUrl = null,
  chrome = null, assetPrefix = '', alternates = [], translations = [],
}: {
  entry: ContentEntry; codeBase: string; shell: ShellRecord; htmlContract: number; body: Buffer; env: Channel;
  descriptor?: unknown; templates?: unknown; canonicalUrl?: string | null; chrome?: ChromeHtml | null;
  assetPrefix?: string; alternates?: readonly Alternate[]; translations?: readonly CounterpartFact[];
}): string {
  const fields = new Set(shell.metadata_fields ?? []);
  const title = fields.has('title') ? `\n<title>${escapeHtml(entry.metadata.title ?? '')}</title>` : '';
  const description =
    fields.has('description') && entry.metadata.description != null
      ? `\n<meta name="description" content="${escapeHtml(entry.metadata.description)}">`
      : '';
  const pageFields = pageFieldMetaTags(entry.metadata.fields, shell.page_fields).map((tag) => `\n${tag}`).join('');
  const styles = (shell.stylesheets ?? []).map((href) => `\n<link rel="stylesheet" href="${escapeHtml(codeBase + href)}">`).join('');
  const componentStyles = shellStylesheets(entry.metadata?.components, descriptor)
    .map((name) => `\n<link rel="stylesheet" href="${escapeHtml(`${codeBase}components/${name}/${name}.css`)}" data-component-css="${escapeHtml(name)}">`)
    .join('');
  const scripts = (shell.module_scripts ?? [])
    .map((src) => `\n<script type="module" src="${escapeHtml(codeBase + src)}"></script>`)
    .join('');
  const template = templateMarkup(entry.metadata?.template, templates, codeBase);
  const seo = seoLinks(canonicalUrl, entry, alternates) + headSettingTags(shell, entry, { codeBase, assetPrefix, canonicalUrl });
  const landmarks = shell.chrome ? chrome : null;
  const facts = translationsScript(translations);
  return `<!doctype html>
<html lang="${escapeHtml(entry.metadata.lang ?? shell.lang ?? 'en')}" data-env="${env}" data-html-contract="${htmlContract}"${template.attribute}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${importMapScript(codeBase)}${title}${description}${pageFields}${seo}${facts}\
${styles}${template.stylesheet}${componentStyles}${scripts}${template.script}
</head>
<body>
${chromeBeforeMain(landmarks)}<main>
${body.toString('utf8')}
</main>
${chromeAfterMain(landmarks)}</body>
</html>
`;
}
