# A site in several languages

A site that has its pages in several languages names the languages in one place, the site's `site.yaml`. Foliwake
then knows which pages are the same page in another language. It tells search engines, and it tells the site's own
code, which makes the language switcher. Foliwake draws no switcher itself: where it stands and how it looks is yours.

## 1. Say where the languages are

There are two forms of address. Take the one your site has; a site has one of the two.

```yaml
version: 1
languages:
  default: en                    # optional: the language for readers of none of them
  folders: { /: en, /de: de }    # each language in a folder: /prices and /de/prices
```

```yaml
languages:
  endings: { /en: en, /de: de }  # the language ends the address: /prices/en and /prices/de
```

Take the folder or the ending off an address, and what is left names the page: `/prices` and `/de/prices` are one page
in two languages, and so are `/` and `/de`. The setting is part of a code release
([all of it](/reference/site-settings#languages)). Update the server, and a Cloudflare Worker with its broker, before
you release such code: see [updates that need your hand](/guide/versions-and-updates#by-hand).

## 2. Write `lang` on every page {#lang}

Foliwake does not guess the language of a text. Every page says it, in its front matter:

```yaml
---
id: de-prices
path: /de/prices
title: Preise
lang: de
---
```

A source with [path mapping rules](/guide/connect-google-drive#map-folders-to-page-paths), Git or Google Drive, can
write it for a whole folder, so that no author has to:

```json
"mappings": [
  { "match": "de/{**}/{*}.md", "metadata": { "lang": "de" } },
  { "match": "{**}/{*}.md", "metadata": { "lang": "en" } }
]
```

A page without `lang`, or with the `lang` of another language, is left out, and the pages in the other languages do
not name it. `foliwake dev` warns on each such page (`CONTENT_LANGUAGE_LEFT_OUT`), with what to write. The `foliwake`
command prints them after `preview`, `publish`, `code release`, `code rollback` and `release rollback`, one line for
each folder or ending and reason:

```text
1 page in /de (/de/odd): no `lang`; write `lang: de`.
```

A last line says once what to write. With `--json` the report is in `leftOutLanguages`. The dashboard names the
pages after a preview, a publication, a code release and a rollback. Nothing is printed when no page is left out, or
when the server is from before 1 January 2027.

## 3. Keep an unfinished translation out of search engines

```yaml
lang: de
robots: noindex
```

Readers still reach the page through the language switcher. Search engines are not sent to it, and the
[sitemap](/guide/sitemap#noindex) leaves it out. Remove the line and publish the page when the translation is ready.

## 4. What a search engine sees, and how to check it

With the site's public address set ([`liveUrl`](/guide/sitemap#turn-it-on)), each live page that has another
language names all of them in its `<head>`, itself too. Search engines call these links `hreflang`. They only count
when every language names every other one, which Foliwake sees to: all languages of a page get the same links.

```bash
curl -s https://www.example.com/de/prices | grep hreflang
```

```html
<link rel="alternate" hreflang="de" href="https://www.example.com/de/prices">
<link rel="alternate" hreflang="en" href="https://www.example.com/prices">
<link rel="alternate" hreflang="x-default" href="https://www.example.com/prices">
```

Only pages that anybody may read are named, and none with `robots: noindex`. A page in one language keeps its one
link to itself. `x-default` is the page of the `default` language.

## 5. Make the language switcher {#switcher}

Every page that has another language also carries them as data for your code, on live, on a preview, on a branch
preview and in `foliwake dev` alike:

```html
<script type="application/json" data-foliwake="translations">
[{"lang":"de","path":"/de/prices"},{"lang":"en","path":"/prices"}]
</script>
```

It lists every language of the page, itself too, also one with `noindex`. A page in one language has no such element.
A browser runs nothing in it, so a strict Content-Security-Policy does not stand in its way.

The switcher is a block of your site, written once on the [header page](/guide/header-and-footer). These five files
are all of it. They are the example
[`examples/languages`](https://github.com/foliwake/foliwake/tree/main/examples/languages) of the engine's repository,
which also has a few pages in two languages.

`site.yaml` names the header page beside the languages:

```yaml
version: 1
chrome:
  header: /nav
languages:
  default: en
  folders: { /: en, /de: de }
```

`content/nav.md`, the header page: the block, then an ordinary list with a link to the start page of each language,
named in that language, and its tag from `site.yaml`:

```markdown
---
id: nav
path: /nav
title: Navigation
fragment: header
authoring: blocks-v3
---

:::languages

Language

:::

- [English](/) `en`
- [Deutsch](/de) `de`
```

`components/languages/languages.json`, the definition of the block. Without it the page says that `languages` is no
block of the site:

```json
{
  "$schema": "../../.foliwake/schemas/block-1.schema.json",
  "label": { "en": "Language switcher" },
  "description": {
    "en": "Makes the list of links right after it the language switcher: each link leads to this page in its language."
  },
  "fields": [{ "name": "label", "type": "text", "label": { "en": "Label" } }]
}
```

`components/languages/languages.js`. Without JavaScript the links work as they are written. The script points each
link to the page the reader is on, in that language, names the list for a screen reader and marks the present
language with `aria-current`. Where a page is not written in a language, the link keeps leading to the start page of
that language:

```js
// languages: the list of links right after this block is the site's language switcher.
// Page-level purpose: it reads the other languages of the page from <head>, where the engine writes them for a page
// that has counterparts, and points each link of that list to this page in its language. Without JavaScript, and
// for a language the page is not written in, a link leads to the start page of its language, as the author wrote it.
import { defineBlock } from '@foliwake/block-kit';

/** Whether a value is one language of the page: a tag, and a path of this site. Nothing else becomes an address. */
const isFact = (fact) => typeof fact?.lang === 'string' && typeof fact.path === 'string' && fact.path.startsWith('/');

/** The languages of this page as the engine tells them, itself too: [{ lang, path }]. None for a page alone. */
function translations() {
  const told = document.head.querySelector('script[data-foliwake="translations"]');
  const facts = told ? JSON.parse(told.textContent) : [];
  return Array.isArray(facts) ? facts.filter(isFact) : [];
}

const sameTag = (one, other) => one.toLowerCase() === other.toLowerCase();

/** The language of this page: as the engine names it among its languages, else the `lang` of the document. */
function languageHere(facts) {
  const own = facts.find((fact) => fact.path === location.pathname);
  return own ? own.lang : document.documentElement.lang;
}

/** One item of the list: its link, and the tag the author wrote after it. */
function entryOf(item) {
  const link = item.querySelector('a');
  const tag = item.querySelector('code')?.textContent.trim();
  return link && tag ? { link, tag, start: link.getAttribute('href') } : null;
}

/** Points the link to this page in its language, when there is one, and says which language it is. */
function point({ link, tag }, facts, here) {
  const isHere = sameTag(tag, here);
  const counterpart = facts.find((fact) => sameTag(fact.lang, tag));
  // The link of the present language leads to this very page, also on a page that is in one language only.
  const address = isHere ? location.pathname : counterpart?.path;
  if (address) link.setAttribute('href', address);
  link.setAttribute('hreflang', tag);
  link.setAttribute('lang', tag);
  if (isHere) link.setAttribute('aria-current', 'page');
}

/** Gives the link back as the author wrote it. */
function release({ link, start }) {
  link.setAttribute('href', start);
  for (const name of ['hreflang', 'lang', 'aria-current']) link.removeAttribute(name);
}

/** Names the list for a screen reader with the label of the block; the returned function takes the name back. */
function nameList(list, label, id) {
  if (!label) return () => {};
  label.id ||= id;
  list.setAttribute('aria-labelledby', label.id);
  return () => list.removeAttribute('aria-labelledby');
}

export default defineBlock('languages', (fields, ctx) => {
  const list = ctx.root.nextElementSibling;
  if (list?.tagName !== 'UL') return undefined;
  const entries = [...list.children].map(entryOf).filter(Boolean);
  const facts = translations();
  const here = languageHere(facts);
  for (const entry of entries) point(entry, facts, here);
  const unname = nameList(list, ctx.field('label'), ctx.id('label'));
  return () => {
    entries.forEach(release);
    unname();
  };
});
```

`components/languages/languages.css`. The loader links the stylesheet of a block of the header after the page has
appeared; put these rules into `styles/styles.css` instead if the header must not move while a page loads:

```css
/* languages: the label of the language switcher, and the list of links right after it.
   Definition: languages.json. HTML: <div data-component="languages"><p data-field="label">…</div>
   <ul><li><a href="/de">Deutsch</a> <code>de</code></li>…</ul> */

@layer blocks {
  [data-component="languages"],
  [data-component="languages"] + ul {
    display: inline-flex;
    gap: 0.75rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  [data-component="languages"] [data-field="label"] {
    margin: 0;
  }

  [data-component="languages"] + ul code {
    font-size: 0.75em;
    text-transform: uppercase;
  }

  [data-component="languages"] + ul a[aria-current] {
    font-weight: 700;
    text-decoration: none;
  }
}
```

The block goes by the tags and not by the addresses, so it is the same for both forms of address. One header page
serves every language here, so its label is in one language; a page can name
[another header](/guide/header-and-footer#another-header-for-some-pages), such as one for each language.

**To see it:** `foliwake dev` shows the switcher at once. The preview of a site composes its pages with the code that
is live, so it shows no switcher, and no header, until the code with these files is released; a
[branch preview](/guide/branch-previews) shows them before.

## What is not there yet

- A translation with an address of its own, such as `/de/preise` for `/prices`, is not matched: pages are matched by
  their address only.
- The plain body of a page (`.plain.html`), which an app embeds, does not carry the other languages.
- The sitemap does not name languages, and no reader is sent to a language by the settings of the browser.

See [current limitations](/reference/limitations) for the rest.
