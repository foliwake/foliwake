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

`foliwake dev` serves your working files at `http://127.0.0.1:3000/` and lists their problems at `/_dev/diagnostics`, each with file, line, column and, when there is one, a fix. `foliwake page check` prints the same list, but in a folder linked to a site it checks the pages on the server, not your files; `foliwake preview` sends those.

Local raster images can be referenced with a relative path such as `./images/road.jpg`. Foliwake generates sized variants and strips metadata. Remote image URLs and SVG images are not supported in current content. A source may also name pictures by an art key, `![alt](art:watering/can-near-bed)`, resolved in the folder `_art/` by the page's country (see [art keys](/guide/connect-git#art-keys-stable-picture-names)). Images after the first section load lazily, when the reader scrolls near them (site setting `media.loading`, see [configuration and storage](/guide/configuration-storage)).

Describe what each picture shows between the brackets: `![A road through a forest](./images/road.jpg)`. A picture that
only decorates the page, or repeats the words next to it, needs no description. Say so with a space between the
brackets, `![ ](./images/road.jpg)`: screen readers then skip it. Empty brackets, `![](./images/road.jpg)`, look the
same on the page but give the warning `CONTENT_IMAGE_ALT_MISSING`, because the description may have been forgotten.

A link needs a name that a screen reader can say. A decorative picture in a link therefore needs text beside it, in
the same link: `[![ ](./images/road.jpg) Our roads](/roads)`. When the picture is all there is in the link, describe
where the link leads: `[![Our roads](./images/road.jpg)](/roads)`. A link without either gives the warning
`CONTENT_LINK_UNNAMED`.

A change of how Foliwake renders a page reaches a published page when it is published again. Pages published with
`![ ](…)` by an earlier engine keep `alt=" "` until then, and `foliwake page changes` shows them as `unchanged`, as
with [data links after an upgrade](/guide/write-a-block#after-an-upgrade).

### Pictures from the media catalog {#media-catalog}

A picture that several pages use can live in the site's media catalog instead of beside each page. Put it there with
`foliwake asset add arm.png --as signs/left-arm`, then name it where an image path stands:

- in Markdown: `![A driver signals a left turn](asset:signs/left-arm)`;
- in a component: `src: asset:signs/left-arm`;
- as the page image in the front matter: `image: asset:signs/left-arm`.

Leave the brackets empty, `![](asset:signs/left-arm)`, to use the description the picture has in the catalog, in the
language of the page. A description you write yourself wins, and `![ ](asset:…)` still means a decorative picture.

A sync remembers which picture each name means, so renaming a picture in the catalog breaks no page. A new version of a
picture appears in the next preview of the pages that show it, without a sync; until then the Pages screen marks those
pages **Data updated**.

Publishing a page you reviewed brings live exactly the pictures and descriptions its preview showed, also when someone
replaced or renamed a picture in the meantime: the new one goes live after the next preview. Going back to an earlier
release brings back its pictures and leaves the catalog as it is. If the original of a picture is no longer in the
storage, the page is not published (`PUBLISH_BINDING_UNAVAILABLE`); preview it again.

`foliwake dev` and `foliwake page check` look the names up on the server your folder is linked to. An unknown name is an
error with the nearest names. Without a link, a sign-in, access or a connection you see placeholders and the warning
`CONTENT_ASSET_UNCHECKED`, which says why; the page itself is fine. The next page load asks again.

#### Take a picture out of use {#media-trash}

A picture nobody needs any more goes to the trash, in **Media** of the dashboard (**Move to trash…**) or here:

```bash
foliwake asset trash signs/old-map
foliwake asset ls --trash
foliwake asset restore signs/old-map
```

While a page of the live site or the preview shows the picture, it stays where it is and you are told which pages those
are. Take it off them, preview and publish, then try again.

Nothing is deleted: a picture in the trash keeps its versions, its texts and its names, and no other picture can have
them. It is in no list, and no page can newly show it: a sync, a preview and `foliwake page check` say
`CONTENT_ASSET_TRASHED` and give the command that restores it. Pages that went live earlier go on showing it, also when
you go back to an earlier release.

#### Try a picture before you upload it {#draft-pictures}

Write the reference first, then save the picture in the folder `.foliwake/drafts` of your project, under the same name:
`.foliwake/drafts/signs/left-arm.png` is shown for `asset:signs/left-arm`. `foliwake dev` shows it at the next page load,
without a server or a sign-in; with `--watch` the page reloads each time you save another attempt. If the page text and
the site code are in two folders, the drafts belong to the site code, unless you
[choose another folder](#drafts-folder).

A small list in the corner of the page names the drafts in use and what each one is:

| It says | It means |
| --- | --- |
| new | The media catalog has no picture of this name yet. |
| different | The catalog has the name with another picture. The page shows your draft. |
| matches version 2 | Your file is an earlier version of the picture. The page shows the version the catalog has now. |
| not verified | The server gave no answer, or cannot tell all earlier versions. The page shows your draft. |
| invalid | The file cannot be used: it is broken, too large, animated, a link, or named wrongly, or there are two for one name. |

When you like the picture, send it and keep the page as it is:

```bash
foliwake asset add .foliwake/drafts/signs/left-arm.png --as signs/left-arm --update
```

To see which drafts were not sent yet, for example before you commit the page, run `foliwake asset drafts`. It names each
one and the command that sends it. `foliwake preview` and `foliwake publish` remind you of them too.

**Look where a picture is used before you replace it.** A new version changes every page that names the picture, when
those pages are published again:

```bash
foliwake asset usage signs/left-arm
```

It names the pages on the live site, in the preview and in your files, with file and line, and says what it could not
read. When more than one page uses the picture, `asset add --update` lists them and asks first; without a terminal it
stops unless you add `--all-pages`. To change one page only, add the picture under a new name.

**Only you see drafts.** A preview and a publication take the picture from the catalog, so a page with a new name cannot
be previewed before you send the picture, and a changed draft you forgot to send leaves the old one on the site. The files
stay in the folder until you remove them. New projects keep the folder out of Git; in an older one add `.foliwake/` to
`.gitignore`.

#### Keep drafts in another folder {#drafts-folder}

A draft may be the only copy of a picture. When the folder of the site code is built anew or deleted now and then, or you
have several copies of it, keep the drafts elsewhere, for example beside the pages. Name the folder in
`foliwake.config.json`, relative to that file:

```json
{
  "version": 1,
  "sites": [
    {
      "code": { "root": "." },
      "sources": [{ "id": "content", "plugin": "local-markdown", "owns": ["/"], "settings": { "root": "../lessons" } }],
      "draftPicturesDir": "../lessons/.foliwake/drafts"
    }
  ]
}
```

Now `../lessons/.foliwake/drafts/signs/left-arm.png` is shown for `asset:signs/left-arm`. `foliwake dev` names the folder
when it starts, and `foliwake asset drafts` prints commands that work from the folder you are in.

- Inside the content folder, choose a hidden one (a name that starts with a dot): pages are not read from it. A plain
  folder there is refused, because its pictures could be taken for content.
- Keep the folder out of Git, if you do not want drafts in the history: add `.foliwake/` to the `.gitignore` of the
  repository it is in.
- Drafts you saved in `.foliwake/drafts` before are not shown any more. `foliwake dev` and `foliwake asset drafts` say so;
  move them to the new folder yourself.

### Link a file from the media catalog {#media-files}

A recording, a table, a map layer or a document can be in the media catalog of the site too. Link it by its name, in the
text of a page or in a text or list field of a block:

```markdown
[Listen](asset:voice/intro-after)

[The manual (PDF)](asset:manuals/engine)
```

The name has no extension. The published link has the address of the file and says what it is:

```html
<a href="/media/<hash>.mp3" type="audio/mpeg" data-file="audio" data-file-name="intro-after.mp3">Listen</a>

<a href="/media/<hash>.fwdl" type="application/octet-stream" data-file="file" data-file-name="engine.pdf"
   download="engine.pdf">The manual (PDF)</a>
```

- **Recordings (`.mp3`), tables (`.csv`, `.json`, `.txt`), GeoJSON and indexed files** get the link that a
  [data file](#data-files) beside the page gets, so code of the site that plays or reads such links works with both. The
  site needs no `files` setting for them.
- **A video (`.mp4`)** gets such a link too, with `type="video/mp4" data-file="video"`: `[Watch](asset:video/turn)`. Code
  of your site can turn it into a player; without it the link opens the video in the browser. The site has to
  [allow videos](/guide/configuration-storage#videos) before one can be added.
- **Any other file** (a PDF, a ZIP, another kind of video) is only downloaded: the browser saves it under its name and
  never opens it on the site.
- The name of the saved file is the last part of the name you wrote, with the extension of the file. It stays the same
  when the item is renamed and your page is not.
- A page keeps the version it was previewed with, as with pictures: preview and publish it again after the file was
  replaced.
- To listen to a recording, open it on the Media page of the dashboard: its current file and each earlier version have a
  player there.
- To look at a 3D model (`.glb`), open it on the Media page and choose **Look at the model**, for the current file or an
  earlier version. Drag it or use the arrow keys to turn it; the wheel, a pinch, `+` and `-` zoom, `0` shows all of it
  again. Below it stand its size (in metres, or in centimetres or millimetres for a small one) and how many triangles,
  materials and animations it has. One model is open at a time, and another version of about the same size and at
  the same place opens from the same side, so you see what changed. On a page a model is a file to download.
- To look at a drawing (`.svg`), a text or a PDF, open it on the Media page too. A drawing and a text are shown at once,
  a large drawing and a PDF after a click, and earlier versions have a button in the list. Of a text you see the first
  64 KB; a CSV file is a table of its first 50 rows, and a JSON file up to that size has a line for every value. On a
  page these files are links, as any other file.
- **Full window** gives a model, a drawing, a text or a PDF the whole window; Escape or **Back to the details** returns
  to where you were, on the same page of the PDF and with the model turned as it was.
- **A published file is public.** Anyone with its address can download it, also when the page that links it is
  restricted. The result of a preview names such pages.

What you may read when a link does not work:

| Message | What to do |
| --- | --- |
| `CONTENT_ASSET_KIND`: … is a picture, and a link takes a file | Show the picture: `![…](asset:…)`. |
| `CONTENT_ASSET_KIND`: … an image is needed here | Remove the `!` to link the file. |
| `CONTENT_ASSET_NOT_LINKED` | The link stands where the page does not show it, for example in a table cell beyond the last column. Move it. |
| `CONTENT_ASSET_UNKNOWN` | The catalog has no such name. After a sync the message suggests the nearest ones. |
| `CONTENT_ASSET_TRASHED` | The file is in the trash. The message has the command that restores it. |
| `PUBLISH_BINDING_UNAVAILABLE`: … cannot be linked | The storage of the site has lost the file. Upload it again as a new version, then preview the pages that the message names. |
| `PUBLISH_DATA_LIMIT`: … the Worker that delivers this site sends files of at most … | Link a smaller file, or [state a larger limit](/guide/deploy-cloudflare-worker#largest-file). |

`foliwake page check` finds the first five. How a file gets into the catalog, and what else is missing, is in the
[limitations](/reference/limitations#media-downloads).

**While you write.** `foliwake dev` plays and downloads these files too. The address in a link is another one there, so
code of the site takes it from the link (`href`) and goes by `data-file`, not by the form of the address. The first time a browser asks for one, it is
fetched from the server your folder is linked to, with your sign-in, and kept on this computer; it starts once all of it
is here. When a file does not come, the terminal says why, and so does its address in the browser:

| It says | What to do |
| --- | --- |
| … is not on this computer, and files over 200 MB are not downloaded by themselves | Run the command it names, `foliwake asset fetch --item <name>`, and ask for the file again. It needs a [newer command line](/reference/limitations#media-downloads) than `@foliwake/cli` 0.26.0. |
| … cannot be sent: the storage of this site no longer holds its file | A picture: **Replace…** in Media, choose the same file and **store it again**. Another kind of file: upload a changed file as a new version. |
| … cannot be sent: the server sends as many files as it can already | Try again in a moment. |
| … cannot be sent, with another reason | Check the connection to the server, then load the page again. |
| `CONTENT_ASSET_UNCHECKED` | Nobody could be asked about the names: the message says whether to link the folder or to sign in. The links lead nowhere until then. |

### Data files {#data-files}

On a site with data files (`"files": {}` in the site entry, see
[configuration and storage](/guide/configuration-storage#data-files)), a page can link a file next to it with a
relative path, such as `[The army's route](./data/troops.geojson)` or `[Listen](./audio/chapter-1.mp3)`. Foliwake
checks the file, stores it as it is under the hash of its bytes and links it with its type and its file name
(`type="application/geo+json" data-file="geojson" data-file-name="troops.geojson"`); site code can then load it
([data files in a block](/guide/write-a-block#data-files)).

| Kind | Files | Limit (default / default ceiling) | Checked | Byte ranges |
| --- | --- | --- | --- | --- |
| `geojson` | `.geojson` | 5 MB / 50 MB | the whole file: valid GeoJSON (RFC 7946), longitude/latitude in WGS84, no `crs` | no |
| `audio` | `.mp3` | 20 MB / 200 MB | its first bytes: an MP3 file | yes |
| `text` | `.csv`, `.json`, `.txt` | 5 MB / 50 MB | the whole file: UTF-8 text; only when the site allows it: `"files": {"allow": ["text"]}` | no |
| `indexed` | `.fwix` | 100 MB / 2 GB; over 64 MiB only through a pointer | the whole file: every index page, block and record; only when the site allows it: `"files": {"allow": ["indexed"]}` | yes; over 8 MiB [only in parts](#large-indexed-files) |
| `video` | `.mp4` | 100 MB / 2 GB; over 64 MiB only through a pointer | the structure of the whole file: MP4 parts that fill it to the end, and an index that names a video track; not the pictures and not the codec; only when the site allows it: `"files": {"allow": ["video"]}` | yes |

A site can change a kind's limit up to the installation's ceiling: `"files": {"limits": {"audio": {"maxBytes": 104857600}}}`, or `foliwake site set files.limits.audio.maxBytes 104857600` on a server ([configuration and storage](/guide/configuration-storage#data-files)). A file over the limit is refused with the site's limit and the ceiling; while the site's limit is below the ceiling, `page check` and preview also name the command that raises it. A sync also holds every file to the 20 MiB of a source job, whatever the site's limit. Each file keeps its own extension and type: a `.json` file is never stored or served as `.csv`.

HTML, SVG, scripts and programs are never data files. A missing, too large or broken file is a page problem (`CONTENT_DATA_*`) in `page check`, `foliwake dev` and preview, with the fix. Two optional files sit next to a data file: `<file>.companions.json` names files prepared from it (a zipped shapefile, `"kind": "shapefile-zip"`), which are stored and published with it but not linked; `<file>.mp3.source.json` records the hash of the chapter text an MP3 was made from, and `page check` warns when the text changed since. Data files come from a local folder or a Git repository ([sources](/guide/sources#data-files)); a release holds at most 50 MB of them by default (`"files": {"maxReleaseBytes": …}`, up to the installation's ceiling, 1 GB unless it sets another). What is not supported yet is in the [limitations](/reference/limitations).

**Indexed files.** A `.fwix` file holds many records sorted by key, built from CSV or JSONL with `foliwake index build` ([commands](/reference/cli)). Code on the page reads the index and then single blocks with byte-range requests, so a lookup costs a few kilobytes, not the file. Link it like any data file: `[All games](./data/games.fwix)` becomes a link with `type="application/vnd.foliwake.fwix" data-file="indexed" data-file-name="games.fwix"`. Foliwake reads every block before it accepts the file, so a damaged one is a page problem; `foliwake index verify` runs the same check on its own. Of a file over 64 MiB `page check` compares only the size and SHA-256 with the pointer and checks the first 64 KiB, and it says so: the server checks the whole file when you add it, and `foliwake index verify` does on your computer. A published file is public as a whole: anyone with its address can read every record. Raise `maxReleaseBytes` when a file and the other data files of a release pass 50 MB, or put the file behind a pointer. A file over 64 MiB always goes behind one: run `foliwake asset add data/games.fwix`, wait while the server checks all of it (minutes for gigabytes), and commit `games.fwix.ptr`; above 100 MB raise `files.limits.indexed.maxBytes` first. If the site is delivered by a Cloudflare Worker, deploy the Worker of this version before you allow the kind.

<a id="read-indexed-files"></a>To read records on a page, use `@foliwake/client/indexed-file` from npm (0.16.0 and
later). A block finds the file by its link, and each call fetches only the blocks it needs:

```js
import { dataLinks, openIndexedFile } from '@foliwake/client/indexed-file';

const link = dataLinks(block).find(({ name }) => name === 'games.fwix');
const games = await openIndexedFile(link.url);
const page = await games.prefix([], { limit: 20 });
console.log(page.rows);
```

<a id="index-build-in-docker"></a>`index build` and `index verify` belong to the engine, not to the npm package.
Without a checkout, run them in a container of the image, in your project folder:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/project" -w /project \
  ghcr.io/foliwake/foliwake:main \
  index build games.csv --dataset games.dataset.json --file games --out content/data/games.fwix
```

`--user` makes the new file yours on Linux. No project configuration is needed.

When the folder has a `foliwake.config.json`, the build also refuses rows that hold a credential the file names. It
can compare only values that the container has: pass each variable with `-e`. A file that names credentials must be
chosen with `--config`, because the container does not know that you trust it. For a project with
`"previewTokenEnv": "DEMO_PREVIEW_TOKEN"`:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/project" -w /project -e DEMO_PREVIEW_TOKEN \
  ghcr.io/foliwake/foliwake:main \
  index build games.csv --dataset games.dataset.json --file games --out content/data/games.fwix \
  --config foliwake.config.json
```

The last line of the output says how many values were compared (`secret check: 1 credential value(s)`). A variable
that you did not pass is not counted and gives no warning.

**Videos.** `[Watch the turn](./clips/turn.mp4)` becomes a link with `type="video/mp4" data-file="video"`, from which code of your site can make a player. Foliwake plays what you uploaded: it converts nothing and makes no small picture of it. Export for browsers: H.264 pictures and AAC sound play everywhere, and an index at the start (often called "fast start" or "web optimized") lets the video begin sooner. A file with another codec is accepted, and some browsers will not play it. Before you allow the kind, read [what has to be updated first](/guide/configuration-storage#videos).

A link to a kind of file that the site does not allow gives the warning `CONTENT_DATA_NOT_ALLOWED`, or an error in a
block. It names the file, its kind and the setting to write.

<a id="large-indexed-files"></a>**Indexed files over 8 MiB are sent in parts only.** The site, its previews and `foliwake dev` answer a request for such a file only when it asks for one byte range with both ends, at most 2 MiB (`Range: bytes=0-65535`). Any other form of `GET` is refused with `403`: opening the link, a download, `bytes=0-`, several ranges. A range that starts past the end is `416`, `HEAD` gives the size, and a matching `If-None-Match` on an allowed request is `304`. Code on the page that reads the index and single blocks needs nothing more. Browsers and caches do not keep the parts. This prevents downloads in one go; it does not protect the data: a visitor can still copy the file piece by piece, so publish only what everybody may have. To slow such copying down, limit the request rate per address in the proxy or CDN in front of Foliwake; Foliwake itself does not count requests. To offer the data as a download, publish an export (CSV, for example) as a file of its own. `foliwake asset fetch` still downloads the whole file for a signed-in user who may read the site's files. There is no setting for these sizes.

**Large files behind a pointer.** A file can live in the site's store instead of the folder or repository: `foliwake asset add content/audio/chapter-1.mp3` uploads it to the server (signed in with `foliwake login`; the site is the folder's link or `--site`) and, once the server has it, writes `chapter-1.mp3.ptr` beside it and adds the file to that folder's `.gitignore`, unless Git ignores it already. Commit the small pointer; the page keeps linking `./audio/chapter-1.mp3`. When the file changes while it is uploaded, no pointer is written: run the command again. The `asset` commands are meant for the folder you run them in: they refuse a path that leads out of it, also through a symbolic link, and a content folder or a file that is itself a link. They check this before they start, so do not change the folder while one runs ([what they do not notice](/reference/limitations#asset-commands-races)). A file behind a pointer counts against its kind's limit but not against the release's 50 MB. Preview and publish check that the server holds it (`CONTENT_POINTER_BLOB_MISSING` otherwise: run `foliwake asset push`). `foliwake asset push` uploads every data file over 256 KiB of a folder and the missing files of its pointers, reading only files that changed since it last hashed them (`--verify` reads them all); `foliwake asset status` lists the pointers and what the server has; `foliwake asset fetch --beside` downloads the files back next to their pointers.

Tables use GitHub-style pipe syntax: a header row, a `---` row (`:---`, `:---:` and `---:` align a column left, center or right), then the rows. Cells may hold emphasis, code and links; write `\|` for a `|` inside a cell. A row with too few or too many cells is a warning, and the row is padded or cut to the header. Tables are not supported inside `:::` blocks. The HTML shape is in [the content contract](https://github.com/foliwake/foliwake/blob/main/docs/contracts/content-components.md#36-tables-gfm-pipe-tables-amendment-2026-11-16).

Writing a file does not make it live. Continue with [preview and publishing](/guide/preview-publish).

## Blocks of the site {#site-blocks}

A page uses the blocks that the site's code defines when its front matter says `authoring: blocks-v3`, or when
`site.yaml` makes that the default. Write a block as `:::name`, its content and a closing `:::`, with blank lines
around the content:

```markdown
---
id: watering
path: /watering
title: Watering
authoring: blocks-v3
---

# Watering

:::note

Water in the morning, when the soil is cool.

:::
```

A line `---` alone, outside a block, starts a new section of the page. The names, the fields and an example of each
block are in the [block catalog](/guide/block-examples). `foliwake dev` shows content that does not fit a block.

## Two built-in blocks (`blocks-v1`) {#readable-blocks-prototype}

An older, smaller form knows two blocks, `question` and `hero`. A page opts in with `authoring: blocks-v1`. For new
pages use the blocks of the site, above.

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

This form also has `:::hero` with a level-two heading, an optional description paragraph and an optional image. It produces the same HTML as the existing YAML `hero` fence:

```markdown
:::hero

## Learn to water

Short lessons and clear explanations.

![A garden bed at dusk.](./images/road.jpg)

:::
```

It does not support other block names or section containers. Fields are plain text: unsupported formatting is an error, not silently removed. Questions have exactly one correct answer, at least two answers and a required explanation. Their interface text ("Answer and explanation", "Correct answer") is English, Russian or Georgian, chosen from the page `lang`; a page without `lang` uses the site shell language, English. Any other language on a page with a question is an error rather than a silent fallback. Their frontend must declare and provide the question component.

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

### Entities of a collection {#entity-references}

On a site with [collections](/guide/structured-content), a reference can also name a row of a collection's table by its
key, in the same two forms:

```markdown
In 1859 `events:qld-1859` split the north from New South Wales. See [how Queensland began](events:qld-1859).
```

`` `events:qld-1859` `` shows the row's label (and, on hover, its title) as the model's `display` says;
`[text](events:…)` keeps your text. The preview shows the values of the table as the last sync kept it (or as a working
folder has it), and the page remembers the version of the table it showed, so an edit of another row does not change
it.

- An unknown key is an error: the page is left out of the preview, and the message repeats your reference.
- A model whose display is a picture shows `` `marks:1.1` `` as the picture, with the row's alt text;
  `[text](marks:1.1)` uses your text as the alt text. See [pictures](/guide/structured-content#picture).
- A scoped collection reads the page field it names (`region: xa` in the front matter), and a localized value
  follows the page's `lang`. See [structured content](/guide/structured-content#scope).
- A reviewed publication (`foliwake publish … --expect <preview release>`) publishes the page with the values you saw
  in that preview, even when the table changed since; a publication without `--expect` takes the values of now. A
  rollback brings back the values the page had. See [structured content](/guide/structured-content#publish).
