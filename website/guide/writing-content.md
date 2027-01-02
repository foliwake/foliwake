# Writing content

A page is a Markdown file. You write the text; the code of the site decides how it looks.

This guide is for pages in a folder or a Git repository. In [Google Docs](/guide/connect-google-drive#google-docs-documents-in-the-folder)
and [Drupal](/guide/drupal-publishing) you write with their own editors.

## Your first page {#first-page}

Put a file `watering.md` into the folder `content/` of your project:

```markdown
---
id: watering
path: /watering
title: Watering the garden
description: When to water, and how much.
authoring: blocks-v3
---

# Watering the garden

Water in the **morning**, when the soil is cool.

:::note

In a hot week, water every day.

:::

Back to the [home page](/).
```

The site needs a block named `note` for this example. A project made with `foliwake create` has one. If you have no
project yet, start with the [quickstart](/guide/quickstart).

To see the page while you write, run this in the project folder and open `http://127.0.0.1:3000/watering`:

```bash
foliwake dev --watch
```

The page reloads each time you save. It stays on your computer until you [preview](/guide/preview-publish) it, and
visitors see it once it is published.
Once it is live, do not leave [unfinished edits](/guide/preview-publish#from-an-edit-to-a-live-page) in it.

### The lines at the top {#front-matter}

The lines between the two `---` are the front matter. They describe the page and are not part of its text.

| Key | Needed | What it is |
| --- | --- | --- |
| `id` | yes | The name of the page in commands: lower-case words and digits joined by `-`. Never change it later. |
| `path` | yes | The address of the page, such as `/garden/watering`. |
| `title` | yes | The title in the browser tab and in search results. |
| `description` | no | One sentence for search results. |
| `authoring` | for blocks | Write `blocks-v3`. Without it the page has no blocks, unless `site.yaml` sets it for the whole site. |
| `lang` | no | The [language](#languages) of the page, such as `en`. |
| `image` | no | The picture that stands for the page in a [link preview](/guide/head-and-social-previews#a-page-s-own-preview-image) or a catalogue. Some sites take [the first picture of the page](/reference/site-settings#page-image) when it is not there. |

In a connected source, [path rules](/guide/connect-google-drive#map-folders-to-page-paths) can give the path and other
values from the names of folders and files. Then you do not write them.

## Text, links and tables {#text}

Write ordinary Markdown: paragraphs, `**bold**`, `*italic*`, lists, quotes and code. HTML is not allowed.

A page has exactly one `#` heading. Use `##` and `###` below it, and do not skip a level. To give a heading an address
of its own, end it with a name: `## How much {#how-much}`. A link can then lead to `/watering#how-much`.

Link to a page of the site by its path, and to another site by its whole address:

```markdown
See [the tools](/tools) and [the weather](https://example.org/weather).
```

A table has a header row, a row of dashes, then its rows:

```markdown
| Plant | Water a week |
| --- | ---: |
| Beans | 10 litres |
| Tomatoes | 20 litres |
```

A colon in the row of dashes aligns the column: `:---` left, `:---:` center, `---:` right. Cells may hold bold text,
code and links. Write `\|` for a `|` inside a cell. Cells beyond the header are not shown.

<a id="labels-articles-and-other-references-in-text"></a><a id="entity-references"></a>Some sites also have short
codes for things such as road signs, articles of a law or rows of a table. See
[references in text](/guide/references-in-text).

## Pictures and files {#media-catalog}

<a id="media-files"></a><a id="draft-pictures"></a><a id="drafts-folder"></a><a id="media-trash"></a>A picture that
belongs to one page can lie beside it: `![A green watering can](./images/can.png)`, as JPEG, PNG, WebP, GIF or AVIF.
A picture or file that several pages use, and every SVG, lives in [Media](/guide/media), and a page names it:
`![A green watering can](asset:tools/can)`.

The words between the brackets say what the picture shows, for people who do not see it.

<a id="data-files"></a><a id="read-indexed-files"></a><a id="index-build-in-docker"></a><a id="large-indexed-files"></a>A
page can also link a recording, a video, map data or a table that lies beside it. Your site has to allow this first:
see [data files](/guide/data-files).

## Blocks {#site-blocks}

A block is a part of a page with a look or behavior of its own, such as a note, a quiz or a list of steps. It starts
with `:::` and its name, and ends with `:::`:

```markdown
:::steps

### Plant a bean

- Make a hole two fingers deep.
- Put the bean in and cover it.

:::
```

This block comes with the template `examples` of `foliwake create`; your site may have others.

Three rules:

- The lines `:::steps` and `:::` stand alone, with a blank line before and after each of them.
- Write the parts in the order that the block expects. The parts of `steps` are a heading, which may be left out, and
  a list.
- Links to pages, tables, numbered lists and other blocks do not fit inside a block. Put them before or after it.

A line `---` alone, outside a block, starts a new section of the page. Leave a blank line above it, or it turns the text
there into a heading. What a section looks like is up to the site.

### Find the blocks of your site {#find-blocks}

Every site has its own blocks. The catalog lists them, with the Markdown to copy and how it looks where the developer wrote an example:

- while `foliwake dev` runs, at `http://127.0.0.1:3000/_dev/blocks`;
- on the preview of your site, at the path `/_foliwake/blocks`, if its developer wrote
  [examples](/guide/block-examples). If there are none, ask which blocks there are.

### When a block is wrong {#wrong-block}

Foliwake does not guess. It tells you the line, what it expected and often how to fix it. A misspelled name, for
example:

```text
content/watering.md:13:1 error BLOCKS_UNKNOWN notte: `:::notte` is not a block of this site.
    fix: Blocks of this site: :::note.
```

In the preview, such a block is replaced by a box that says what is wrong. The page
[cannot be published](/guide/preview-publish#blocks-the-code-does-not-know-yet) until you correct it.

::: warning The page shows `:::note` as text
Then Foliwake did not see a block at all, and the check gives no message. Either a blank line is missing around
`:::note` or `:::`, or the front matter has no `authoring: blocks-v3`.
:::

## Several languages {#languages}

Each language of a page is a page of its own, with its own file, `id` and `path`:

```markdown
---
id: watering-es
path: /es/watering
title: Regar el jardín
lang: es
authoring: blocks-v3
---

# Regar el jardín

Riega por la mañana. [In English](/watering)
```

`lang` tells browsers and search engines the language. It also chooses the language of the texts that blocks bring
with them, and of the descriptions of pictures in Media. A page without `lang` counts as English.

Foliwake does not connect the languages of a page. Link them yourself, as above.

## Check a page {#check}

While `foliwake dev --watch` runs, a page with an error shows the message. The list of all messages, warnings too, is
at `http://127.0.0.1:3000/_dev/diagnostics`.

An **error** usually stops the preview of all pages, and the last one stays as it was. Sometimes the preview is built
without the page that has the error. The result names the page either way, so read it. A **warning** stops nothing,
but look at it: something is probably not as you meant it. A block that the site does not know, or whose content does
not fit, is an error here and only a warning in the preview, where the [box](#wrong-block) stands in its place.

| Message | What to do |
| --- | --- |
| `CONTENT_FRONT_MATTER_MISSING` | Start the file with `---`, the lines of the front matter and another `---`. |
| `CONTENT_FRONT_MATTER_FIELD_MISSING` | Add the line it names: `id`, `path` or `title`. |
| `CONTENT_ID_DUPLICATE`, `CONTENT_PATH_DUPLICATE` | Another page has this `id` or `path`. Choose a new one. |
| `CONTENT_H1_COUNT` | Leave one `#` heading. Change the others to `##`. |
| `CONTENT_RAW_HTML` | Write Markdown instead of the HTML tag. |
| `CONTENT_LINK_UNKNOWN_PATH` (warning) | No page has this path. Correct it, or add the page. |
| `CONTENT_IMAGE_NOT_FOUND` | Check the folder and the name of the picture, capital letters too. |
| `CONTENT_IMAGE_ALT_MISSING` (warning) | Describe the picture. If it only decorates, put a space between the brackets: `![ ](./images/line.png)`. |
| `CONTENT_LINK_UNNAMED` (warning) | A picture is all there is in the link. Say where it leads: `[![Our tools](./images/can.png)](/tools)`. Or write text beside a picture that only decorates: `[![ ](./images/can.png) Our tools](/tools)`. |
| `CONTENT_TABLE_RAGGED` (warning) | Give every row as many cells as the header has. Missing cells stay empty, extra ones are left out. |
| `MARKDOWN_BLOCK_UNCLOSED` | Add the line `:::` after the block. |
| `BLOCKS_UNKNOWN` | Correct the name of the block. The message lists the names there are. |
| `BLOCKS_CONTENT_UNEXPECTED` | Something in the block does not fit, or a part is missing. Compare with the example in the catalog. |
| `BLOCKS_INLINE_UNSUPPORTED` | Move the link to a page out of the block. |

`foliwake page check` prints the messages of every page in the terminal. In a folder that is linked to a site it reads
the pages that your last `foliwake preview` sent, not the files on your computer.

[Troubleshooting](/reference/troubleshooting) has more.

## Where next {#next}

- [Preview and publish](/guide/preview-publish): show the page to others and put it live.
- [Media](/guide/media): pictures and files that several pages use.
- [Structured content](/guide/structured-content): pages that show rows of a table.
- [Write a block](/guide/write-a-block): for the person who writes the code of the site.

<a id="readable-blocks-prototype"></a>Does your site have pages with ` ```component ` or `authoring: blocks-v1`? They
go on working: see [older page forms](/guide/older-page-forms).
