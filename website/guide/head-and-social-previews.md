# Icons and link previews

A public site needs a browser icon, a colour for the browser's toolbar on phones, and a preview when someone shares
a link: a title, a description and an image. Foliwake writes these tags into every page's `<head>` when it sends
the page, from settings in the site code and the page's own front matter.

The feature is off until `site.yaml` names a setting or a page names an image. A site without them sends exactly
the pages it sends today.

## Site settings

In `site.yaml` at the root of the site code ([site settings](/reference/site-settings#head-icons-and-link-previews)):

```yaml
version: 1
head:
  icon: styles/icons/favicon.svg
  appleTouchIcon: styles/icons/apple-touch-icon.png
  themeColor: { light: "#ffffff", dark: "#0d1117" }
  siteName: Example
  image: styles/social.png
```

Every key is optional. The files are part of the site code: commit them with the code, and roll out the code to
turn the settings on ([roll out frontend code](/guide/code-rollout)). A new icon or image goes live with the next
code release, and a code rollback takes it back.

- `icon`: an SVG or PNG file. Pages link it as `<link rel="icon">`.
- `appleTouchIcon`: a PNG of 180 × 180 pixels for iPhone and iPad home screens.
- `themeColor`: one hex colour, or one for `light` and one for `dark` colour schemes.
- `siteName`: the site's name in link previews (`og:site_name`).
- `image`: the preview image of every page that has none of its own. 1200 × 630 pixels suits most services.

## A page's own preview image

A page names its preview image in its front matter, as a path relative to the page, like any image of the page:

```markdown
---
id: pricing
path: /pricing
title: Pricing
description: Plans for teams of every size
image: ./images/pricing-card.jpg
---
```

The image goes through the same checks and resizing as the page's other images and is published with the page. The
preview uses its largest size. A page without `image` uses the site's `image`, unless the site takes
the first picture of the page.

### The first picture of the page, without naming it {#first-picture}

With `pageImage: first` in `site.yaml`, a page without `image` uses the first picture of its text. Only a page without
one uses the site's `image`. A picture that only decorates, `![ ](./images/line.png)`, is passed over, and so is an SVG.
If the first picture of a page is the wrong one, name another in its `image`.

On a site with live pages, turning this on builds every page again: see
[how, and what counts as the first picture](/reference/site-settings#page-image).

## A catalogue with pictures

A list of pages can show the same pictures. Add `image.src` to an index in `query.yaml`:

```yaml
properties: [title, image.src]
```

Each row of the index then has the address of the page's picture, named or [the first one](#first-picture), or `""` for
a page without one; the site's `image` is not used there:

```json
{ "path": "/pricing", "title": "Pricing", "image.src": "/media/3f1c….jpg" }
```

```html
<img src="https://www.example.com/media/3f1c….jpg" alt="" loading="lazy">
```

The address has no host: put the host that served the index before it. For small cards, `image.srcset` gives the smaller
sizes of the same picture. The whole example, and what to update first, is in
[site settings](/reference/site-settings#catalogue-with-pictures).

## What a page gets

On live, with the site's public address set (`liveUrl`, see [the site's public address](/reference/site-settings#the-site-s-public-address)):

```html
<link rel="canonical" href="https://www.example.com/pricing">
<link rel="icon" href="/code/cd_…/styles/icons/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/code/cd_…/styles/icons/apple-touch-icon.png">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0d1117" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Example">
<meta property="og:title" content="Pricing">
<meta property="og:description" content="Plans for teams of every size">
<meta property="og:url" content="https://www.example.com/pricing">
<meta property="og:image" content="https://www.example.com/media/….jpg">
<meta name="twitter:card" content="summary_large_image">
```

The title and description are the page's own. Link previews need absolute addresses, so `og:url` and `og:image`
are written only on live with `liveUrl`; preview, branch previews and `foliwake dev` write the other tags, and
their card is `summary`.

## `/favicon.ico`

Some browsers, feed readers and crawlers ask for `/favicon.ico` without reading a page. With an `icon`, live and
preview answer that address with a redirect to the icon of the current code release: a PNG `icon`, else the
`appleTouchIcon`, else the SVG `icon`. Without one it answers `404`, as before.

## Check the result

Run `foliwake dev` and look at the page source, or after a release:

```bash
curl -s https://www.example.com/pricing | grep -E 'rel="icon"|og:|twitter:'
curl -sI https://www.example.com/favicon.ico
```

Services that show link previews keep them for a while; most have a tool that reads a page again.
