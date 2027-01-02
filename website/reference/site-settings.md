# Site settings

Two files at the root of the site's frontend code hold settings that travel with each code release:
`site.yaml` and `query.yaml`. Both are validated when the code release is prepared: an invalid file
refuses the release and names the problem. Neither file is ever served. A change takes effect when the
code release that holds it goes live, and a code rollback takes it back.

The folders `models/` and `collections/` travel the same way: they define the
[structured content](/guide/structured-content) of the site, are checked together when the code release is prepared,
and are never served. A code release that changes the rules of a collection that live pages show is refused.

## `site.yaml`

```yaml
version: 1
authoring: blocks-v3
pageImage: first
delivery:
  assetPrefix: /news/_fw
  csp: strict
links:
  external:
    - /about
    - /shop/**
head:
  fields: [topic_title, number]
  icon: styles/icons/favicon.svg
  appleTouchIcon: styles/icons/apple-touch-icon.png
  themeColor: "#1f6feb"
  siteName: Example
  image: styles/social.png
chrome:
  header: /nav
  footer: /footer
redirects:
  from:
    - path: moves.csv
sitemap: true
```

| Key | Default | Meaning |
|---|---|---|
| `version` | required | Always `1`. |
| `authoring` | none | The default dialect of the site's pages (`blocks-v2`, `blocks-v3`). Front matter overrides it per page. |
| `pageImage` | none | `first`: a page that names no `image` has the first picture of its text as its page image. See [below](#page-image). |
| `delivery.assetPrefix` | none: code at `/code/…`, images at `/media/…` | The path under which live pages name their code and images, such as `/news/_fw`. Lower-case segments; the last one starts with `_`, which no page path can, so the prefix never hides a page. It cannot start with a reserved prefix such as `/code` or `/media`. |
| `delivery.csp` | `off` | `strict`: live pages send a `Content-Security-Policy` that allows the page's own host and the hash of its import map. See [below](#delivery-csp). |
| `links.external` | none | Path globs of pages another system serves on the same host. Links to them are not reported as `CONTENT_LINK_UNKNOWN_PATH`. Same glob grammar as `query.yaml`: `*` within a segment, `**` for whole segments, at most 200 globs. |
| `blocks` | none | For an app that embeds the site's pages (`@foliwake/next`): `entry` (the blocks module, such as `scripts/blocks.js`), `contract` (the blocks contract major, `2`) and `eventPrefix`. It goes into the descriptor the engine generates from the block folders, and every `.plain.html` answer names it in `X-Foliwake-Blocks`. A site with a hand-written `components/components.json` names it there instead (both is an error). |
| `chrome` | none | The pages whose bodies every page shows in its `<header>` and `<footer>`: `header`, `footer` or both, each a page path other than `/`. See [below](#chrome). |
| `head.fields` | none | Page fields (front matter or a path mapping rule's `metadata`) that every page names in its `<head>`, so the site's scripts can read them: see [below](#head-fields). At most 32 page field names; `title`, `description`, `lang`, `template`, `id`, `path` and `authoring` are not page fields. |
| `head.icon` | none | The site's icon, an `.svg` or `.png` file of the site code: `<link rel="icon">` on every page, and the target of `/favicon.ico`. See [below](#head-icons-and-link-previews). |
| `head.appleTouchIcon` | none | A `.png` file of the site code: `<link rel="apple-touch-icon">`. |
| `head.themeColor` | none | A hex colour (`"#1f6feb"`), or `light` and/or `dark` colours: `<meta name="theme-color">`, one per scheme. |
| `head.siteName` | none | The site's name in link previews (`og:site_name`): one line of at most 100 characters. |
| `head.image` | none | The link preview image of a page without its own `image`: a `.png`, `.jpg` or `.jpeg` file of the site code. |
| `sitemap` | none | `true`: a [sitemap](/guide/sitemap) of the pages that anybody may read, at `/sitemap.xml`. `target` names another path: it ends in `.xml`, is lower case, has at most 194 characters and is outside the reserved prefixes. It needs the site's `liveUrl`. |
| `readers.right` | none | The one right that blocks of the site can be closed with, such as `club.read`: see [blocks for members only](/guide/closed-blocks). Lower-case words with dots, at most 64 characters. Code with it needs `foliwake server`; a Cloudflare Worker refuses it. |
| `redirects.from` | none | The tables of old and new addresses: a list of 1 to 32 CSV files or Google Sheets tabs in the site's sources. See [below](#redirects). |

The site check and code preparation reject unknown keys in the source file. Preparation saves the checked
settings and their defaults in the private code release record. Delivery checks the record and uses those
settings. It ignores unfamiliar optional fields and refuses damaged records or unsupported reader levels.
Only older releases without saved settings still need the captured `site.yaml` for delivery.

The first preparation with saved settings changes the code release ID once, even for a site without this file.
Preparing the same inputs again gives the same ID. Existing releases keep their IDs.

### `languages` {#languages}

For a site that has the same pages in several languages. Each language of a page then names all of them to search
engines (`hreflang`), mutually:

```yaml
languages:
  default: en                              # optional: the tag for readers of no listed language (x-default)
  folders: { /: en, /de: de, /uk: en-GB }  # 2 to 100 folders, and whom each is for
```

`/prices`, `/de/prices` and `/uk/prices` are one page in three languages: the folder is taken off, and what is left
must be the same. **Every page needs its own `lang`** in its front matter, or from a path mapping rule of its source,
in the language of its folder (`lang: en` is right for `en-GB`). A page without it, or with another language, is left
out: `foliwake dev` warns on the page, and the dashboard names such pages after a preview, a publication and a code
release, with what to write. Only pages that anybody may read
are named, and none with `robots: noindex`. A page that is alone keeps its one link to itself. The links need the
site's `liveUrl`.

A folder is `/` or a page path. Its tag is a language (ISO 639-1), with an optional script (ISO 15924) and an optional
country (ISO 3166-1): `de`, `zh-Hant`, `en-GB`. No folder and no tag is named twice, and `default` is one of the tags.

Each such page also carries its languages as data for the site's own code, which makes the language switcher:
`<script type="application/json" data-foliwake="translations">` in its `<head>`, a list of `{ "lang", "path" }` with
the page itself, also on a preview, a branch preview and in `foliwake dev`. It keeps pages with `robots: noindex`,
since readers may open them, and needs no `liveUrl`. The guide [A site in several
languages](/guide/languages) leads from these lines to a switcher.

A site whose addresses end with the language, such as `/lessons/signs/ru` and `/lessons/signs/en`, writes `endings`
in place of `folders`, in the same form: `endings: { /ru: ru, /en: en }`. A site has one of the two.

Release the code only to a server, and a Worker with its broker, that know the lines: see [updates that need your
hand](/guide/versions-and-updates#by-hand).

### `pageImage` {#page-image}

The page image is the picture that stands for a page: in its [link preview](/guide/head-and-social-previews), and in a
[catalogue with pictures](#catalogue-with-pictures). A page names it in its front matter, `image: ./images/fern.jpg`.
With `pageImage: first`, a page without `image` gets the first picture of its text, so nobody has to edit every page.

What counts as the first picture:

- a picture in the text, also in a list, a table, a quote or a link, and a picture in a block, whichever comes first on
  the page. It may lie beside the page or come from [Media](/guide/media), but an SVG does not count;
- a picture without a description counts. Describe it anyway;
- a picture that only decorates does not: `![ ](./images/line.png)`, with a space between the brackets, or `alt: ""` in
  the YAML of a component. Nor do the small pictures of inline references, such as `` `sign:2.3` ``, and the pictures of
  the site's header and footer.

**To correct one page**, write `image:` in its front matter: it always wins. If the file it names is missing, that is an
error on the page, and no other picture is taken.

#### Turn it on or off for a live site {#turn-page-image-on}

The setting holds for the whole site, so every live page is built again, with a preview of all of them to review first.
Releasing the code alone, or rolling back the code alone, is refused (`PAGE_IMAGE_SETTING_CHANGED`).

1. Update every server that publishes the site, the [Worker origin](/guide/deploy-cloudflare-worker) and
   `@foliwake/site-check`. An older server refuses the code, and an older Worker answers `503` for the live pages.
2. If merged code goes live by itself, set [`codeRelease: manual`](/guide/code-rollout#automatic-or-by-hand) for this
   time: an automatic release does not wait for anybody to look at the pictures.
3. Add `pageImage: first` to `site.yaml`, and `image.src` to an index in `query.yaml` if none has it. To see every page in
   one place, add an index with `include: ["/**"]` now: later it would need new code. Commit both, and bring the commit to
   the branch the site is released from (`main`, unless the site names another): push it, or merge your pull request. The
   server takes no other commit.
4. Build every page with the new code. `<sha>` is the full commit on that branch; after a pull, `git rev-parse HEAD` prints
   it:

   ```bash
   foliwake code prepare --rev <sha>             # prints cd_…
   foliwake migration prepare cd_… --rev <sha>   # prints sr_…; live does not change
   ```

5. Open the index at the preview address, such as `https://preview.example.com/plants/index.json`. Each row has the
   picture that was chosen for its page. An index lists only the pages of its `include`: look at every one you have. It
   answers with at most 1,000 rows; read the next ones with `?offset=1000`.
6. Where a picture is wrong, write `image:` on that page. If the page comes from a connected source, sync it:
   `foliwake source sync`. Then run `foliwake preview`: it builds on the new code and prints a new `sr_…`. Look at the
   index again.
7. Release the pages and the code you looked at last:

   ```bash
   foliwake migration commit --expect sr_…@cd_…
   ```

To turn it off, do steps 2 to 7 again, and remove the key in step 3 instead of adding it. Step 2 comes first here too:
with automatic releases on, a push would start one. Keep `--rev <sha>`: the code may be the same as one
prepared from an earlier commit, and then the release does not know which commit to record
(`CODE_PROVENANCE_AMBIGUOUS`).

#### Go back {#page-image-go-back}

`foliwake release rollback` right after the release brings back the pages and the code from before it. The preview still
has the new code, and later previews would build on it.

**Before you go back to an older server or Worker**, neither live nor the preview may have the key. Release code without
it, or roll back, and then build the whole preview again on the code that is live now, `cd_…` in `foliwake site status`. The
second command runs on the server, not in a project folder, where `foliwake preview` has no `--code`:

```bash
foliwake release rollback
foliwake docker exec -- preview --site mysite --code cd_…   # the code that is live again; every page
```

The same holds for [`image.src`](#catalogue-with-pictures) and an index with more than 10 properties: a server from before
them refuses code that has either.

### `delivery.assetPrefix`

With a prefix, live pages link their stylesheets, scripts, import map and component styles as
`<prefix>/code/<release>/…`, and every image, video poster and file link that names a published
file as `<prefix>/media/<hash>.<ext>`. The stored pages do not change: the delivery service rewrites
the URLs when it sends a page. Plain bodies (`.plain.html`) and preview keep the default form, so
applications that embed pages keep reading the URLs they know.

The delivery service answers both forms, with or without any prefix, so the setting needs no other
configuration: route `<prefix>/*` to the delivery service at your CDN, and the old system keeps
`/code/` and `/media/` if it uses them. Route only your own prefix: a CDN that keys by address would
store a copy of a file for every other one.

A query string on a code or media address is ignored. The browser keeps such an answer, but a shared
cache does not (`Cache-Control: private`), so name files without one where you can.

### `delivery.csp`

`strict` sends this policy on every live page:

```text
default-src 'self'; script-src 'self' 'sha256-<import map>'; style-src 'self' 'unsafe-inline';
img-src 'self' data: [the page's image CDN]; font-src 'self'; connect-src 'self'; media-src 'self';
object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'
```

The import map's hash changes with every code release, which is why a CDN rule cannot hold it.
It is off by default: the policy blocks any script, style, font or embed from another host that a
site's code may load today. Turn it on once the site's code loads only from its own host. If your CDN
adds its own policy to every path of the host, exclude the paths of the delivery service from it.

### Who does what for `delivery`

Both settings stay in the site's code: the pages' markup depends on the prefix, and the policy on what the code
loads, so a code rollback takes them back together. Each has a half outside Foliwake that the operator of the CDN
or proxy keeps in step:

| Setting | The site's code declares | The operator does |
|---|---|---|
| `delivery.assetPrefix` | the path its live pages name for code and images (`/news/_fw`) | routes `<prefix>/*` on the live host to the delivery service (Foliwake's live origin or the [Worker origin](/guide/deploy-cloudflare-worker)) before the release that turns it on; keeps `/code/` and `/media/` routed while older pages may name them |
| `delivery.csp` | `strict`: the policy each live page sends | keeps any CDN-wide `Content-Security-Policy` off the delivery service's paths, so the page's own policy is the one the browser gets |

### `head.fields`

Page fields carry no meaning for the engine; by default they reach only query indexes. A site whose scripts need
some of them on the page itself lists them here. Each page then has, after its description, one `<meta>` per field
it has, in the order of the list:

```html
<meta name="foliwake:field:topic_title" content="Уход за грядками">
<meta name="foliwake:field:number" content="4.6">
```

The `content` is the field's text, HTML-escaped. A list field gives one tag per item, in list order. A page without
the field gives no tag, so a script reads `document.querySelector('meta[name="foliwake:field:number"]')?.content`
and handles `undefined`. With a [path mapping](/guide/connect-google-drive#map-folders-to-page-paths) such as
`{topic_order}. {topic_title} [{topic}]/{order}. {*} [{subtopic}]/lesson/{lang}.md`, renaming a folder changes
the field, and so the page: publish it again.

Live, preview, branch previews, the author's view and `foliwake dev` all write the tags. They are composed when a
page is served, from the fields stored with the page and the list in the code release that view serves (live code
for live and the author's view, the branch's code for its preview; `foliwake dev` reads the local `site.yaml`), so
changing the list needs a code release, never a republish. Embedded bodies (`.plain.html`) have no `<head>`: an app reads the fields
from a query index instead.

Update every server and [Worker origin](/guide/deploy-cloudflare-worker) before using new head settings.
Versions that still parse the source can return `503` on every live page for a key they do not recognize.

### `head`: icons and link previews

The other keys of `head` give every page an icon, a theme colour and a link preview: see the guide
[icons and link previews](/guide/head-and-social-previews). Each file is a path in the site code under `components/`,
`scripts/`, `styles/` or `templates/`, such as `styles/icons/favicon.svg`, and must be in the code release: a
missing file refuses the release. Pages link the files of their own code release (`/code/<release>/…`), so a new
icon goes live with the code.

With `siteName` or `image`, or for a page that names an `image` in its front matter (a path relative to
the page, published with the page like its other images) or gets one from [`pageImage`](#page-image), the page
also gets `og:type`, `og:site_name`, `og:title`, `og:description` (the page's own title and description) and a
`twitter:card`. On live with the site's
[public address](#the-site-s-public-address), also `og:url` (the canonical address) and `og:image` (the page's
image, else the site's, as an absolute address), and the card is `summary_large_image`; elsewhere it is `summary`.
The tags follow the canonical link. Without these keys and page images, pages are exactly as before.

`/favicon.ico` on live and the preview host answers `302` to the site's icon in the selected code release: a PNG
`icon`, else `appleTouchIcon`, else the SVG `icon`. A site without an icon answers `404` there, as before.

### `chrome`

The site's header and footer, written by authors as ordinary pages: see the guide
[header and footer](/guide/header-and-footer). With the key, every full page of the site gets the body of the
`header` page in a `<header>` before its `<main>` and the body of the `footer` page in a `<footer>` after it, from
the same release as the page; a page may name others with its own `header` / `footer` page field. A named page
the release does not have gives no landmark. Without the key the pages are exactly as before, and `header` and
`footer` are ordinary page fields.

The pages named this way are not pages of their own: their address answers `404` on preview and live, and no
query index or sitemap lists them. Their `.plain.html` stays. Publishing or rolling back one of them refreshes
every page in the caches.

Update every delivery service before using `chrome`, as for `head`.

### `redirects`

`redirects.from` lists the tables that say where old addresses lead. The guide [redirects](/guide/redirects) explains
the columns of a table, and how to review and publish it.

| Key of an entry | Default | Meaning |
|---|---|---|
| `path` | required | The file in the source: a `.csv` file, or a Google Sheet by its path without an extension. JSON files are refused. |
| `source` | `content` | The ID of the content source that holds the file. |
| `tab` | none | The tab of a Google Sheet. Not for a CSV file. |

The same table twice, or another key, refuses the code release. The list goes live with the code; the rows are read
from the sources, so authors change addresses without a code release.

Update the engine and the [Worker origin](/guide/deploy-cloudflare-worker) before a code release uses the key, as for
`head`: an older engine refuses the code release.

## `query.yaml`: `indices` {#query-indexes}

An index is one JSON file that lists many pages, for a list, a search or a catalogue. Each index names its pages, the
address it is served at and its columns:

```yaml
version: 1
indices:
  plants:
    include: ["/plants/**"]
    target: /plants/index.json
    properties: [title, description, season, image.src]
```

`path` is always the first column. The others, at most 20, are:

| Property | The cell |
|---|---|
| `id`, `title`, `description` | The page's own. |
| `lang` | The page's own, else `en`. |
| `image.src` | The address of the page's picture in its largest size, or `""` without one. |
| `image.srcset` | The addresses of all its sizes with their widths, for the `srcset` of an `<img>`, or `""`. |
| a page field name: a lower-case letter, then lower-case letters, digits and `_`, at most 32 characters | The [page field](/guide/writing-content) of that name, as the author wrote it. A list is JSON text. |

A long index is read in parts, with `?offset=` and `?limit=` (at most 1,000 rows at a time).

::: warning Update first, then use a picture property or more than 10 properties
Each of them needs newer versions. Before a code release has `image.src` or `image.srcset`, or an index with 11 to 20
properties, update every server that publishes the site, the [Worker origin](/guide/deploy-cloudflare-worker) and
`@foliwake/site-check`. An older server refuses such a code release, and with one live it can neither publish nor
preview the site. (An older Worker still serves these indexes; it is updated to be on the safe side.) Before you go back
to an older server, make a code release live that has none of them.
:::

### A catalogue with pictures {#catalogue-with-pictures}

A page names its picture in its front matter, `image: ./images/fern.jpg` or a name from
[Media](/guide/media). With [`pageImage: first`](#page-image) a page that names none has the first picture of its text.
It is the same picture that its
[link preview](/guide/head-and-social-previews#a-page-s-own-preview-image) shows. With `image.src` in `properties`, one
request gives a whole catalogue:

```json
{
  "total": 2,
  "offset": 0,
  "limit": 2,
  "columns": ["path", "title", "description", "season", "image.src"],
  "data": [
    {
      "path": "/plants/fern",
      "title": "Fern",
      "description": "Likes shade",
      "season": "spring",
      "image.src": "/media/3f1c….jpg"
    },
    {
      "path": "/plants/moss",
      "title": "Moss",
      "description": "",
      "season": "",
      "image.src": ""
    }
  ],
  ":type": "sheet"
}
```

The address has no host. Resolve it against the host that served the index:

```js
const index = 'https://www.example.com/plants/index.json';
const { data } = await (await fetch(index)).json();
for (const page of data) {
  if (page['image.src'] === '') continue;
  const picture = document.createElement('img');
  picture.src = new URL(page['image.src'], index).href;
  picture.alt = '';
  picture.loading = 'lazy';
  document.querySelector('#plants').append(picture);
}
```

- On live the address is under [`delivery.assetPrefix`](#delivery-assetprefix) when the site has one. In a preview it is
  `/media/…` on the preview host.
- `image` without `.src` is what the author wrote, such as `./images/fern.jpg`. It is no address.
- Pictures under `/media/` are public once a page that shows them is published. With access control on, an index is open
  only if every page it lists is open: one restricted page closes the whole index.
- Pages that are live already need no new publication for `image.src`: the column is there with the code release that
  adds it.

Without `pageImage: first`, a page without `image` has no picture here.

#### Smaller sizes for small cards {#catalogue-srcset}

`image.src` is the largest size of the picture, which is too much for a small card. Add `image.srcset` to `properties`,
and the row lists the sizes offered for that picture. Foliwake considers 480, 960 and 1600 px below the picture's
own width and always includes its own width. With engine resizing, Foliwake skips a size if the next larger one
offered takes no more bytes and is at most twice as wide.
A small picture and a GIF have one.

```json
{
  "path": "/plants/fern",
  "image.src": "/media/3f1c….jpg",
  "image.srcset": "/media/81aa….jpg 480w, /media/c05e….jpg 960w, /media/3f1c….jpg 1200w"
}
```

The browser takes the size that fits. Tell it in `sizes` how wide a card is; only your page knows that. Here a card is
as wide as the window on a phone, and 300 pixels elsewhere:

```js
if (page['image.srcset'] !== '') {
  const resolved = page['image.srcset'].split(', ').map((candidate) => {
    const [address, width] = candidate.split(' ');
    return `${new URL(address, index).href} ${width}`;
  });
  picture.sizes = '(max-width: 40rem) 100vw, 300px';
  picture.srcset = resolved.join(', ');
}
```

Set `sizes` and `srcset` before `src`, or the browser may load the largest size first. When the page and the index have
the same host, the text can go into `srcset` as it is.

- **Pages published with an older version have `""` here** until they are published again. A page with a picture then
  counts as changed even if nobody edited it, because its entry gets the sizes. A preview that was reviewed before the
  server was updated has to be made and reviewed again for such pages.
- With a [CDN that resizes the pictures](/guide/configuration-storage) the addresses are those of the CDN on live. A
  preview has one size, the stored picture.
- A cell has at most 1,000 characters. Only a CDN with a host name of about 100 characters or more goes over it: the
  publication is refused then (`PUBLISH_INDEX_LIMIT`). Use a shorter name, or leave `image.srcset` out.

## The site's public address

The site setting `liveUrl` (in `foliwake.config.json`; on the Cloudflare Worker, the variable
`LIVE_URL`) is the public address of live, such as `https://www.example.com`. With it, every live
page links its canonical address, `<link rel="canonical" href="https://www.example.com/<page path>">`,
and a page with a `lang` in its front matter also links itself as its `hreflang` alternate.

On a server, an organisation admin sets `liveUrl` only on the site's own managed live host; another domain is set by
the installation's owner ([what an organisation admin may change](/guide/accounts#what-an-organisation-admin-may-change)).
