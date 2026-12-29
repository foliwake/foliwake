# Data files

A page can link a file that lies beside it: map data, a recording, a table or a video. This page says which kinds there
are, what is checked, and what to do with large ones.

A file that several pages use, or that you want to replace in one place, can live in [Media](/guide/media) instead.

## Link a file beside a page {#beside-a-page}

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

A link to a kind of file that the site does not allow gives the warning `CONTENT_DATA_NOT_ALLOWED`, or an error in a
block. It names the file, its kind and the setting to write.

## Indexed files {#indexed-files}

A `.fwix` file holds many records sorted by key, built from CSV or JSONL with `foliwake index build` ([commands](/reference/cli)). Code on the page reads the index and then single blocks with byte-range requests, so a lookup costs a few kilobytes, not the file. Link it like any data file: `[All games](./data/games.fwix)` becomes a link with `type="application/vnd.foliwake.fwix" data-file="indexed" data-file-name="games.fwix"`. Foliwake reads every block before it accepts the file, so a damaged one is a page problem; `foliwake index verify` runs the same check on its own. Of a file over 64 MiB `page check` compares only the size and SHA-256 with the pointer and checks the first 64 KiB, and it says so: the server checks the whole file when you add it, and `foliwake index verify` does on your computer. A published file is public as a whole: anyone with its address can read every record. Raise `maxReleaseBytes` when a file and the other data files of a release pass 50 MB, or put the file behind a pointer. A file over 64 MiB always goes behind one: run `foliwake asset add content/data/games.fwix`, wait while the server checks all of it (minutes for gigabytes), and commit `games.fwix.ptr`; above 100 MB raise `files.limits.indexed.maxBytes` first. If the site is delivered by a Cloudflare Worker, deploy the Worker of this version before you allow the kind.

### Read records on a page {#read-indexed-files}

To read records on a page, use `@foliwake/client/indexed-file` from npm (0.16.0 and
later). A block finds the file by its link, and each call fetches only the blocks it needs:

```js
import { dataLinks, openIndexedFile } from '@foliwake/client/indexed-file';

const link = dataLinks(block).find(({ name }) => name === 'games.fwix');
const games = await openIndexedFile(link.url);
const page = await games.prefix([], { limit: 20 });
console.log(page.rows);
```

### Build an index without a checkout {#index-build-in-docker}

`index build` and `index verify` belong to the engine, not to the npm package.
Without a checkout, run them in a container of the image, in your project folder:

```sh
mkdir -p content/data     # the folder of the new file must exist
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

### Indexed files over 8 MiB are sent in parts only {#large-indexed-files}

The site, its previews and `foliwake dev` answer a request for such a file only when it asks for one byte range with both ends, at most 2 MiB (`Range: bytes=0-65535`). Any other form of `GET` is refused with `403`: opening the link, a download, `bytes=0-`, several ranges. A range that starts past the end is `416`, `HEAD` gives the size, and a matching `If-None-Match` on an allowed request is `304`. Code on the page that reads the index and single blocks needs nothing more. Browsers and caches do not keep the parts. This prevents downloads in one go; it does not protect the data: a visitor can still copy the file piece by piece, so publish only what everybody may have. To slow such copying down, limit the request rate per address in the proxy or CDN in front of Foliwake; Foliwake itself does not count requests. To offer the data as a download, publish an export (CSV, for example) as a file of its own. `foliwake asset fetch` still downloads the whole file for a signed-in user who may read the site's files. There is no setting for these sizes.

## Videos {#videos}

`[Watch the turn](./clips/turn.mp4)` becomes a link with `type="video/mp4" data-file="video"`, from which code of your site can make a player. Foliwake plays what you uploaded: it converts nothing and makes no small picture of it. Export for browsers: H.264 pictures and AAC sound play everywhere, and an index at the start (often called "fast start" or "web optimized") lets the video begin sooner. A file with another codec is accepted, and some browsers will not play it. Before you allow the kind, read [what has to be updated first](/guide/configuration-storage#videos).

## Large files behind a pointer {#pointers}

A file can live in the site's store instead of the folder or repository: `foliwake asset add content/audio/chapter-1.mp3` uploads it to the server (signed in with `foliwake login`; the site is the folder's link or `--site`) and, once the server has it, writes `chapter-1.mp3.ptr` beside it and adds the file to that folder's `.gitignore`, unless Git ignores it already. Commit the small pointer; the page keeps linking `./audio/chapter-1.mp3`. When the file changes while it is uploaded, no pointer is written: run the command again. The `asset` commands are meant for the folder you run them in: they refuse a path that leads out of it, also through a symbolic link, and a content folder or a file that is itself a link. They check this before they start, so do not change the folder while one runs ([what they do not notice](/reference/limitations#asset-commands-races)). A file behind a pointer counts against its kind's limit but not against the release's 50 MB. Preview and publish check that the server holds it (`CONTENT_POINTER_BLOB_MISSING` otherwise: run `foliwake asset push`). `foliwake asset push` uploads every data file over 256 KiB of a folder and the missing files of its pointers, reading only files that changed since it last hashed them (`--verify` reads them all); `foliwake asset status` lists the pointers and what the server has; `foliwake asset fetch --beside` downloads the files back next to their pointers.
