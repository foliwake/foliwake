# Media

Media keeps the pictures, recordings, videos and other files of a site under names, such as `signs/left-arm`. Many
pages can use one file by its name, and every version of the file is kept. A new version changes no page by itself:
visitors see it once the pages that use the file are previewed and published again.

A picture that belongs to one page can stay [beside that page](/guide/writing-content) instead.

## Before you begin {#before-you-begin}

**Choose the storage of the site first.** Once Media has its first file, the storage can be neither moved nor reset,
also when every file is in the trash. The later way out is a new site with [a copy of the catalog](#copy).

**For large videos, choose S3.** Videos and indexed files over 64 MiB need an S3-compatible storage whose multipart
uploads can be told never to replace a file. The local folder, which the Docker package uses unless you [set another
storage](/guide/docker-installation), refuses them.

**Videos have to be allowed.** The operator follows [this order](/guide/configuration-storage#videos) before the first
one. **The first video in Media cannot be undone**: from then on an older Foliwake engine cannot read the catalog of
the site, also when the video is in the trash or videos are no longer allowed.

**The first SVG picture cannot be undone either.** Update every Foliwake engine of the site before you add one: an older
engine cannot read the catalog from then on, also when the picture is in the trash.

**Who can use it.** The dashboard shows Media to accounts with authority over the installation. Other members of the
site use the [command line](#working-folder).

## Add files in the dashboard {#add}

1. Open **Media** and press **Upload files**, or drop them on the list.
2. Set the **Folder**, for example `signs`, and correct the name of each file. Together they are the path,
   `signs/left-arm`.
3. Look at what is said of each file. A copy of one that is there already is not sent, unless you tick **Keep it as a
   separate picture** (or **file**).
4. Press **Upload**.
5. Open the file in the list, write its title and tags, for a picture also its alt text, and press **Save
   description**.

A path has lower-case letters `a-z`, digits, `-` and `_`, with `/` between folders and no file extension.

**Alt text** says what the picture shows, for people who do not see it. For several languages, press **Add a
language** and give each text its code, such as `en` or `pt-BR`. A page takes the text in its own language (`pt`
serves a `pt-BR` page too), else the English one. For a picture that says nothing, tick **Only decoration**. An empty
text alone means that nobody has described the picture yet.

The upload takes at most 100 files at a time, and it needs a secure address: `https`, or `localhost`.

### Recordings, videos and other files {#other-files}

The same button takes files of every kind. This section is about all but pictures. By the type and the size, the
dashboard says before it reads such a file whether the site takes it: a video has to be [allowed](#before-you-begin),
and every kind has a [largest size](#kinds). A refusal names the setting, if there is one. What is in the file is
checked when it is sent.

A file that is refused as a recording, for example, can still be added **unchecked, only to be downloaded**. It is
then a file like any other that is only downloaded.

A file over 16 MB is sent in parts, and you see how far it is.

- **Stop** keeps what was sent. Press **Upload** to go on from there.
- When the connection breaks, or you closed the page, choose the same file again. It is read once more, and the upload
  goes on where it stopped.
- The server keeps the parts for 7 days from the beginning of the upload. It may lose them when it restarts or is
  updated: always with a local folder as storage, and with other storage for files that are checked whole, such as
  videos of up to 64 MB. Then the file is sent from the beginning.
- **Leave out** has the server give up the parts. When that fails, the file stays in the list and says why. It is not
  sent: leave it out again, or press **Keep it**. Leaving out also ends an upload of the same file in
  your other tabs, which then begins again.

**A picture** is different. It is read first, and then the dashboard says whether it is over the limit of the site. It
is sent whole, without a progress, and an upload that broke off begins again. A picture over the limit of the site, up
to 64 MB, can be added unchecked, only to be downloaded. One that is damaged, animated or has too many pixels, or is
over 64 MB, is refused: use `foliwake asset add … --as-file` to keep it so.

Look at a video after the upload: the dashboard does not tell, as `foliwake asset add` does, that some browsers may not
play it. For a new version of a file that is no picture, use the [command line](#add-file) with `--update`.

### Kinds, sizes and checks {#kinds}

| Kind in the list | Files | Largest, unless the site says otherwise | What the server checks |
| --- | --- | --- | --- |
| Pictures | `.jpg`, `.png`, `.webp`, `.gif`, `.avif` | 20 MB, 40 megapixels | the whole picture; animated ones are refused |
| [SVG pictures](#svg) | `.svg` | 5 MB on every site | the whole file; scripts, animations and addresses of other files are refused |
| Recordings | `.mp3` | 20 MB | that it begins as an MP3 file |
| Videos | `.mp4` | 100 MB | the structure of the file ([not whether it plays](#videos)) |
| Texts | `.csv`, `.json`, `.txt` | 5 MB | that the whole file is UTF-8 text |
| Map data | `.geojson` | 5 MB | that the whole file is valid GeoJSON |
| Indexed data | `.fwix` | 100 MB | the whole file |
| Other files | anything else: PDF, 3D models, ZIP | 5 GB | nothing |

A file that fails its check is refused.
[This](#other-files) is how you keep it all the same.

The operator can [change these limits](/guide/configuration-storage#data-files), except the 5 GB and the 40
megapixels. A picture never has more than 64 MB.

### SVG pictures {#svg}

An SVG is a picture like any other: `![A stop sign](asset:signs/stop)`. Pages show the very file you uploaded, sharp at
every size, so there are no smaller versions of it. An item can have a PNG as one version and an SVG as the next.

An SVG can hold more than a drawing, so some files are refused, with the line that is in the way:

| What is said | What to do |
| --- | --- |
| It has a script, an animation or a part that is no SVG | Export it as *plain* or *optimised* SVG. |
| It names something outside the file | Embed the picture in the file. Turn lettering into paths. |
| It defines entities of its own | Export it without the data of the drawing program. In Illustrator, turn off **Preserve Illustrator Editing Capabilities**. |
| It gives no size | Give the `svg` element a `viewBox`, such as `viewBox="0 0 700 700"`. |
| It is compressed, or not UTF-8 | Save it as a plain `.svg` file in UTF-8. |

**Turn lettering into paths** when its look matters. A font that is not on the reader's device is replaced by another
one, and browsers can refuse a font inside the file.

A page keeps room for the picture from its `width` and `height`, or else from its `viewBox`. To show an icon with a
small `viewBox` larger, set the size in the style sheet of the site.

Social networks show no SVG. A page whose [`image`](/guide/head-and-social-previews) is one is shared with the picture
of the site, and `pageImage: first` passes over SVG pictures.

**An SVG that was added before as a download** stays one: pages link it. To show it, add the file again under another
name.

<a id="svg-command-line"></a>**Add SVG pictures in the dashboard**, up to 100 files at a time, or through the HTTP API.
The command line from npm does not know them yet:

- `foliwake asset add` keeps an `.svg` as a download, and the name stays taken.
- `foliwake dev` shows an SVG draft, but `asset drafts`, `send` and `review` do not take it.
- `foliwake dev --remote` shows no SVG picture of Media.
- `foliwake asset export` and `import` stop with an error when the catalog has an SVG picture, so you cannot
  [copy such a catalog](#copy) with them.

### Look at a file {#look}

Open a file in the list. You can look at its earlier versions too:

- **Pictures**: **Look closely** opens the picture over the whole window. Zoom with `+` and `-`, a pinch, or the wheel
  with `Ctrl`. The arrow keys change the picture and the version, and **Compare versions** puts two side by side. A
  picture over 1600 pixels is shown reduced.
- **Recordings and videos** have a player.
- **3D models** (`.glb`): press **Look at the model**. Drag or use the arrow keys to turn it, and zoom with `+` and
  `-`; `0` shows all of it again.
- **Drawings** (`.svg` files that are only downloaded) and **texts** are shown at once, a large drawing after a click.
  Of a text you see the first 64 KB, of a CSV file the first 50 rows as a table, and a JSON file that fits has a line
  for every value.
- **PDF** files open after a click, in the viewer of your browser.

**Full window** gives a model, a drawing, a text or a PDF more room; **Back to the details** or Escape returns. The
arrow beside a version downloads the file as it was uploaded, up to 200 MB. `foliwake asset fetch --item <name>`
fetches the current version of any size. Some files [cannot be shown](/reference/limitations#media-models).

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

A link to a video or a recording opens it in the browser, and the code of your site can make a [player](#site-code) of
it. A file of the kind "Other files" is only saved by the browser.

::: warning A published file is public
Any file but a picture is public once a page that links it is published, also when that page is restricted: anyone who
has the address can download it. The result of a preview names such pages. The originals of pictures stay private:
visitors get copies in the sizes a page needs, without the metadata of the original.
:::

## Change a file {#change}

### A new version {#new-version}

Open the picture, press **Replace…** and choose a file, or drop one on the open details. You see both pictures before
you save. The path, title, alt text and tags stay, and so does the earlier version. Then:

1. The new version is the current one in Media. **The live site and the preview do not change.**
2. **Pages** marks the pages that use the file with **Data updated**, also after a change of an alt text they took
   from Media. A page with another mark, such as **Changed**, keeps that one.
3. Preview these pages again: open each one from **Where it stands** and press **Update this page**. If the menu of a
   source in **Sources** offers **Update**, that does it for all its pages. (**Update preview** in Pages can be grey
   when no source has a new edit.)
4. Publish the pages. Visitors now see the new version.

You publish exactly what you reviewed. When somebody replaces the file between your preview and your publication, the
version from your preview goes live, and the newer one waits for the next preview. Only a publication without a
preview, from the command line, takes the version of that moment.

Two cases to know:

- Releasing [new site code](/guide/code-rollout) through a preview rebuilds every live page with the current versions,
  so it can bring new versions live too. That preview names the pages where it happens.
- Going back to an earlier release of the site brings back the versions it had. Media itself stays as it is.

To go back to an earlier version, press **Restore** beside it. It becomes a new version with the old picture. To
change the picture on one page only, add it under a new name and use that name there.

### Where a file is used {#uses}

**Where it stands**, in the details, names the pages of the live site and of the preview that use the file, at most
200, and the version each one shows. It marks a page that is no longer in its source, since a new preview does not
change it. It does not know pages that were never previewed, nor drafts on a computer.

### Files on no page {#on-no-page}

**On no page** lists the files that no page of the live site and no page of the preview uses, the largest first. Files
with a version of the last seven days stand apart, since their page may not be previewed yet. You can combine it with
a folder, a kind and a tag, not with the search, **No alt text** or the trash. When the live site or the preview
cannot be read, it says **No list**: that does not mean that every file is in use.

**It does not prove that a file is not needed.** Under **What was not looked at** you find the places where it may
still be in use: data fields, collections, narration, the code of the site, branch previews, drafts, former releases,
and addresses that somebody wrote by hand.

### Rename or move {#rename}

Press **Rename or move…** and write the new path. The former path goes on working, so no page has to change. No other
file can have it.

### The trash {#trash}

Press **Move to trash…** for a file nobody needs. While a page of the live site or the preview uses it, this is
refused and the pages are named. Take the file off them, preview and publish, then try again.

Nothing is deleted. A file in the trash keeps its versions, its texts and its names. To get it back, open **Trash**
below the folders, then the file, and press **Restore from the trash…**.

No page can newly use a file in the trash: its sync or preview is refused, with the command that restores the file. A
rollback can bring back pages that use it, and they work. The trash cannot be emptied, so its files keep their space.

## From the command line {#working-folder}

You need the [`foliwake` command](/guide/quickstart#install-the-cli) from npm, 0.30.0 or newer. Sign in once:

```bash
foliwake login https://foliwake.example
```

A developer or admin links the project folder to the site, and the commands then know the site:

```bash
foliwake site link my-site
```

An author cannot link a folder. Add `--site my-site` to each `asset` command instead, and `--server <address>` if you
are signed in to several servers.

### Add a file {#add-file}

```bash
foliwake asset add arm.png --as signs/left-arm --alt "A driver signals a left turn"
foliwake asset add interview.mp3 --as voice/interview --title "The interview"
foliwake asset add interview-2.mp3 --as voice/interview --update
```

The command prints the line to put on a page. `--update` adds a new version under the same name. When an upload breaks
off, run the same command again.

`foliwake asset trash <name>` puts a file in the trash, `foliwake asset ls --trash` lists what is there, and
`foliwake asset restore <name>` brings it back.

### Try a picture as a draft {#draft-pictures}

Write the reference on the page, then save the picture under the same name in the folder `.foliwake/drafts` of your
project: `.foliwake/drafts/signs/left-arm.png` is the draft of `asset:signs/left-arm`.

`foliwake dev` shows it at the next page load, and with `--watch` each time you save another attempt. It runs in
Docker and does not know your sign-in: pictures that are only in Media are placeholders there, and links to files of
Media lead nowhere.

**Only you see drafts.** A page with a new name cannot be previewed before you send its draft, and a changed draft
that you forgot to send leaves the old picture on the site. Only pictures can be drafts.

### See what is not sent yet {#drafts}

```bash
foliwake asset drafts
```

It prints the state of each draft and the command that sends it:

| State | It means |
| --- | --- |
| new | Media has no picture of this name yet. |
| different | Media has another picture of this name. |
| matches version 2 | Your file is the current version, or an earlier one. To go back to an earlier one, restore it in Media. |
| not verified | The server gave no answer, or cannot tell all earlier versions. |
| invalid | The file cannot be used: for example it is too large, a symbolic link or wrongly named, or there are two for one name. |

### Send drafts {#send}

<a id="usage"></a>Before you replace a picture, see which pages use it. For a name that is new, skip this.

```bash
foliwake asset usage signs/left-arm
```

This names the pages of the live site and the preview. It cannot see pages that were never previewed.

**One picture**: run the command that `asset drafts` printed. It asks first when it knows that several pages use the
picture, but do not rely on that: look at the usage yourself.

**Several pictures**: look at them side by side in your browser.

```bash
foliwake asset review
```

It shows each draft beside the version it replaces, on this computer only. Choose what is good, and give new pictures
a title, an alt text and tags. Then it writes the list `batch.json` and shows the command that sends it. Copy that
command as it is: it has the SHA-256 of the list, and `--all-pages` where not every page could be known.

The command looks again before it sends. When a draft or a picture in Media changed, or it finds another page that
uses the picture, it sends nothing and says why. If one picture fails later, during the sending, the others stay sent.
Run the same command again for the rest.

Drafts stay in their folder until you remove them. Now [preview and publish](/guide/preview-publish) the pages.

### In a script {#scripts}

- `asset drafts` exits with 0 only when every draft is in Media.
- `asset send --list batch.json --approved <SHA-256>` exits with 0 only when Media shows every picture of the list. To
  replace pictures with the command from npm it needs `--all-pages` too. `asset send --save batch.json` writes such a
  list without a browser, and `--dry-run` checks one. Both send nothing, also when they exit with 0.
- `asset add --update` can need `--all-pages`, since nobody can be asked.

Each command has `--json`. All flags are in the [CLI reference](/reference/cli).

## Videos {#videos}

Once [videos are allowed](#before-you-begin), add one like any other file:

```bash
foliwake asset add turn.mp4 --as video/turn --title "A left turn"
```

- Foliwake sends the file as you uploaded it. It converts nothing and makes no poster picture, subtitles or smaller
  versions.
- The check does not tell whether a browser can play the video. Look at it in Media first. `asset add` warns when the
  pictures are not H.264, which some browsers do not play, and when the video would start late.
- A Cloudflare Worker sends files of at most 100 MiB, unless it [allows
  more](/guide/deploy-cloudflare-worker#largest-file).


## Copy the catalog to another site {#copy}

```bash
foliwake asset export ../media-copy
foliwake asset import ../media-copy --site new-site --dry-run
foliwake asset import ../media-copy --site new-site
```

`export` writes the current version of every file into a new folder, with a list of names, titles, alt texts and tags.
The trash and earlier versions are left out. After a stop, the same command goes on.

`import` shows a plan and asks before it adds the files under the same names. Scripts pass `--yes`. It only adds: a
name that the site has already is left alone. It exits with 1 when a file of the list is not on the site under its
name in the end.

Neither command works yet for a catalog with [SVG pictures](#svg-command-line).

**Read the notes of the plan, and preview all pages before you switch to the new site.** A page may use a name that
did not come along:

- at most 50 former names of a file are copied, and one that the new site uses for another file is left out;
- ids do not come along: a page with `asset:~as_…` needs the path instead.

## For the code of the site {#site-code}

A link to a file is an ordinary `<a>` that says what it leads to:

```html
<a href="/media/<hash>.mp3" type="audio/mpeg" data-file="audio" data-file-name="interview.mp3">Listen</a>

<a href="/media/<hash>.fwdl" type="application/octet-stream" data-file="file" data-file-name="engine.pdf"
   download="engine.pdf">The manual (PDF)</a>
```

- A [data file](/guide/data-files) beside a page gets the same link, so one code serves both. A video
  has `type="video/mp4" data-file="video"`. In Media only videos have to be allowed; data files beside pages need the
  [`files` setting](/guide/configuration-storage#data-files).
- Go by `data-file`, and take the address from `href`: `foliwake dev` has addresses of another form.
- The file name is the last part of the name on the page, with the extension of the file, also after a rename in
  Media.

## When something does not work {#messages}

| Message | What to do |
| --- | --- |
| `CONTENT_ASSET_UNKNOWN` | Media has no such name. After a sync the message suggests the nearest ones. |
| `CONTENT_ASSET_TRASHED` | The file is in the trash. The message has the command that restores it. |
| `CONTENT_ASSET_KIND`: … is a picture, and a link takes a file | Show the picture: `![…](asset:…)`. |
| `CONTENT_ASSET_KIND`: … an image is needed here | Remove the `!` to link the file. |
| `CONTENT_ASSET_NOT_LINKED` | The link stands where the page does not show it, for example in a table cell beyond the last column. Move it. |
| `CONTENT_ASSET_UNCHECKED` | A warning: nobody could be asked about the names, so you see placeholders. With the npm command this is normal. Else link the folder or sign in, as the message says. |
| `PUBLISH_BINDING_UNAVAILABLE` | Preview the page again. If the message says that the storage no longer holds a file, see below. |
| `PUBLISH_DATA_LIMIT`: … the Worker that delivers this site sends files of at most … | Link a smaller file, or [state a larger limit](/guide/deploy-cloudflare-worker#largest-file). |

**A file is gone from the storage.** It can stop the publication of other pages too.

When you still have exactly the file of the current version, the item, its versions and its pages stay as they are:

- A picture: open it in Media, choose **Replace…**, take the same file and **store it again**.
- Any other file: open it in Media, press **Store the file again…** and choose the file. The dashboard compares it
  first, and says so when it is another one. Then press **store it again**.
- With the command line: `foliwake asset add <file> --as <name> --update`, with `--as-file` when you added it so. It
  says that the file was stored again. Another file becomes a new version. This needs the command 0.31.0 or newer.

Without the file, whoever runs the server can restore the object from a backup of the bucket.

## With the engine from a checkout {#checkout}

If you run Foliwake [from a checkout](/reference/limitations#installing), its `foliwake` can read the pages in your
folder. It does more than the command from npm:

- `foliwake dev` shows the pictures of Media too, once the folder is linked and you are signed in. A corner of the
  page lists the drafts in use. It fetches a linked file when the browser first asks for it. For a file over 200 MB,
  run `foliwake asset fetch --item <name>` first.
- `foliwake asset usage` also names the places in your folder, with file and line.
- <a id="check"></a>`foliwake asset check` looks up every `asset:` name in your pages, and prints each wrong or former
  one with its places. Run it after you sent your drafts and before a preview. It exits with 0 when no name is wrong
  and everything was checked.
- <a id="unused"></a>`foliwake asset unused` lists the files on no page of the live site, the preview and your folder.
  As with [On no page](#on-no-page), it is no list of files that can go. It exits with 1 when it could not look at
  everything.

With the command from npm, `asset check` checks nothing and `asset unused` knows the pages of the server only. Both
exit with 1.

When `foliwake dev` cannot send a linked file, the terminal says why. Check the connection and your sign-in, then load
the page again; if the server is busy, wait a moment.

### Keep drafts in another folder {#drafts-folder}

A draft may be the only copy of a picture. If the folder of the site code is sometimes deleted, name another folder in
the site entry of `foliwake.config.json`, relative to that file:

```json
"draftPicturesDir": "../lessons/.foliwake/drafts"
```

- Inside the content folder, choose a hidden folder (a name that starts with a dot). A plain one is refused, because
  its pictures could be taken for content.
- New projects keep `.foliwake/` out of Git. For a folder in another repository, add it to `.gitignore` there.
- Move the drafts from the former folder yourself.
- Do not use this setting with the command from npm: `asset drafts` then refuses, and Docker sees the project folder
  only.

## Limits {#limits}

- The dashboard replaces and restores versions of pictures only.
- A page always gets the current version at its preview: a reference cannot name an earlier one.
- Several files cannot be changed or put in the trash at once.

The [limitations](/reference/limitations#media-catalog) have the rest.
