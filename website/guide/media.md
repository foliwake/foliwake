# Media

Media keeps the pictures, recordings, videos and other files of a site under names, such as `signs/left-arm`. Many
pages can use one file by its name, and every version of the file is kept. A new version changes no page by itself:
visitors see it once the pages that use the file are previewed and published again.

A picture that belongs to one page can stay [beside that page](/guide/writing-content) instead. Use Media for files
that several pages share, or that you want to find, describe and replace in one place.

If you work in the dashboard only, you can stop reading at [From a working folder](#working-folder).

## Before you begin {#before-you-begin}

**Choose the storage of the site first.** The first file starts the site's media catalog. From then on the storage of
the site can be neither moved to another place nor reset, and putting every file in the trash does not change that. If
you may need another [storage](/guide/configuration-storage), change it before the first upload. Later, the way out is
a new site with its own storage and [a copy of the catalog](#copy).

**Who can use it.** The dashboard shows Media, as every screen of a site, to accounts with authority over the
installation. Other members of the site (admin, developer or author) use the [command line](#working-folder).

## Add a picture in the dashboard {#add}

1. Open **Media** and press **Upload pictures**, or drop the files on the list.
2. Set the **Folder**, for example `signs`, and correct the name of each picture. Folder and name together are the
   path, `signs/left-arm`.
3. Look at what is said of each file. A copy of a picture that is there already is not sent, unless you tick **Keep it
   as a separate picture**.
4. Press **Upload**.
5. Open the picture in the list, write its title, alt text and tags, and press **Save description**.

A path has lower-case letters `a-z`, digits, `-` and `_`, with `/` between folders and no file extension. A folder is
part of the path: it appears with its first file.

**Alt text** says what the picture shows, for people who do not see it. One text serves every page. If your site has
several languages, press **Add a language** and give each text its code, such as `en` or `pt-BR`. A page takes the
text in its own language (`pt` serves a `pt-BR` page too), else the English one. For a picture that says nothing, tick
**Only decoration**. An empty text alone means that nobody has described the picture yet.

The upload takes at most 100 files at a time, and it needs a secure address: `https`, or `localhost`.

### Recordings, videos and other files {#other-files}

The dashboard uploads pictures only. Add any other file from the [command line](#working-folder); a new version of it
goes the same way, with `--update`:

```bash
foliwake asset add interview.mp3 --as voice/interview --title "The interview"
foliwake asset add manual.pdf --as manuals/engine --title "Engine manual"
```

The dashboard then lists it, shows it, renames it and puts it in the trash like a picture.

### Kinds, sizes and checks {#kinds}

| Kind in the list | Files | Largest, unless the site says otherwise | What the server checks |
| --- | --- | --- | --- |
| Pictures | `.jpg`, `.png`, `.webp`, `.gif`, `.avif` | 20 MB, 40 megapixels | the whole picture; animated ones are refused |
| Recordings | `.mp3` | 20 MB | that it begins as an MP3 file |
| Videos | `.mp4` | 100 MB | the structure of the file ([not the pictures in it](#videos)) |
| Texts | `.csv`, `.json`, `.txt` | 5 MB | that the whole file is UTF-8 text |
| Map data | `.geojson` | 5 MB | that the whole file is valid GeoJSON |
| Indexed data | `.fwix` | 100 MB | the whole file |
| Other files | anything else: PDF, SVG, 3D models, ZIP | 5 GB | nothing |

An SVG file is no picture here: a page can link it, not show it. A file that fails its check is refused.
`foliwake asset add … --as-file` keeps it all the same, as a file that is only downloaded.

The operator can [change these limits](/guide/configuration-storage#data-files). A picture never has more than 64 MB.

### Look at a file {#look}

Open a file in the list to look at it, also at its earlier versions:

- **Pictures**: **Look closely** opens the picture over the whole window. Zoom with `+` and `-`, a pinch, or the wheel
  with `Ctrl`, and drag to move. The left and right arrows change the picture, up and down the version. **Compare
  versions** puts two side by side. A picture over 1600 pixels is shown reduced; download it to judge fine lines.
- **Recordings and videos** have a player.
- **3D models** (`.glb`): press **Look at the model**. Drag or use the arrow keys to turn it; the wheel, a pinch, `+`
  and `-` zoom, `0` shows all of it again. Its size and its triangles, materials and animations are listed below.
- **Drawings** (`.svg`) and **texts** are shown at once, a large drawing after a click. Of a text you see the first
  64 KB, of a CSV file the first 50 rows as a table, and a JSON file has a line for every value.
- **PDF** files open after a click, in the viewer of your browser.

**Full window** gives a model, a drawing, a text or a PDF more room; **Back to the details** or Escape returns. The
arrow beside a version downloads the file as it was uploaded, up to 200 MB. For a larger one use
`foliwake asset fetch --item <name>`, which fetches the current version. [What cannot be
shown](/reference/limitations#media-models) is in the limitations.

### Find a file {#find}

Search by path, title, alt text or tag, and narrow the list by folder, tag and kind. **No alt text** shows the
pictures nobody has described yet. **Newest first** orders the list by the time each file was added, replaced or
restored.

## Put a file on a page {#on-a-page}

Write `asset:` and the name, without an extension. The details of a file have a button that copies this reference.

A **picture** stands where an image path would:

```md
![A driver signals a left turn](asset:signs/left-arm)
```

It works in a component too, `src: asset:signs/left-arm`, and as the page image in the front matter,
`image: asset:signs/left-arm`. Leave the brackets empty, `![](asset:signs/left-arm)`, to use the alt text from Media.
A text of your own wins, and a space, `![ ](asset:signs/left-arm)`, marks a picture as decoration on this page.

**Every other file** is linked, in the text of a page or in a text or list field of a block:

```md
[Listen to the interview](asset:voice/interview)

[Watch the turn](asset:video/turn)

[The manual (PDF)](asset:manuals/engine)
```

A video link opens the video in the browser, and a recording link the recording. The code of your site can make a
[player](#site-code) of either. A file of the kind "Other files" is saved by the browser and never opens on the site.

::: warning A published file is public
Anyone who has the address of a linked file can download it, also when the page that links it is restricted. The
result of a preview names such pages. The originals of pictures stay private: visitors get copies in the sizes a page
needs, without the metadata of the original.
:::

## Change a file {#change}

### A new version {#new-version}

Open the picture, press **Replace…** and choose a file, or drop one on the open details. You see both pictures before
you save. The path, title, alt text and tags stay, and the earlier version is kept.

What happens then:

1. The new version is the current one in Media. **The live site and the preview do not change.**
2. **Pages** marks the pages in the preview that use the file with **Data updated**. The same mark comes when an alt
   text that a page took from Media was changed.
3. The next preview of these pages (**Update preview**) shows the new version. No sync is needed, since the text of
   the pages is the same.
4. Publish the pages. Visitors now see the new version.

You publish exactly what you reviewed. When somebody replaces the file between your preview and your publication, the
version from your preview goes live, and the newer one waits for the next preview.

Two cases to know:

- Releasing [new site code](/guide/code-rollout) through a preview rebuilds every live page with the current versions,
  so it can bring new versions live too. That preview names the pages where it happens.
- Going back to an earlier release of the site brings back the versions it had. Media itself stays as it is.

To go back to an earlier version, press **Restore** beside it. It becomes a new version with the old picture. To
change the picture on one page only, add it under a new name and use that name there.

### Where a file is used {#uses}

**Where it stands**, in the details, names the pages of the live site and of the preview that use the file, and the
version each one shows. It says so when a page is no longer in its source: a new preview does not change that page.
Pages that were never previewed, and drafts on somebody's computer, are not known there.

### Files on no page {#on-no-page}

**On no page** lists the files that no page of the live site and no page of the preview uses, the largest first. Files
with a version of the last seven days stand apart, since their page may not be previewed yet. You can combine it with
a folder, a kind and a tag.

**It does not prove that a file is not needed.** Under **What was not looked at** you find the places where it may
still be in use: data fields, collections, narration, the code of the site, branch previews, drafts, former releases,
and addresses that somebody wrote by hand.

### Rename or move {#rename}

Press **Rename or move…** and write the new path. Its versions, alt text and tags go with the file. The former path
goes on working, so no page breaks and no page has to change. A former path stays with its file: no other file can
have it.

### The trash {#trash}

Press **Move to trash…** for a file nobody needs. While a page of the live site or the preview uses it, the file stays
and you are told which pages those are. Take it off them, preview and publish, then try again.

Nothing is deleted. A file in the trash keeps its versions, its texts and its names. To get it back, open **Trash**
below the folders, then the file, and press **Restore from the trash…**.

No page can newly use a file in the trash: a sync or a preview of such a page is refused, with the command that
restores the file. Pages that are live again after a rollback go on showing it. The trash cannot be emptied, so its
files keep their space in the storage.

## From a working folder {#working-folder}

This part is for people who write pages in a folder on their computer. Sign in and link the folder to the site once,
with `foliwake login` and `foliwake site link <site id>`. The commands need `@foliwake/cli` 0.30.0 or newer.

Only the Foliwake engine can read your pages, and it runs [from a checkout](/reference/limitations#installing). With
the `foliwake` command from npm alone, `asset check` checks nothing, and `asset usage` and `asset unused` know the
pages of the server only. They say so. `foliwake dev` then runs in Docker without your sign-in: it shows your drafts,
and placeholders for the pictures of Media.

### 1. Try a picture as a draft {#draft-pictures}

Write the reference on the page first. Then save the picture under the same name in the folder `.foliwake/drafts` of
your project: `.foliwake/drafts/signs/left-arm.png` is the draft of `asset:signs/left-arm`.

`foliwake dev` shows the draft at the next page load; with `--watch` the page reloads each time you save another
attempt. A small list in the corner of the page names the drafts in use:

| It says | It means |
| --- | --- |
| new | Media has no picture of this name yet. |
| different | Media has another picture of this name. The page shows your draft. |
| matches version 2 | Your file is an earlier version. The page shows the current one. |
| not verified | The server gave no answer, or cannot tell all earlier versions. The page shows your draft. |
| invalid | The file cannot be used: it is broken, too large, animated, a symbolic link or wrongly named, or there are two for one name. |

**Only you see drafts.** A preview takes pictures from Media. A new name cannot be previewed before you send its
draft, and a changed draft that you forgot to send leaves the old picture on the site. Only pictures can be drafts.

### 2. See what is not sent yet {#drafts}

```bash
foliwake asset drafts
```

It prints each draft with its state, and the command that sends it:

```text
.foliwake/drafts/signs/left-arm.png: different
  asset:signs/left-arm: the current version is 3
  foliwake asset add .foliwake/drafts/signs/left-arm.png --as signs/left-arm --update
```

`foliwake preview` and `foliwake publish` remind you of such drafts too, and stop for none.

### 3. See where a picture is used {#usage}

```bash
foliwake asset usage signs/left-arm
```

It names the pages on the live site, in the preview and in your folder, the last with file and line. Do this before
you replace a picture: the new version is for all of them.

### 4. Send {#send}

One picture goes with the command that `asset drafts` printed. When more than one page uses it, `asset add --update`
names the pages and asks first.

Several pictures are easier to choose side by side:

```bash
foliwake asset review
```

It opens a page in your browser, on this computer only, with each draft beside the version it replaces. Choose what is
good, and give new pictures a title, an alt text and tags. The page sends nothing. It writes your choice to
`batch.json` and shows the command that sends exactly this list:

```bash
foliwake asset send --list batch.json --approved <SHA-256 of the list>
```

`asset send` looks at everything again. When a draft, a picture in Media or a page is not as it was in the review, it
sends nothing and says why. At the end it says how many pictures are done. Without a browser,
`foliwake asset send --save batch.json` writes the list.

The drafts stay in their folder until you remove them.

### 5. Check the names, then preview {#check}

```bash
foliwake asset check
```

It looks up every `asset:` name in your pages. A wrong name is printed once, with each file and line, and a former
name with the present one. When all is well the last line says so: `All 12 references of 5 pages are right.` A name
that only a draft has is an error here, since a preview would refuse it.

Now [preview and publish](/guide/preview-publish) the pages.

### 6. Tidy up {#unused}

```bash
foliwake asset unused
foliwake asset trash signs/old-map
foliwake asset ls --trash
foliwake asset restore signs/old-map
```

`asset unused` lists the files on no page of the live site, the preview and your folder, the largest first. As with
[On no page](#on-no-page), it is no list of files that can go: it prints which pages it read and what it did not look
at.

### In a script {#scripts}

| Command | Exits with 0 only when |
| --- | --- |
| `asset drafts` | every draft is in Media already |
| `asset check` | everything could be checked and no name is wrong; warnings are allowed |
| `asset send` | Media shows every picture of the list |
| `asset unused` | all pages were read, whatever the list holds |

Nobody can be asked in a script. `asset add --update` needs `--all-pages` there when several pages use the file, and
so does `asset send` when not every page is known, as with the npm command alone.
`asset send --list batch.json --dry-run` only checks the list and prints its SHA-256 for `--approved`. Each command
has `--json`. All flags are in the [CLI reference](/reference/cli).

### Keep drafts in another folder {#drafts-folder}

A draft may be the only copy of a picture. If the folder of the site code is sometimes deleted, or you have several
copies of it, name another folder in `foliwake.config.json`, relative to that file:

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

- Without this setting the drafts belong to the folder of the site code, also when the pages are in another one.
- Inside the content folder, choose a hidden folder (a name that starts with a dot). A plain one is refused, because
  its pictures could be taken for content.
- New projects keep `.foliwake/` out of Git. In an older project, or for a folder in another repository, add it to
  `.gitignore` yourself.
- Drafts in the former folder are not shown any more. `foliwake dev` and `foliwake asset drafts` say so; move them
  yourself.

## Videos and large files {#videos}

A site takes videos only when its operator has allowed them: `files.allow` in the settings of the site has to name
`video`. Follow [the order for turning videos on](/guide/configuration-storage#videos), because **the first video in
Media cannot be undone**. From then on an older Foliwake engine cannot read the catalog of this site, also after the
video went to the trash or the setting was taken back.

```bash
foliwake asset add turn.mp4 --as video/turn --title "A left turn"
```

- Foliwake sends the file as you uploaded it. It converts nothing and makes no poster picture, subtitles or smaller
  versions.
- The check does not tell whether a browser can play the video. Look at it in Media first. `asset add` warns when the
  pictures are not H.264, which some browsers do not play, and when the video would start late.
- An `.mp4` file that was added as a download stays a download. To have it played, add it again under another name and
  link that one.
- When an upload breaks off, run the same command again. It goes on from what the server has.
- A Cloudflare Worker sends files of at most 100 MiB, unless it [allows
  more](/guide/deploy-cloudflare-worker#largest-file). When the `cache` setting of the site names Cloudflare, a
  preview refuses a page with a larger file.

## Copy the catalog to another site {#copy}

```bash
foliwake asset export ../media-copy
foliwake asset import ../media-copy --site new-site --dry-run
foliwake asset import ../media-copy --site new-site
```

`export` writes the current version of every file into a new folder, with a list of names, titles, alt texts and tags.
The trash and earlier versions are left out. After a stop, the same command goes on.

`import` shows a plan and asks before it adds the files under the same names, so the same pages work on the new site.
It only adds: a name that the site has already is left alone. `--dry-run` shows the plan only, and scripts pass
`--yes`. `import` exits with 1 when a file of the list is not on the site under its name in the end.

A page that names a file by its id, `asset:~as_…`, needs the path instead: ids do not come along.

## For the code of the site {#site-code}

A link to a file is an ordinary `<a>` that says what it leads to:

```html
<a href="/media/<hash>.mp3" type="audio/mpeg" data-file="audio" data-file-name="interview.mp3">Listen</a>

<a href="/media/<hash>.fwdl" type="application/octet-stream" data-file="file" data-file-name="engine.pdf"
   download="engine.pdf">The manual (PDF)</a>
```

- It is the link that a [data file](/guide/writing-content#data-files) beside a page gets, so the same code works with
  both. A video has `type="video/mp4" data-file="video"`. Media needs no `files` setting for the other kinds.
- Go by `data-file`, and take the address from `href`: `foliwake dev` has addresses of another form.
- The file name is the last part of the name on the page, with the extension of the file. It stays the same when the
  file is renamed in Media.

`foliwake dev` and `foliwake page check` ask the server that your folder is linked to about the names. The first time
a browser asks for a linked file, `foliwake dev` fetches all of it and keeps it on this computer. It does not fetch a
file over 200 MB: run the command it names, `foliwake asset fetch --item <name>`, and ask again.

## When something does not work {#messages}

| Message | What to do |
| --- | --- |
| `CONTENT_ASSET_UNKNOWN` | Media has no such name. After a sync the message suggests the nearest ones. |
| `CONTENT_ASSET_TRASHED` | The file is in the trash. The message has the command that restores it. |
| `CONTENT_ASSET_KIND`: … is a picture, and a link takes a file | Show the picture: `![…](asset:…)`. |
| `CONTENT_ASSET_KIND`: … an image is needed here | Remove the `!` to link the file. |
| `CONTENT_ASSET_NOT_LINKED` | The link stands where the page does not show it, for example in a table cell beyond the last column. Move it. |
| `CONTENT_ASSET_UNCHECKED` | A warning: nobody could be asked about the names. Link the folder or sign in, as the message says. Until then pictures are placeholders and links lead nowhere. The next page load asks again. |
| `PUBLISH_BINDING_UNAVAILABLE` | Preview the page again. If the storage has lost the file, upload it as a new version first. |
| `PUBLISH_DATA_LIMIT`: … the Worker that delivers this site sends files of at most … | Link a smaller file, or [state a larger limit](/guide/deploy-cloudflare-worker#largest-file). |

When `foliwake dev` cannot send a linked file, the terminal says why and what to do, and so does the address of the
file.

## Limits {#limits}

- The dashboard uploads, replaces and restores versions of pictures only. For other files use `asset add`.
- A page always gets the current version at its preview: a reference cannot name an earlier one.
- Several files cannot be changed or put in the trash at once.

The [limitations](/reference/limitations#media-catalog) have the rest.
