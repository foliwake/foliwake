# Writing content

Put Markdown pages in the site's content folder (the `root` of its `local-markdown` source). Each page starts with YAML front matter. `id` identifies it in commands; `path` is the public URL.

````md
---
id: questions
path: /questions
title: Questions
---

# Questions

Write prose and [link to another page](/help).

```component
name: accordion
items:
  - title: When do edits go live?
    answer: When you explicitly publish this page.
```
````

`pnpm foliwake page check` validates pages and component data, reporting file, line, column and a suggested fix. `pnpm foliwake dev` serves working files at `http://127.0.0.1:3000/`; diagnostics are also available at `/_dev/diagnostics`.

Local raster images can be referenced with a relative path such as `./images/road.jpg`. Foliwake generates sized variants and strips metadata. Remote image URLs and SVG images are not supported in current content. A source may also name pictures by an art key, `![alt](art:watering/can-near-bed)`, resolved in the folder `_art/` by the page's country (see [art keys](/guide/connect-git#art-keys-stable-picture-names)). Images after the first section load lazily, when the reader scrolls near them (site setting `media.loading`, see [configuration and storage](/guide/configuration-storage)).

### Data files {#data-files}

On a site with data files (`"files": {}` in the site entry, see [configuration and storage](/guide/configuration-storage#data-files)), a page can link a file next to it with a relative path, such as `[The army's route](./data/troops.geojson)` or `[Listen](./audio/chapter-1.mp3)`. Foliwake checks the file, stores it as it is under the hash of its bytes and links it with its type (`type="application/geo+json" data-file="geojson"`); site code can then load it.

| Kind | Files | Limit (default / default ceiling) | Checked | Byte ranges |
| --- | --- | --- | --- | --- |
| `geojson` | `.geojson` | 5 MB / 50 MB | the whole file: valid GeoJSON (RFC 7946), longitude/latitude in WGS84, no `crs` | no |
| `audio` | `.mp3` | 20 MB / 200 MB | its first bytes: an MP3 file | yes |
| `text` | `.csv`, `.json`, `.txt` | 5 MB / 50 MB | the whole file: UTF-8 text; only when the site allows it: `"files": {"allow": ["text"]}` | no |

A site can change a kind's limit up to the installation's ceiling: `"files": {"limits": {"audio": {"maxBytes": 104857600}}}`, or `foliwake site set files.limits.audio.maxBytes 104857600` on a server ([configuration and storage](/guide/configuration-storage#data-files)). A file over the limit is refused with the site's limit and the ceiling; while the site's limit is below the ceiling, `page check` and preview also name the command that raises it. A sync also holds every file to the 20 MiB of a source job, whatever the site's limit. Each file keeps its own extension and type: a `.json` file is never stored or served as `.csv`.

HTML, SVG, scripts and programs are never data files. A missing, too large or broken file is a page problem (`CONTENT_DATA_*`) in `page check`, `foliwake dev` and preview, with the fix. Two optional files sit next to a data file: `<file>.companions.json` names files prepared from it (a zipped shapefile, `"kind": "shapefile-zip"`), which are stored and published with it but not linked; `<file>.mp3.source.json` records the hash of the chapter text an MP3 was made from, and `page check` warns when the text changed since. Data files come from a local folder or a Git repository ([sources](/guide/sources#data-files)); a release holds at most 50 MB of them by default (`"files": {"maxReleaseBytes": …}`, up to the installation's ceiling, 1 GB unless it sets another). What is not supported yet is in the [limitations](/reference/limitations).

### Videos from YouTube and Vimeo {#embeds}

To show a video that lives on YouTube or Vimeo, write an `embed` component with the video's address and a title:

````md
```component
name: embed
url: https://www.youtube.com/watch?v=dQw4w9WgXcQ
title: How to water a garden bed
```
````

Foliwake stores nothing of the video. The page shows a link with the title (and a play button) until the
reader activates it, by click or by keyboard; only then does the page load the service's player. Before that
the page makes no request to the service. The player comes from `www.youtube-nocookie.com` for YouTube and with
`dnt=1` for Vimeo. Without JavaScript, the link opens the video on the service.

| Field | Required | What it does |
| --- | --- | --- |
| `url` | yes | The video's address: `youtube.com/watch?v=…`, `youtu.be/…`, `youtube.com/shorts/…` or `/live/…`, `vimeo.com/<number>` (also a private link `vimeo.com/<number>/<hash>`). A start time (`?t=90`, `?t=1m30s`, Vimeo `#t=90`) is kept. |
| `title` | yes | What the video shows: the link text and the player's title for screen readers. |
| `poster` | no | A local picture shown on the link, such as `./images/poster.jpg`. No picture is taken from the service. |
| `ratio` | no | The shape: `16/9` (default), `4/3`, `1/1` or `9/16` (vertical videos). |

An address of another service, or one that does not name a single video, is a page problem
(`COMPONENT_EMBED_PROVIDER`, `COMPONENT_EMBED_URL`) in `page check`, `foliwake dev` and preview, with the fix. To
point to a video on another service, link to it in the text. The site's code must declare the `embed` component with
its JavaScript (`"embed": {"css": true, "js": true}`; `components/embed/` in this repository is a ready one; see
[frontend components](/guide/frontend-components)).
On a site with the strict policy (`delivery.csp: strict`, [site settings](/reference/site-settings#delivery-csp)),
a live page with an embed allows frames from that service's player, and other pages do not. What is not supported
yet is in the [limitations](/reference/limitations).

Tables use GitHub-style pipe syntax: a header row, a `---` row (`:---`, `:---:` and `---:` align a column left, center or right), then the rows. Cells may hold emphasis, code and links; write `\|` for a `|` inside a cell. A row with too few or too many cells is a warning, and the row is padded or cut to the header. Tables are not supported inside `:::` blocks. The HTML shape is in [the content contract](https://github.com/foliwake/foliwake/blob/main/docs/contracts/content-components.md#36-tables-gfm-pipe-tables-amendment-2026-11-16).

Writing a file does not make it live. Continue with [preview and publishing](/guide/preview-publish).

## Readable blocks (prototype)

Readable Markdown blocks are a bounded prototype. A page explicitly opts in with `authoring: blocks-v1`; existing Markdown and YAML components remain supported.

```markdown
---
id: practice
path: /practice
title: Watering practice
lang: en
authoring: blocks-v1
---
# Watering practice

Read the question, then choose an answer.

:::question

## Which tools suit watering the bed?

- [ ] Small can only
- [x] Small can and hose
- [ ] All small cans
- [ ] Hose only

> The hose reaches the whole bed; the can waters close by.

:::

Ordinary page content continues here.
```

The prototype also supports `:::hero` with a level-two heading, an optional description paragraph and an optional image. It produces the same HTML as the existing YAML `hero` fence:

```markdown
:::hero

## Learn to water

Short lessons and clear explanations.

![A garden bed at dusk.](./images/road.jpg)

:::
```

 It does not support arbitrary component names or section containers. Fields are plain text: unsupported formatting is an error, not silently removed. Questions have exactly one correct answer, at least two answers and a required explanation. Their interface text ("Answer and explanation", "Correct answer") is English or Russian, chosen from the page `lang`; a page without `lang` uses the site shell language, English. Any other language on a page with a question is an error rather than a silent fallback. Their frontend must declare and provide the question component.

Markers need their own lines, with blank lines around the enclosed content. A normal Markdown viewer shows the markers and the answer key; use Foliwake’s local preview to see the interactive card. Correct answers are delivered to the browser: this is practice content, not secure examination scoring. See [current limitations](/reference/limitations).

## Labels, articles and other references in text

When the site code declares a reference kind (a file `references/<kind>.json`, for example `sign` or `law`), write a reference as inline code or as a link:

```markdown
Water at `sign:2.4`. See [Morning and evening together](law:article_29_10).
```

`` `sign:2.4` `` becomes the sign's picture, with its name (in the page language) as the alternative text; `[text](law:…)` keeps your text and becomes a link or a marked term. Which table entry is used depends on a page field the table names, such as `country: ge`. It works in running text, headings, tables and the fields of blocks.

- To show the text itself, put a space after the colon: `` `sign: 2.4` ``, or use a code block.
- An unknown value (`` `sign:2.44` ``) is a warning: the page is published, the code stays visible and is marked, and the warning suggests the nearest value. A value that does not look like one (`` `sign:2,4` ``) stays plain code, with a warning.
- A page without the field the table needs (`country`) is an error: add it to the front matter, or ask for it in the source's mapping rule.

The tables are site code: they change with a code release, and a page shows the table of the code it was prepared with. See the contract, [content-components.md §3.7](https://github.com/foliwake/foliwake/blob/main/docs/contracts/content-components.md#37-inline-references-amendment-2026-11-16-additive-to-html-contract-2).
