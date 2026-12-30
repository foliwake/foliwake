# Header and footer

The navigation and footer of a site are ordinary pages. Authors write them like any page, preview them and publish
them; the delivery service puts their content around every page of the site when it sends the page. One edit to the
navigation changes every page, without publishing those pages again.

The feature is off until the site's `site.yaml` names the pages. A site without the setting sends exactly the pages
it sends today.

## Turn it on

In `site.yaml` at the root of the site code ([site settings](/reference/site-settings#chrome)):

```yaml
version: 1
chrome:
  header: /nav
  footer: /footer
```

Either key may be left out. The setting is part of a code release: roll out the code to turn it on
([roll out frontend code](/guide/code-rollout)).

## Write the pages

`content/nav.md`:

```markdown
---
id: nav
path: /nav
title: Navigation
fragment: header
---

- [Home](/)
- [Guides](/guides)
- [Contact](/contact)
```

`content/footer.md` is the same with `fragment: footer`. In Google Drive or Google Docs, the page is a document like
any other; set `fragment` with the `metadata` of a [path mapping](/guide/connect-google-drive#map-folders-to-page-paths)
rule if the source cannot write front matter.

- `fragment: header` or `fragment: footer` says that the page is placed inside other pages, so it needs no `#`
  heading (a page's heading rules do not apply to it). Without it the page needs a `#` heading like every page.
- Write links as paths from the root (`/guides`, not `guides`): the same links appear on pages at every depth.
- Blocks work as on any page. Their stylesheets are loaded by the site's loader script, after the page first
  appears: `<head>` links only the stylesheets of the page's own blocks.

## What a page looks like

Every full page of the site gets the body of `/nav` and `/footer` from the same release as the page:

```html
<body>
<header>
<ul><li><a href="/">Home</a></li>…</ul>
</header>
<main>
…the page…
</main>
<footer>
…the footer page…
</footer>
</body>
```

Style them in the site's `styles/styles.css` (`body > header`, `body > footer`). A page whose release has no
`/footer` page gets no `<footer>` at all, not an empty one.

## Another header for some pages

A page may name another header or footer page in its front matter (or a mapping rule's `metadata`):

```yaml
header: /docs/nav
```

The value must be a page path of the site; anything else is an ordinary page field and changes nothing. The page
it names is a fragment too.

## Fragment pages are not pages of their own

A page named in `chrome` or by a page's `header` / `footer` answers `404` at its own address on preview and live,
and no query index or sitemap lists it. Its `.plain.html` stays available (marked `noindex`), so an app that embeds
the site can show the same navigation. `foliwake dev` still shows the page at its own address, so you can edit it.

## Preview and publishing

- Preview shows the header and footer of the preview, live those of live, a branch preview those of the preview
  content it shows, and website history those of the version you look at. They never mix.
- A preview shows **every** unpublished change, the navigation included. If you review page P while the preview
  also has a new navigation, and publish only P, live shows P with the navigation live already has. Publish the
  navigation page too when the page needs it.
- Publishing (or rolling back) a header or footer page refreshes every page in the caches, since every page shows
  it. Publishing an ordinary page refreshes only that page, as before.

## Where it works

Live, preview, branch previews, website history, the Drupal review links and `foliwake dev` (which reads the local
`site.yaml` and the working pages) all compose the same `<header>` and `<footer>`. `foliwake dev --remote` keeps
the remote page's header and footer. The author's view of one document (`/_foliwake/view/…`) shows the page alone.
Embedded bodies (`.plain.html`, `@foliwake/next`) never have them: an app builds its own frame.

Every delivery service that serves the site must know the setting before a code release uses it: an older engine
refuses the code release, and an older [Worker origin](/guide/deploy-cloudflare-worker) answers `503` for live
pages, since it reads `site.yaml` too. Update the engine and the Worker first. See
[current limitations](/reference/limitations#head-and-chrome) for what is not covered yet.
