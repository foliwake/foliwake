# CLI reference

Every `foliwake` command. Most are thin wrappers over one `foliwake-core` operation; `preview` and `publish` outside a linked project folder still call the engine directly until they move onto core (in a linked folder they are `project preview` and `project publish`, on core), and the server processes are listed in their own section. The command sections below are generated (`pnpm cli:reference`); do not edit them by hand.

## How every command works

**Configuration file.** A command that acts on a site locally reads a project configuration, in this order: `--config <file>`, then `FOLIWAKE_CONFIG`, then `foliwake.config.json` in the current folder (not its parents). A file found in the folder that names credentials, storage or remote addresses is used only after you trust it on this computer with `foliwake config trust`; any change to the file makes it untrusted again. A minimal project file (code and local content only) needs no trust; it serves `dev` and `page check`, and work on a bucket refuses it with `SITE_HAS_NO_STORAGE`. Without a configuration the command stops with `CONFIG_REQUIRED`. To create one, run `foliwake create`, or `foliwake admin --config foliwake.config.json --create`, or follow the [quickstart](/guide/quickstart). See [configuration and storage](/guide/configuration-storage).

**Server.** Commands with a `--server` flag can run against a Foliwake server instead. They go to `--server`, or to the local configuration named by `--config` (not both), else to the one named by `FOLIWAKE_CONFIG` unless `FOLIWAKE_SERVER` is set too, else to `foliwake.config.json` in the current folder when you give `--content`, else to the server of the folder's `.foliwake/connection.json`, else to `FOLIWAKE_SERVER`, else to `foliwake.config.json` in the current folder, else to your default server: the first one you signed in to, unless you chose another. So a server named in CI or inside the Docker image is reached, although the image offers its own configuration to its commands. In CI, set `FOLIWAKE_SERVER` and `FOLIWAKE_TOKEN`. See [accounts, roles and sign-in](/guide/accounts#sign-in-from-the-cli).

**`--site <id>`.** The site, from the configuration. It can be left out when the file lists one site. An empty `--site` or `--config`, as an unset variable in a script gives, is refused with exit code 2 (only for `create`, an empty `--site` means that there is none).

**`--json`.** Prints the operation's answer as JSON instead of text. An error is JSON too: `{"error": {"code", "message", "category", "retryable"}}`.

**`--input '<json>'`.** The whole input of the operation, for what flags cannot express; it replaces the other input flags. The operation's own schema checks it, and an unknown key is refused.

```bash
foliwake site status --input '{"site":"mysite"}' --json
```

**`--debug`.** Prints on stderr what an answer leaves out: the underlying error with its paths, and why a plugin failed. This text can hold paths and secrets; do not paste it into a ticket unread.

**Exit codes.**

| Code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | The operation failed, `page check` found errors, or `source plugins` found problems |
| 2 | The command line is wrong: an unknown flag, a missing argument, or a write without what it expects |
| 3 | A write to live committed, but its cache refresh was still pending when the wait ended (`release rollback`, `code release`, `code rollback`, `code prepare` making release 1, `page unpublish`, `migration commit`, `operation recover --wait`); `operation recover --wait` finishes it |
| 130 | Cancelled with Ctrl+C (`create`) |

**What a write expects.** A command that changes what visitors or reviewers see names what it saw, and is refused when that changed meanwhile: the live release (`--expect sr_…`, or `--latest-live` to read it once now), the reviewed preview (`migration commit --expect sr_…@cd_…`), or a branch's selection (`--expect sel_…`, `none` for no preview, `--latest-selection`, or a deployment's `--sequence`). Writes that change neither take none: `code prepare` (a new immutable code release; on a site without a live release it is the exception that changes live, since it makes release 1), `source sync`, `branch bootstrap` (only creates the default branch), `site adopt` and `source adopt-pages` (bind or assign only what is unowned).

**Long operations.** Writes answer the operation (`--json` prints it: its `kind`, `state`, `steps`, `delivery`, `result` and `error`); the command follows it to its end. `operation get|list|recover` look at it later.

## Commands

<!-- commands -->

### `foliwake account bootstrap`

Create the first account of this server (admin of the default organisation) and print its sign-in link

```text
foliwake account bootstrap [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--email <value>` | e-mail address of the owner |
| `--json` | Format output as json. |
| `--public-origin <value>` | where browsers reach this server (default: $FOLIWAKE_PUBLIC_ORIGIN) |

```bash
foliwake account bootstrap --email owner@example.com --public-origin https://foliwake.example
```

### `foliwake account invite`

Invite an e-mail address into an organisation with a role (accepted when it signs in, within 7 days)

```text
foliwake account invite [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--email <value>` | e-mail address to invite |
| `--json` | Format output as json. |
| `--live` | a developer may also release to live |
| `--org <value>` | organisation |
| `--public-origin <value>` | where browsers reach this server (default: $FOLIWAKE_PUBLIC_ORIGIN) |
| `--role <value>` | role in the organisation |
| `--site <value>` | only this site of the organisation (repeat for several; default: all of them) |

```bash
foliwake account invite --email author@example.com --role author
foliwake account invite --email dev@example.com --role developer --live --org acme --site acme-docs
```

### `foliwake account keys create`

Make a CI key: it may only deploy code and update branch previews of the named sites (role ci); shown once, kept as a hash (core account.keys.create)

```text
foliwake account keys create [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--label <value>` | what the key is for, e.g. the pipeline (shown in `account keys list`) |
| `--org <value>` | the organisation of the sites (default: the only one you administer) |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | a site the key may release code of (repeat for several) |

```bash
foliwake account keys create --site my-site --label "GitHub Actions" --server https://admin.example.com
```

### `foliwake account keys list`

Your signed-in computers and the CI keys of the organisations you administer; never a key itself (core account.keys.list and account.keys.ci)

```text
foliwake account keys list [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |

```bash
foliwake account keys list
foliwake account keys list --json
```

### `foliwake account keys revoke`

Revoke a key at once: a CI key of an organisation you administer (ci_…), or one of your signed-in computers (key_…). It cannot be undone, so it asks first (core account.keys.revoke)

```text
foliwake account keys revoke [KEY] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--yes` | do not ask; required without a terminal and with --json |

```bash
foliwake account keys revoke ci_0123456789abcdef
foliwake account keys revoke ci_0123456789abcdef --yes   # scripts
```

### `foliwake account link`

Print a one-time sign-in link for an account or an invited address (a server without mail)

```text
foliwake account link [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--email <value>` | e-mail address of the account, or one with an open invitation |
| `--json` | Format output as json. |
| `--public-origin <value>` | where browsers reach this server (default: $FOLIWAKE_PUBLIC_ORIGIN) |
| `--return-to <value>` | path to open after signing in |

```bash
foliwake account link --email author@example.com
```

### `foliwake art pull`

Copy the Drive art folder of a git-markdown source into a local folder (only changed files)

For a git-markdown source with "driveImages" (lesson text in Git, images in a Google Drive folder): copies the pictures a sync would read into your working copy, so `foliwake dev`, `page check` and Markdown editors show them. Run it in the source's pages folder of your Git working copy (or name it with --root): - art keys (`![alt](art:<key>)`): every variant of every key of the art manifests (the shared library in the Drive art folder and the repository's own manifest in --root) goes to "&lt;root&gt;/_art/&lt;variant&gt;/&lt;key&gt;.&lt;ext&gt;", where the engine resolves a key by the page's country, else "default"; --country limits it to the default pictures and those countries; - relative paths below the prefix: the whole Drive art folder goes to "&lt;root&gt;/&lt;prefix&gt;" (e.g. ./art), or --to. Both folders belong in .gitignore. It uses the source's settings and credentials from the project configuration (the credential variables must be set in this environment) with the read-only Drive scope, and checks every download against Drive's checksum or the manifest's. A second run downloads only files whose Drive ID or checksum changed; the record of what it wrote is ".foliwake-art.json" in each folder. A file that is no longer in Drive is removed only when this command wrote it and it is unchanged on disk; nothing outside the two folders is touched, and a file changed locally is kept and reported. Shortcuts, Google files, other file types, hidden or unsafe names, duplicate names and keys that cannot be resolved are skipped and listed, as a sync would refuse them. Exit status 1 when a file could not be downloaded.

```text
foliwake art pull [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--country <value>` | art keys: only the default pictures and this country's overrides (repeatable; default: all) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--root <value>` | the source's pages folder in your working copy (default: this folder) |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |
| `--source <value>` | the git-markdown source with "driveImages" |
| `--to <value>` | the folder of the path mirror (default: &lt;root&gt;/&lt;prefix&gt;, e.g. ./art) |

```bash
foliwake art pull --source lessons
foliwake art pull --source lessons --root ../site-lessons --country ge
```

### `foliwake asset add`

Put pictures, and any file you name, into the media catalog; upload data files and write a pointer beside each

A picture (jpg, png, webp, gif or avif, still) becomes an item of the media catalog, named by its path below content/ without the extension, or by --as; nothing is written in the project. Any other file becomes an item when --as names it: a recording (mp3), a video (mp4) or a data file (geojson, csv, json, txt, fwix), which the server checks, or a file of any other type, which is only downloaded and which nobody checks. --as-file keeps a file of a known type as such a download too. A video needs a site that allows videos (files.allow); it is checked here before it is sent, and never becomes a download by itself. The same file again changes nothing, but is sent again when the server has lost it; its words change only with --update. Another one under a name that is there needs --update and becomes its new version, when it is of the same kind. When several pages show the picture, they are named, and a terminal asks before all of them change; without a terminal --all-pages is needed. A file outside this folder is refused, but for a picture in the drafts folder of the project. For a data file without --as, a pointer (&lt;file&gt;.ptr) stands for a large file in a source: commit the pointer, not the file. The file is always read and hashed again; the pointer is written only after the server said the file is stored. An interrupted upload goes on from the part the server has when the command runs again.

```text
foliwake asset add [flags]
```

| Flag | Description |
| --- | --- |
| `--all-pages` | with --update: also when several pages show the picture; all of them get the new one |
| `--allow-duplicate` | a second item over a file that is in the catalog already |
| `--alt <value>` | what the picture shows, for people who do not see it |
| `--as <value>` | the name of the file in the catalog, for example signs/left-arm |
| `--as-file` | with --as: keep the file as it is, unchecked and only to be downloaded, whatever its type |
| `--config <value>` | project configuration whose drafts folder may have the picture (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |
| `--tag <value>` | a tag (may be given several times) |
| `--title <value>` | its title (default: the last part of its name) |
| `--update` | where the name shows another file: add this one as its new version |

```bash
foliwake asset add left-arm.png --as signs/left-arm --alt "A driver signals a left turn"
foliwake asset add manual.pdf --as manuals/engine --title "Engine manual"
foliwake asset add turn.mp4 --as video/turn --title "A left turn"
foliwake asset add content/maps/basemap.mp3
```

### `foliwake asset check`

Whether every asset: name in the working files here leads to something in the media catalog

Reads the pages of the project here with the Foliwake engine on this computer, by the rules of a preview, and asks the catalog of the site about every name in them. A wrong name is told once, with each file and line. The files are read in a linked folder too, where `page check` checks the copy on the server. A name that only a draft here has is a problem, since a preview refuses it. Nothing is changed. Exits 0 when everything was checked and nothing is wrong; warnings alone and former names are not wrong. Exits 1 otherwise, also when something could not be checked.

```text
foliwake asset check [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration of the working files (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json) |
| `--content <value>` | read the working files of this folder instead of the project's content sources |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset check
foliwake asset check --json
```

### `foliwake asset drafts`

The draft pictures of this project beside the media catalog, and how to send them

A picture saved as .foliwake/drafts/signs/left-arm.png is a draft of asset:signs/left-arm: `foliwake dev` shows it before it is in the media catalog. A project may name another folder for its drafts ("draftPicturesDir" in its configuration); only the Foliwake engine reads that. Each draft is new, different, matches version N, not verified or invalid; one that can be sent has its command. Nothing is sent or removed. Exits 1 unless every draft matches and none is left in the usual folder of a project that names another one. Pictures are not decoded here: a broken or animated one is found by `foliwake dev` and refused on upload.

```text
foliwake asset drafts [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration whose drafts are meant (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset drafts
foliwake asset drafts --json
```

### `foliwake asset export`

Copy the files of the media catalog into a new folder, with a list of their names and texts

The folder gets the file of the current version of each item as `<name>.<ext>`, and `_media.json` with name, kind, title, alt texts, tags, former names and SHA-256 of each. It must not exist yet: the work is done in `<folder>.unfinished`, which gets the name when every file is there and checked, or, with --accept-missing, all but those the server lost. After a stop the same command goes on in it. Exits 1 when the export is not finished.

```text
foliwake asset export [FOLDER] [flags]
```

| Flag | Description |
| --- | --- |
| `--accept-missing` | finish without the files the server does not have any more; the list marks them |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset export ../media-2026-12-27
```

### `foliwake asset fetch`

Download the files a folder's pointers stand for into the local cache, or the file of a media catalog item

```text
foliwake asset fetch [FOLDER] [flags]
```

| Flag | Description |
| --- | --- |
| `--beside` | also write each file beside its pointer (never over an existing file) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--file <value>` | only the pointer of this file (the path without .ptr) |
| `--item <value>` | instead: the current file of this item of the media catalog, into the cache and into the folder you are in |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |
| `--to <value>` | with --item: the new file, inside this folder (default: the last part of its name, with its extension) |

```bash
foliwake asset fetch
foliwake asset fetch --file content/a.mp3 --beside
foliwake asset fetch --item manuals/engine
```

### `foliwake asset import`

Add the files of an export to the media catalog of a site, under the same names

Reads a folder of `foliwake asset export`, checks it and shows a plan before anything is sent. It only adds: an item of the site that has one of the names is left as it is. New items get title, alt texts, tags and former names. After a stop the same command on this computer goes on with what nobody changed since. Exits 1 when a file of the list is not in the site under its name.

```text
foliwake asset import [FOLDER] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--dry-run` | only show the plan |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |
| `--yes` | do not ask (scripts) |

```bash
foliwake asset import ../media-2026-12-27 --site new-site --dry-run
foliwake asset import ../media-2026-12-27 --site new-site
```

### `foliwake asset ls`

The items of the site's media catalog: pictures, recordings, videos, data files and downloads

Look here before you add a file that may be there already. --query finds a text in a name, title, alt text or tag, whatever its case. Items in the trash are listed only by --trash.

```text
foliwake asset ls [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--folder <value>` | only items below this folder, subfolders included |
| `--json` | Format output as json. |
| `--query <value>` | only items with this text in their name, title, alt text or tags |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |
| `--tag <value>` | only items with this tag (several: with all of them) |
| `--trash` | the items in the trash instead, the last one put there first |
| `--type <value>` | only items of this kind; file: one that is only downloaded |

```bash
foliwake asset ls --folder signs
foliwake asset ls --query "left turn" --json
foliwake asset ls --type file
foliwake asset ls --trash
```

### `foliwake asset mv`

Rename or move an item of the media catalog; its old name still finds it

```text
foliwake asset mv [NAME] [TO] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset mv signs/left-arm maneuvers/left-arm
```

### `foliwake asset push`

Upload the large files and the missing pointed files of a folder; write their pointers

Data files larger than --assets-over (256 KiB by default) go by pointer. A file whose size, timestamps and inode are unchanged since it was hashed is not hashed again; --verify hashes every file. A pointer file is written only from bytes read again at that moment, and an upload reads what it sends: both are counted apart. With --images each picture of the folder also becomes an item of the media catalog, named by its path in the folder without the extension; a picture that is there already changes nothing, but is sent again when the server has lost its file.

```text
foliwake asset push [FOLDER] [flags]
```

| Flag | Description |
| --- | --- |
| `--all-pages` | with --update: also pictures that several pages show; all of them get the new one |
| `--allow-duplicate` | with --images: a picture that another item shows gets an item of its own |
| `--assets-over <value>` | files larger than this many bytes go by pointer |
| `--debug` | print the underlying error, paths included, on stderr |
| `--images` | also put the pictures of the folder into the media catalog |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |
| `--update` | with --images: a changed picture becomes the new version of its item |
| `--verify` | read and hash every file; trust no cached hash |

```bash
foliwake asset push
foliwake asset push content --verify
foliwake asset push --images
```

### `foliwake asset request`

What became of a change of the media catalog whose answer was lost

```text
foliwake asset request [ID] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset request rq_20260105T100000Z_2c3d4e5f6a7b
```

### `foliwake asset restore`

Take an item out of the trash of the media catalog, with its names and versions

```text
foliwake asset restore [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset restore signs/left-arm
```

### `foliwake asset review`

Look at the draft pictures in your browser, choose, and get the list that `asset send` takes

Opens a page on this computer with every draft that `asset send` would list, beside the version it replaces. Choose what is good; the page then writes the same list as `asset send --save` and shows the command that sends exactly this list. The page sends nothing and asks nobody but this command. The command ends when the list is written, with Ctrl-C, or five minutes after the page was closed. Exits 1 when no list was written.

```text
foliwake asset review [NAMES] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration whose drafts are meant (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--open` | open the page in your browser |
| `--out <value>` | write the list to this new file |
| `--port <value>` | the port of the page (default: a free one) |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset review
foliwake asset review signs/left-arm signs/stop --out signs.json
```

### `foliwake asset send`

Send the draft pictures that you approved together: first a list of them, then exactly that list

`--save` writes a list of the drafts named, or of all that are new or different, shows what each would do and sends nothing. Take out of the list what you do not approve, and fill in title, alt text and tags of new pictures. `--list` compares the list with the drafts, the catalog and the pages: when anything is not as listed, nothing at all is sent. A terminal asks; without one, --approved takes the SHA-256 that --dry-run prints. Drafts stay where they are, and no page is published. After a stop the same command sends the rest. Exits 1 unless the catalog shows every picture of the list under its name.

```text
foliwake asset send [NAMES] [flags]
```

| Flag | Description |
| --- | --- |
| `--all-pages` | with --list: also replace pictures of which not all pages are known |
| `--approved <value>` | with --list: do not ask, the list with this SHA-256 is approved (scripts) |
| `--config <value>` | project configuration whose drafts are meant (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--dry-run` | with --list: only check it and print its SHA-256 |
| `--json` | Format output as json. |
| `--list <value>` | send the pictures of this list |
| `--save <value>` | write the list to this new file; nothing is sent |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset send --save batch.json
foliwake asset send signs/left-arm signs/stop --save batch.json
foliwake asset send --list batch.json --dry-run
foliwake asset send --list batch.json
```

### `foliwake asset show`

One item of the media catalog: its texts, former names and versions

```text
foliwake asset show [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset show signs/left-arm
```

### `foliwake asset status`

The pointers of a folder: stored, missing or refused; cached locally; unused

```text
foliwake asset status [FOLDER] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset status
```

### `foliwake asset tag`

Add tags to an item of the media catalog, or remove them

```text
foliwake asset tag [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--remove <value>` | a tag to remove (may be given several times) |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset tag signs/left-arm maneuvers signals
foliwake asset tag signs/left-arm --remove draft
```

### `foliwake asset trash`

Put an item of the media catalog in the trash; asset restore takes it out again

An item in the trash is in no list and no page can newly show it. Nothing of it is removed: it keeps its names and versions, and no other item can have them. The server refuses while a page of the live site or the preview shows it, and names pages. Afterwards the working files here that still name it are listed, when the Foliwake engine is on this computer. `asset ls --trash` lists the trash.

```text
foliwake asset trash [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset trash signs/left-arm
foliwake asset ls --trash
```

### `foliwake asset unused`

Items of the media catalog that no checked page names (live, the preview, the working files here), largest first

The server tells the items that no page of the live site and the preview shows. Those that the working files of the project here name are left out, also by a former name or ~&lt;id&gt;; only the Foliwake engine on this computer reads them, and the project must be linked to the site. The largest item comes first. The answer says which pages were checked and what was not looked at: it is no list of items that may be deleted. Nothing is changed. Exits 0 when all of these pages were read, whatever the list holds. Exits 1 when some were not, when the site has no pages, or when there are more items than one answer holds.

```text
foliwake asset unused [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration of the working files (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json) |
| `--content <value>` | read the working files of this folder instead of the project's content sources |
| `--debug` | print the underlying error, paths included, on stderr |
| `--folder <value>` | only items below this folder, subfolders included |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |
| `--tag <value>` | only items with this tag (several: with all of them) |
| `--type <value>` | only items of this kind; file: one that is only downloaded |

```bash
foliwake asset unused
foliwake asset unused --folder signs --type image
foliwake asset unused --json
```

### `foliwake asset usage`

Which pages use a picture of the media catalog: live, in the preview and in the working files here

Look here before you change a picture: another version of it changes every page that uses it. The server names the pages of the live site and the preview. In a project folder, with the Foliwake engine on this computer, the working files are read too, with file and line, also where they use a former name or ~&lt;id&gt;. What could not be looked at is said. Exits 1 when the catalog has no such name, the server gave no answer or the project here could not be read.

```text
foliwake asset usage [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration of the working files (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json) |
| `--content <value>` | read the working files of this folder instead of the project's content sources |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--server <value>` | the server (default: the folder's link, $FOLIWAKE_SERVER, your default server) |
| `--site <value>` | the site's id (default: the folder's link, .foliwake/connection.json) |

```bash
foliwake asset usage signs/left-arm
foliwake asset usage signs/left-arm --json
```

### `foliwake blocks new`

Create a block: components/&lt;name&gt;/ with its definition, stylesheet and optionally JavaScript and examples

Writes `components/<name>/<name>.json` (a title and text, with labels and `$schema`), `<name>.css` (in `@layer blocks`, scoped to `[data-component="<name>"]`, using the site's CSS variables) and, with --js or --react, `<name>.js` using block-kit (`import { defineBlock, html } from '@foliwake/block-kit'`, served by the engine; --js also adds its labels `ui` and its `events` to the definition, --react adds `scripts/react-view.js` when the project has none). --example adds `<name>.example.md` with two examples. Existing files are never replaced. The new files are checked with the same rules as `page check` and `code prepare` before they are written. Also writes the JSON Schema for editors to `.foliwake/schemas/` and the blocks' types to `.foliwake/types/`.

```text
foliwake blocks new [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--code <value>` | the code folder with components/ (default: the current folder) |
| `--example` | add &lt;name&gt;.example.md (block examples) |
| `--help` | Show CLI help. |
| `--js` | add &lt;name&gt;.js using block-kit |
| `--react` | add &lt;name&gt;.js that renders with React (block-kit ctx.mount and scripts/react-view.js): the shell's host.react, else the vendored scripts/vendor/react.js when the project has it (`create --react`) |

```bash
foliwake blocks new callout
foliwake blocks new quiz --js --example
foliwake blocks new rating --react --code ../site
```

### `foliwake blocks render`

Render the block examples into HTML fragments and story files (for Storybook)

Every example of `components/<name>/<name>.example.md` goes through the page pipeline, as on `/_dev/blocks`. Written to --out: `<block>/<example>.html` (the engine's HTML), `<block>/<example>.json` (block, example, the stylesheets and scripts it needs), `<block>.stories.js` (a story module for @storybook/html-vite that mounts the fragments and calls each block's init(root, host, meta)), `_foliwake/block-kit.js` and `_foliwake/lit-html.js` (a copy of block-kit, the module `@foliwake/block-kit` that blocks import: alias `@foliwake/block-kit` to it, as the configuration of `create --storybook` does) and `manifest.json` (the index). Paths are relative to the code folder; image URLs are `/components/…`. Foliwake owns the output folder: every run builds it afresh and swaps it in, so do not put your own files in it. A non-empty folder that this command did not write (no `.foliwake-blocks-render` marker), a malformed `manifest.json` or a linked folder is refused, and nothing is changed. Exit status 1 when an example has errors (it is left out).

```text
foliwake blocks render [flags]
```

| Flag | Description |
| --- | --- |
| `--code <value>` | the code folder with components/ and styles/ (default: the current folder) |
| `--help` | Show CLI help. |
| `--lang <value>` | language of the block labels used as story titles (default: en) |
| `--out <value>` | output folder, relative to the code folder (default: .foliwake/stories) |
| `--watch` | render again after every change of components/, scripts/ or styles/ (Ctrl+C to stop) |

```bash
foliwake blocks render
foliwake blocks render --watch
foliwake blocks render --out build/stories --code ../site
```

### `foliwake blocks schema`

Write the JSON Schema of block definitions for editors, or print it

Writes the schema of `components/<name>/<name>.json` to `.foliwake/schemas/block-1.schema.json` in the code folder, the file the `$schema` of each definition names (git-ignored; run again after updating the engine). With --print it goes to standard output instead. `foliwake dev` serves it at /_foliwake/block-1.schema.json.

```text
foliwake blocks schema [flags]
```

| Flag | Description |
| --- | --- |
| `--code <value>` | the code folder (default: the current folder) |
| `--help` | Show CLI help. |
| `--print` | print the schema instead of writing it |

```bash
foliwake blocks schema
foliwake blocks schema --print > block.schema.json
```

### `foliwake branch bootstrap`

Once: seed the default branch preview from live code; a no-op when it exists (core branches.bootstrap)

```text
foliwake branch bootstrap [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake branch bootstrap
foliwake branch bootstrap --site a --json
```

### `foliwake branch delete`

Stop serving a branch preview (its hosts answer 404); its code and selection history stay (core branches.remove)

```text
foliwake branch delete [BRANCH] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <sel_…|none>` | the selection of the branch you saw (`branch list --json` shows it; `none`: the branch had no preview); refused when it is another one |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--latest-selection` | expect the branch's selection as it is now (read once, before the request) |
| `--sequence <value>` | deployment ordering (a positive integer such as the CI run id), instead of --expect: refused as superseded when a request with a higher sequence already updated or deleted this branch |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake branch delete feature/hero --expect sel_…
foliwake branch delete feature/hero --latest-selection
foliwake branch delete feature/hero --sequence <ci run id> --json
```

### `foliwake branch history`

Selection history of one branch (core branches.history)

```text
foliwake branch history [BRANCH] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake branch history main
foliwake branch history feature/hero --site a --json
```

### `foliwake branch list`

Branches, their code and preview URLs (core branches.list)

```text
foliwake branch list [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake branch list
foliwake branch list --site a --json
```

### `foliwake branch update`

Prepare code from a commit (or use --code) and show it in that branch preview; live is unchanged (core branches.update)

```text
foliwake branch update [BRANCH] [flags]
```

| Flag | Description |
| --- | --- |
| `--code <value>` | an already prepared code release (cd_…) instead of preparing one |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <sel_…|none>` | the selection of the branch you saw (`branch list --json` shows it; `none`: the branch had no preview); refused when it is another one |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--latest-selection` | expect the branch's selection as it is now (read once, before the request) |
| `--rev <value>` | the commit to prepare the code from, a branch, tag or full SHA (default HEAD) |
| `--sequence <value>` | deployment ordering (a positive integer such as the CI run id), instead of --expect: refused as superseded when a request with a higher sequence already updated or deleted this branch |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake branch update feature/hero --rev feature/hero --latest-selection
foliwake branch update feature/hero --code cd_… --expect sel_…
foliwake branch update feature/hero --rev <sha> --sequence <ci run id> --json
```

### `foliwake code deploy`

Deploy a commit of the site's frontend: prepare it, rebuild every page against it in preview and, with codeRelease auto, release exactly that pair when its checks pass (core code.deploy). Its progress goes to stderr while it runs (one JSON event per line with --json); `operation list` shows it too

```text
foliwake code deploy [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--rev <value>` | the full commit SHA to deploy |
| `--sequence <value>` | deployment ordering, e.g. a CI run id; an older one than live code is not released |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake code deploy --rev <40-hex sha> --sequence <ci run id> --json
```

### `foliwake code prepare`

Copy JS/CSS from a clean commit into an immutable code release; on a site with a live release, live and preview are unchanged. On a site without one it changes live: it makes release 1, this code and no pages, and waits for its cache refresh (core code.prepare)

```text
foliwake code prepare [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--rev <value>` | the Git revision to copy, a branch, tag or full SHA (default HEAD); the checkout must be clean |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--wait-timeout <value>` | limit of the wait for this write's cache refresh, in seconds (default: settle delay + 30 s); still pending then: exit 3, `operation recover` finishes it |

```bash
foliwake code prepare
foliwake code prepare --rev feature/hero
foliwake code prepare --rev <sha> --json
```

### `foliwake code release`

Make a prepared code release live code; pages stay as they are; refused when live is not the release you expected (core code.release)

```text
foliwake code release [CODE] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the live site release you saw (sr_…, as `site status` shows it); refused when live is another one |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--latest-live` | expect the live release as it is now (read once, before the request) |
| `--rev <value>` | the commit the code was prepared from (full SHA), when it was prepared from several |
| `--sequence <value>` | deployment ordering, e.g. a CI run id: refused as superseded when live code was released with a higher one |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--wait-timeout <value>` | limit of the wait for this write's cache refresh, in seconds (default: settle delay + 30 s); still pending then: exit 3, `operation recover` finishes it |

```bash
foliwake branch list   # code ids per branch
foliwake code release cd_… --expect sr_…
foliwake code release cd_… --latest-live --rev <sha> --sequence <ci run id> --json
```

### `foliwake code rollback`

Make earlier live code live again; pages stay as they are. Asks first. Refused when live is not the release you expected (core code.rollback)

```text
foliwake code rollback [TO] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the live site release you saw (sr_…, as `site status` shows it); refused when live is another one |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--latest-live` | expect the live release as it is now (read once, before the request) |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--wait-timeout <value>` | limit of the wait for this write's cache refresh, in seconds (default: settle delay + 30 s); still pending then: exit 3, `operation recover` finishes it |
| `--yes` | do not ask; required without a terminal and with --json |

```bash
foliwake site status --json   # earlier code ids are listed under history
foliwake code rollback cd_… --expect sr_…
foliwake code rollback cd_… --latest-live --yes --json   # scripts
```

### `foliwake collection check`

Check the site code's models and collections, and derive each collection from its table

Reads models/ and collections/ of the working tree and checks them as `code prepare` does. Each collection is then derived from its table: a working folder's file, or the raw table of the source's selected snapshot. Prints the version each collection gives, or why it gives none. Reads nothing upstream and writes nothing. Exits 1 when a file or a table is refused.

```text
foliwake collection check [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |

```bash
foliwake collection check
foliwake collection check --site showroom
```

### `foliwake collection diff`

Compare the versions of a collection that pages are bound to with its version now

Compares each version the preview's (or live's) pages are bound to with the version derived now from the selected tables, through their indexes: added, removed and changed entities, a reorder, a change of rules. An entity is named by the short hash of its key, never by its key or a value, with how many pages use it. --from and --to name stored versions (cv_…) instead.

```text
foliwake collection diff [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--channel <value>` | the pages of this channel |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--from <value>` | a stored version to compare from (default: each version pages are bound to) |
| `--json` | Format output as json. |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |
| `--to <value>` | a stored version to compare to (default: the version derived now) |

```bash
foliwake collection diff events
foliwake collection diff events --from cv_9f2c… --to cv_11ab…
```

### `foliwake collection show`

Show one collection: its model, its mapping and the version its table gives

Derives the collection as `collection check` does and prints its fields (type, public, required), the column each field reads, and the version: ID, row count, rules, mapping and table digests. It never prints a value or a key of a row: the table is the private input of the collection.

```text
foliwake collection show [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |

```bash
foliwake collection show events
```

### `foliwake collection status`

Show which pages are "data updated": the data they show changed since their preview

For the preview (or live), each collection's version derived now from the selected tables, the versions the pages are bound to, and the pages whose shown values differ. A reference is named by its collection and a short hash of its key (events:#1a2b…), never by its key or a value. Marking reads the usage index of the release (built from the uses records when missing) and no page body. Nothing is rebuilt by itself: with --preview the marked pages are previewed, and more than 200 of them need --yes; with --json both results are one document.

```text
foliwake collection status [flags]
```

| Flag | Description |
| --- | --- |
| `--channel <value>` | the pages of this channel |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--preview` | then preview the marked pages (and those whose usage is unknown) |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |
| `--yes` | confirm a preview of more than 200 marked pages |

```bash
foliwake collection status
foliwake collection status --channel live --json
foliwake collection status --preview
```

### `foliwake collection withdraw`

Withdraw versions of a collection's lookup from live, or take that back with --undo

Live answers 410 for a withdrawn version in every language, scope and key, from the release that this command makes. Name the versions, or a field: then every version that has it. The command shows the versions with their dates and records, and asks. With neither it only lists them. The stored files stay, and so does everything else of the site. A withdrawn version cannot be published again before --undo, not by a rollback either. When the current version is withdrawn, the lookup has none until the next publication: publish the correction first.

```text
foliwake collection withdraw [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--field <name>` | every version that has this field |
| `--json` | Format output as json. |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |
| `--undo` | answer withdrawn versions again |
| `--version <cp_…>` | this version (several allowed) |
| `--yes` | do not ask; needed without a terminal |

```bash
foliwake collection withdraw recipes
foliwake collection withdraw recipes --field hint
foliwake collection withdraw recipes --version cp_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef --undo
```

### `foliwake config trust`

Trust a project configuration on this computer, so commands run in its folder may use it without --config

```text
foliwake config trust [FILE] [flags]
```

```bash
foliwake config trust
foliwake config trust ../my-site/foliwake.config.json
```

### `foliwake connect`

Link this project folder to a site on your Foliwake server: a new one or an existing one

In a terminal: asks which server (signing in first when needed), then whether to create a new site (as `foliwake site create`, the folder name as its id) or link one you may develop (as `foliwake site link`). Without a terminal, or with --no-interactive: --create &lt;id&gt; or --link &lt;id&gt;. A new site takes the settings of foliwake.config.json that say how content/ is read (address rules, owned paths, images, data files, collections); other sources and settings it cannot take stop the command. A folder linked already is refused; --force replaces its link, `foliwake site unlink` removes it.

```text
foliwake connect [flags]
```

| Flag | Description |
| --- | --- |
| `--create <value>` | create this new site and link the folder to it |
| `--force` | replace the link of a folder that is linked already |
| `--insecure-storage` | keep the token of a sign-in in a 0600 file even when a system keychain works (without one, the file is used anyway) |
| `--interactive` | ask for what the flags leave open (default: only when stdin and stderr are a terminal) |
| `--json` | Format output as json. |
| `--link <value>` | link the folder to this existing site |
| `--org <value>` | the new site's organisation (default: the only one where you may create sites; several: asked in a terminal, refused without one) |
| `--repository <value>` | the new site's repository (default: this folder's Git origin as an https:// address; `none`: no repository yet) |
| `--server <value>` | the Foliwake server (origin or host; default: $FOLIWAKE_SERVER, else asked or the only one) |
| `--skip-settings` | create the site even when it cannot take every setting of foliwake.config.json (they are listed); default: refused before anything is created |

```bash
foliwake connect
foliwake connect --create mysite --server https://foliwake.example
foliwake connect --create mysite --org acme --repository https://github.com/acme/mysite
foliwake connect --link docs-en --json
```

### `foliwake create`

Create a new site frontend: blocks, styles, local pages, checks and workflows

Runs create-foliwake (`npm create foliwake`): asks in a terminal only for what the flags leave open; without a terminal (or with --no-interactive) it uses the defaults: folder foliwake-site, template minimal, no site id, no React, no Storybook, Git repository with a first commit. The project is checked with @foliwake/site-check before anything is written. A non-empty folder is refused unless you choose --overwrite or --keep-existing; .git is never touched. At the end it can create or link the site on your Foliwake server (--create-site, --link-site, or a question).

```text
foliwake create [FOLDER] [flags]
```

| Flag | Description |
| --- | --- |
| `--connect` | --no-connect: never ask «Connect to a Foliwake server?» (default: asked at the end in a terminal) |
| `--create-site` | at the end, create the site (id: --site, else the folder name) on your server, as `site create` |
| `--git` | create a Git repository (branch main) and commit the project with your Git identity (default: yes); skipped inside an existing repository |
| `--help` | Show CLI help. |
| `--insecure-storage` | keep the token of a sign-in in a 0600 file even when a system keychain works (without one, the file is used anyway) |
| `--install` | install Storybook's npm packages; default: asked in a terminal after Storybook, else no |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--keep-existing` | the folder is not empty: add the project next to its files (refused if one would be replaced) |
| `--link-site <value>` | at the end, link the project to this existing site on your Foliwake server, as `site link` |
| `--org <value>` | with --create-site: the site's organisation (default: the only one where you may create sites) |
| `--overwrite` | the folder is not empty: remove its files first (.git is kept) |
| `--react` | add React support: React and ReactDOM vendored in scripts/vendor/ and the React example block poll; default: asked in a terminal, else no |
| `--relink` | with --create-site or --link-site in a folder already linked elsewhere: replace that link |
| `--server <value>` | the Foliwake server to connect to (origin, host, or `cloud`; default: $FOLIWAKE_SERVER, else asked in a terminal; without one, the only server you are signed in to — several are refused) |
| `--site <value>` | the site id on your Foliwake server, if you know it (the README uses it); empty: none. A site this command creates needs at most 12 lowercase letters, digits and single inner hyphens, starting with a letter; a folder name that does not fit is asked about (a valid id suggested), or refused without a terminal |
| `--storybook` | add Storybook for the blocks: .storybook/ and npm scripts; default: asked in a terminal, else no |
| `--template <value>` | minimal: one page and one block (default); examples: two pages and three blocks, one with JavaScript; or the name of a demo of the Foliwake showroom, such as australia: downloaded from GitHub |

```bash
foliwake create
foliwake create my-site
foliwake create my-site --template examples --site my-site --no-interactive
foliwake create my-australia --template australia
foliwake create my-site --react --storybook
foliwake create . --overwrite --no-git
foliwake create mytest --no-interactive --server http://localhost:8080 --create-site
```

### `foliwake credential list`

Credentials the content sources use: set or not, from the environment or stored; never the value (core credentials.list)

```text
foliwake credential list [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | only the credentials this site's sources use (default: every site you administer) |

```bash
foliwake credential list
foliwake credential list --site my-site --json
```

### `foliwake credential rm`

Removes a stored credential (the installation's owner); refused while a source uses it. Its value is gone then, so it asks first (core credentials.remove)

```text
foliwake credential rm [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--yes` | do not ask; required without a terminal and with --json |

```bash
foliwake credential rm OLD_DRIVE_KEY
foliwake credential rm OLD_DRIVE_KEY --yes   # scripts
```

### `foliwake credential set`

Stores a credential value on the server (the installation's owner): a source names it in `credentials`; the next sync uses it without a restart. The value is read from a file or stdin, never from the command line (core credentials.set)

```text
foliwake credential set [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--from-file <value>` | read the value from this file (a Google service-account JSON key is checked) |
| `--from-stdin` | read the value from standard input |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |

```bash
foliwake credential set GOOGLE_SA_KEY --from-file key.json
printf %s "$TOKEN" | foliwake credential set GIT_TOKEN_DOCS --from-stdin
```

### `foliwake data backup`

Back up the data folder of `foliwake server` into one .tar.gz: consistent copies of its databases, its other files, no caches. It holds the server's secrets: keep it private (`foliwake docker backup` runs this). With --instance also the instance's .env and compose.yaml, what --include names and a manifest: all that brings a lost server back. The server keeps running: a copy during which an operation ran or anything changed is made again, at most 5 times within an hour, then the command fails

```text
foliwake data backup [flags]
```

| Flag | Description |
| --- | --- |
| `--data <value>` | the data folder (default: $FOLIWAKE_DATA_DIR, else /data) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--image <value>` | the image the server runs, for the manifest |
| `--image-digest <value>` | that image's digest, for the manifest |
| `--include <value>` | a file to archive too, for example a proxy configuration or a dump of a CMS (repeatable) |
| `--instance <value>` | the folder with the instance's .env and compose.yaml, to archive them too |
| `--json` | Format output as json. |
| `--out <value>` | the archive to write (.tar.gz); with --instance a new file |

```bash
foliwake data backup --data /data --out /backup/foliwake.tar.gz
foliwake data backup --out /backup/foliwake.tar.gz --instance /instance --include /proxy/Caddyfile
```

### `foliwake data backup-check`

Try the settings of `data backup-send`: the public keys, and the bucket and its key with a small encrypted object, which stays there. Refuses the storage of a site, of this server or another one, and a service that ignores the condition of a write. Says whether the lock of the bucket can be seen, and what cannot be known from here. Exit code 1: a backup would fail

```text
foliwake data backup-check [flags]
```

| Flag | Description |
| --- | --- |
| `--data <value>` | the data folder whose storages the bucket must not be (default: $FOLIWAKE_DATA_DIR, else /data) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--settings <value>` | backup.env: the bucket, its key, the public keys (0600) |

```bash
foliwake data backup-check --settings /secrets/backup.env --data /data
```

### `foliwake data backup-fetch`

Fetch a copy that `data backup-send` made to a new private file. With --identity, the file of a private key of `age`, it is decrypted; do that on the computer where the server is brought back, never on the server that is backed up. Without it the encrypted file is kept, and the command says how to decrypt it

```text
foliwake data backup-fetch [OBJECT] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--identity <value>` | the file of the private key; only the program age reads it |
| `--json` | Format output as json. |
| `--out <value>` | the new file |
| `--settings <value>` | backup.env: the bucket and a key that reads (0600) |

```bash
foliwake data backup-fetch latest --settings backup.env --out foliwake.tar.gz --identity key.txt
foliwake data backup-fetch latest --settings backup.env --out foliwake.tar.gz.age
```

### `foliwake data backup-send`

Encrypt an archive of `data backup --instance` with `age`, for public keys alone, and upload it to a bucket of its own under a name that never repeats; the first good one of a month also below monthly/. The object is then read back and compared: only then the copy counts as good, and &lt;instance&gt;/last-good.json in the bucket names it. Nothing in the bucket is ever deleted, and no copy is written over. The storage of a site is refused. The settings are in a private file of their own, never in the .env of the server. Exit code 1: there is no good copy, or there is one and it could not be recorded, or the one of this month could not be made: the message tells which

```text
foliwake data backup-send [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--from <value>` | the archive that `data backup --instance` wrote |
| `--json` | Format output as json. |
| `--settings <value>` | backup.env: the bucket, its key, the public keys (0600) |
| `--state <value>` | a folder for backup-state.json, which `data backup-status` reads |

```bash
foliwake data backup-send --from /backup/foliwake.tar.gz --settings /secrets/backup.env --state /state
```

### `foliwake data backup-status`

The last good copy that `data backup-send` made: its age, its size, and which copies were uploaded, read back and restored in a rehearsal. From the state file, or with --settings from the bucket itself, where it is asked whether the copy is there and has its size, not whether its bytes are the same: only `data backup-fetch` reads them. Exit code 1: there is no good copy, it is too old, or the record cannot be read

```text
foliwake data backup-status [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--max-age <value>` | the hours after which a copy is too old |
| `--settings <value>` | backup.env: ask the bucket |
| `--state <value>` | the folder of backup-state.json, as `data backup-send --state` has it |

```bash
foliwake data backup-status --state /state
foliwake data backup-status --settings /secrets/backup.env --max-age 48 --json
```

### `foliwake data compare`

Compare what the state of each site knows with its bucket: the live and the preview release. For a server that was restored from a backup, before it is started. It only reads. Exit code 1: something differs or cannot be read

```text
foliwake data compare [flags]
```

| Flag | Description |
| --- | --- |
| `--data <value>` | the data folder (default: $FOLIWAKE_DATA_DIR, else /data) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |

```bash
foliwake data compare --data /data
```

### `foliwake data refresh-caches`

Drop all cached HTML of every site of this server from its caches (Varnish, Cloudflare), as after an engine update; publishes nothing (`foliwake docker update` runs this)

```text
foliwake data refresh-caches [flags]
```

| Flag | Description |
| --- | --- |
| `--data <value>` | the data folder (default: $FOLIWAKE_DATA_DIR, else /data) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |

```bash
foliwake data refresh-caches --data /data
```

### `foliwake data restore`

Restore a `data backup` archive into an empty data folder (or replace its data), the server stopped (`foliwake docker restore` runs this). The whole archive is checked before anything is changed. With --settings also the instance's .env, compose.yaml and included files, into a folder that has none. It never starts a server

```text
foliwake data restore [flags]
```

| Flag | Description |
| --- | --- |
| `--data <value>` | the data folder, empty (default: $FOLIWAKE_DATA_DIR, else /data) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--from <value>` | the archive `data backup` wrote |
| `--json` | Format output as json. |
| `--replace` | delete what the data folder holds first (cannot be undone) |
| `--settings <value>` | the folder for the instance's settings, private files (an archive made with --instance) |

```bash
foliwake data restore --data /data --from /backup/foliwake.tar.gz
foliwake data restore --from /backup/foliwake.tar.gz --settings /instance
```

### `foliwake docker backup`

Back up an instance to one .tar.gz on this computer: its data, its settings and which image ran. With --include also other files. `docker restore` brings the instance back from it, on a new computer too. The server keeps running. The archive holds the server's secrets and is not encrypted: it is private (0600); keep it so. A bucket on S3 or R2 is not in it. With an older Foliwake image, or when the settings are not on this computer, it holds the data alone: the command says so and exits 1. With --to-remote an encrypted copy also goes to the bucket that `docker backup-setup` was told, and is read back. Exit code 0 then means that this new copy is good and recorded; for anything else it is 1 or 2.

```text
foliwake docker backup [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--include <value>` | a file of this computer to take along, such as a proxy configuration or a finished dump (repeatable) |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--keep-local <value>` | once the copy is good, keep only so many of the archives that --to-remote made in the default place on this computer; one whose copy was not verified is never deleted (default: all) |
| `--out <value>` | the archive to write (default: ~/.config/foliwake/docker/&lt;name&gt;/backups/&lt;name&gt;-&lt;time&gt;.tar.gz) |
| `--to-remote` | also send an encrypted copy to the bucket (`docker backup-setup`) |

```bash
foliwake docker backup
foliwake docker backup staging --out ./staging.tar.gz
foliwake docker backup --include /etc/caddy/Caddyfile --include ./cms-dump.sql
foliwake docker backup --to-remote --keep-local 7
```

### `foliwake docker backup-setup`

Set up encrypted copies of an instance in a bucket of its own. It asks for the bucket, its key and the public keys, tries them, and keeps them in `backup.env` (0600) beside the settings of the instance. Without a terminal they come from FOLIWAKE_BACKUP_ENDPOINT, _REGION, _BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY, _RECIPIENTS (public keys of age, with commas) and _INSTANCE in the environment; what is not given stays as it is. Secrets are never flags. Make the keys on another computer: a private key must never be on this server. Only settings that work are saved. Exit code 1: a backup would fail with these, and what was there is as it was.

```text
foliwake docker backup-setup [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker backup-setup
foliwake docker backup-setup staging
```

### `foliwake docker backup-status`

The age of the last good encrypted copy of an instance, one that was uploaded and read back. It is known from the state on this computer; --bucket asks the bucket whether the copy is still there. Exit code 1: there is none, it is older than --max-age, or its state is not known.

```text
foliwake docker backup-status [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--bucket` | ask the bucket |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--json` | Format output as json. |
| `--max-age <value>` | the hours after which a copy is too old (default: 30) |

```bash
foliwake docker backup-status
foliwake docker backup-status staging --bucket --json
```

### `foliwake docker backup-timer`

Print a systemd timer and a cron line that run `docker backup --to-remote` every night; nothing is installed. They name the programs and folders of this computer by their absolute paths.

```text
foliwake docker backup-timer [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker backup-timer
```

### `foliwake docker compare`

Compare what an instance knows of each site with its bucket: the live and the preview release. It only reads. For an instance that was restored from a backup, before it is started. Exit code 1: something differs or cannot be read.

```text
foliwake docker compare [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker compare
foliwake docker compare staging
```

### `foliwake docker configure`

Change settings of an instance, then recreate it (the data volume stays). Only the given flags change; other lines of its .env are kept. It has no storage flags yet: the storage of new sites follows FOLIWAKE_STORAGE_* of the instance at each start (the Docker guide says how).

```text
foliwake docker configure [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--bind <value>` | address the port is published on (127.0.0.1 or 0.0.0.0) |
| `--cache <value>` | a Varnish in front of the live sites, on a port of its own (none: remove it) |
| `--cache-port <value>` | with --cache varnish: its port (default: the first free one from 8090) |
| `--domain <value>` | sites at &lt;site&gt;.live.&lt;domain&gt; and &lt;site&gt;.preview.&lt;domain&gt; |
| `--image <value>` | the image (tag or digest) |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--jaeger-port <value>` | with --traces jaeger: the UI port on 127.0.0.1 |
| `--jaeger-store <value>` | with --traces jaeger: in memory (default) or on disk for a week |
| `--otlp-endpoint <value>` | with --traces external: the OTLP/HTTP endpoint (headers from $OTEL_EXPORTER_OTLP_HEADERS or asked hidden) |
| `--port <value>` | port on this computer (the public address follows when it was the default http://localhost:&lt;port&gt;) |
| `--public-origin <value>` | where browsers and `foliwake login` reach the server |
| `--trace-url-template <value>` | with traces to your own collector: its trace page with {traceId} (FOLIWAKE_TRACE_URL_TEMPLATE; "" removes it). With Jaeger the CLI sets it |
| `--traces <value>` | traces: none, Jaeger beside the server, or your own OTLP collector |

```bash
foliwake docker configure --traces jaeger
foliwake docker configure --cache varnish --cache-port 8090
foliwake docker configure staging --port 8082
foliwake docker configure --traces external --otlp-endpoint https://otlp.example.com
```

### `foliwake docker exec`

Run the foliwake CLI inside an instance's server container (it reads the container's settings): `docker exec [name] -- <args>`

```text
foliwake docker exec [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker exec -- account invite --email author@example.com
foliwake docker exec staging -- source plugins list
```

### `foliwake docker install`

Install a Foliwake instance in Docker: questions, then pull, start, and the owner's sign-in link

An instance is a Compose project on the current Docker engine (docker context / DOCKER_HOST), found again by its dev.foliwake.* labels; no command looks at the current folder. In a terminal it asks for what the flags leave open; without one it uses the defaults and refuses where there is none (the owner e-mail at a first start). Its settings go to ~/.config/foliwake/docker/&lt;name&gt;/ (compose.yaml, and .env with mode 0600). Secrets are never flags: the S3 key is asked hidden, or read from FOLIWAKE_STORAGE_ACCESS_KEY_ID and FOLIWAKE_STORAGE_SECRET_ACCESS_KEY in this command's environment; OTLP headers likewise from OTEL_EXPORTER_OTLP_HEADERS. Needs Docker Compose 2.24 or later. A private image needs `docker login ghcr.io` first.

```text
foliwake docker install [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--bind <value>` | address the port is published on: 127.0.0.1 (this computer only, default) or 0.0.0.0 (everywhere; put HTTPS in front; FOLIWAKE_TRUST_PROXY is then not set) |
| `--cache <value>` | a Varnish in front of the live sites, on a port of its own (default: none) |
| `--cache-port <value>` | with --cache varnish: its port (default: the first free one from 8090) |
| `--domain <value>` | sites at &lt;site&gt;.live.&lt;domain&gt; and &lt;site&gt;.preview.&lt;domain&gt; (default: the public origin's host) |
| `--image <value>` | the image: a tag, digest or local build (default ghcr.io/foliwake/foliwake:main; never asked) |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--jaeger-port <value>` | with --traces jaeger: the UI port on 127.0.0.1 (default: the first free one from 16686) |
| `--jaeger-store <value>` | with --traces jaeger: keep traces in memory (default) or on disk for a week |
| `--open` | open the owner's sign-in link in the browser (default: asked in a terminal, else no) |
| `--otlp-endpoint <value>` | with --traces external: the OTLP/HTTP endpoint (headers from $OTEL_EXPORTER_OTLP_HEADERS or asked hidden) |
| `--owner-email <value>` | the owner account made at the first start (no mail is sent); not needed when the data volume is reused |
| `--port <value>` | port on this computer (default: the first free one from 8080; a taken port is refused, never swapped silently) |
| `--public-origin <value>` | where browsers and `foliwake login` reach the server (default: http://localhost:&lt;port&gt;) |
| `--pull <value>` | always (default): pull the image, a failed pull stops the install; missing: use the image if it is on this engine already (a local build), pull only otherwise |
| `--storage <value>` | where sites are kept: the data volume (default) or S3-compatible storage; fixed at the first start |
| `--storage-bucket <value>` | with --storage s3: the bucket name of each site (default foliwake-{org}-{site}) |
| `--storage-create-buckets` | with --storage s3: the key may create buckets (default yes) |
| `--storage-endpoint <value>` | with --storage s3: the S3 endpoint (https://…) |
| `--storage-region <value>` | with --storage s3: the region (default us-east-1; `auto` on R2) |
| `--trace-url-template <value>` | with --traces external: your collector's trace page with {traceId} (FOLIWAKE_TRACE_URL_TEMPLATE), for links from the dashboard and `operation get` |
| `--traces <value>` | traces: none (default), Jaeger beside the server (UI on 127.0.0.1), or your own OTLP collector |
| `--yes` | accepted for older scripts; the install starts after the last question without asking |

```bash
foliwake docker install
foliwake docker install staging --port 8081 --owner-email you@example.com --no-interactive
foliwake docker install --traces jaeger --jaeger-store badger
foliwake docker install --cache varnish
FOLIWAKE_STORAGE_ACCESS_KEY_ID=… FOLIWAKE_STORAGE_SECRET_ACCESS_KEY=… foliwake docker install prod --public-origin https://foliwake.example.com --domain example.com --owner-email you@example.com --storage s3 --storage-endpoint https://s3.example.com --no-interactive
```

### `foliwake docker link`

A new one-time sign-in link (15 minutes) for the owner or another account of an instance

```text
foliwake docker link [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--email <value>` | the account's e-mail address (default: the owner of the instance) |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker link
foliwake docker link staging --email author@example.com
```

### `foliwake docker list`

Foliwake instances on this Docker engine, found by their labels (removed ones whose data was kept: "data only")

```text
foliwake docker list [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--json` | Format output as json. |

```bash
foliwake docker list
foliwake docker list --json
```

### `foliwake docker logs`

The log of an instance's server (or its Jaeger); it holds one-time sign-in links, so keep it private

```text
foliwake docker logs [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--follow` | keep printing new lines |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--service <value>` | which service (default foliwake) |
| `--since <value>` | only lines since a time or duration (e.g. 10m, 2026-11-13T10:00:00) |
| `--tail <value>` | only the last N lines |

```bash
foliwake docker logs
foliwake docker logs staging -f --since 10m
foliwake docker logs --service jaeger
```

### `foliwake docker remove`

Stop and remove an instance's containers and network, and its settings on this computer. The data volume is kept unless --delete-data (then the name is typed to confirm, or --yes without a terminal). Backups in the default place stay. A kept volume shows in `docker list` as "data only"; `docker install <name>` offers to reuse it.

```text
foliwake docker remove [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--delete-data` | also delete its volumes: sites, accounts, storage (cannot be undone) |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--yes` | do not ask; required without a terminal |

```bash
foliwake docker remove staging
foliwake docker remove staging --yes
foliwake docker remove staging --delete-data --yes
```

### `foliwake docker restart`

Restart the containers of an instance

```text
foliwake docker restart [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker restart
foliwake docker restart staging
```

### `foliwake docker restore`

Bring an instance back from a `docker backup` archive, and leave its server stopped. Where nothing of the instance is, its data and its settings come from the archive. Where it is, only its data is restored and its settings stay: it must be stopped, and its present data needs --replace (confirmed by typing the name, or by --yes without a terminal). To take the settings of the archive too, remove the instance with its data first. With --from-remote the archive is an encrypted copy from the bucket. That needs `backup.env` and the file of one private key, also on a new computer. Only the program `age` in a helper container reads the key, and the decrypted archive is deleted at the end.

```text
foliwake docker restore [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--copy <value>` | with --from-remote: another copy, by its name in the bucket (`<instance>/daily/…`) |
| `--from <value>` | the archive `docker backup` wrote |
| `--from-remote <value>` | `backup.env`: fetch the last good copy from its bucket, or, when the bucket has no record of one, the newest by its name, which is said (never with --replace --yes); its key only has to read |
| `--identity <value>` | with --from-remote: the file of the private key |
| `--image <value>` | the image that restores (default: the one the backup is of); a newer one can too. With --from-remote it also fetches |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--replace` | put the backup in the place of the data that is there (cannot be undone) |
| `--yes` | do not ask before --replace; required without a terminal |

```bash
foliwake docker restore --from ./foliwake.tar.gz
foliwake docker restore staging --from ./staging.tar.gz --replace
foliwake docker restore --from-remote ./backup.env --identity ./backup-key-1.txt
```

### `foliwake docker start`

Start a stopped instance, or one that `docker restore` has brought back

```text
foliwake docker start [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker start
foliwake docker start staging
```

### `foliwake docker status`

State, health, image, ports, address, traces and data of an instance; secrets only as "set"

```text
foliwake docker status [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--json` | Format output as json. |

```bash
foliwake docker status
foliwake docker status staging --json
```

### `foliwake docker stop`

Stop the containers of an instance (data and settings stay)

```text
foliwake docker stop [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |

```bash
foliwake docker stop
foliwake docker stop staging
```

### `foliwake docker update`

Pull the instance's image; when it changed, back up the instance (`docker backup`), recreate the server and drop every site's cached HTML. The data volume stays. Prints the command that rolls back. Needs the instance's settings on this computer (~/.config/foliwake/docker/&lt;name&gt;/).

```text
foliwake docker update [NAME] [flags]
```

| Flag | Description |
| --- | --- |
| `--backup` | back up the instance before the switch (default; --no-backup skips it) |
| `--image <value>` | pin another image (tag, digest, or the id of a local build), kept in the settings |
| `--interactive` | ask for missing values (default: only when stdin and stdout are a terminal) |
| `--pull <value>` | always (default): pull, a failed pull stops the update; missing: use the image if it is on this engine already (e.g. the id of a local build to roll back to) |

```bash
foliwake docker update
foliwake docker update staging --image ghcr.io/foliwake/foliwake:sha-1a2b3c4
foliwake docker update --image sha256:3f1a… --pull missing
```

### `foliwake drive check`

Check one Google Docs lesson as a sync would; with a saved snapshot, show what changed

Reads one Google Docs document (--doc, with your OAuth client as the other drive commands; or --input, a documents.get JSON saved elsewhere) and checks it the way a sync's Google Drive reader does: the same reader code (@foliwake/google-drive-markdown), the site's blocks from --code, then the page pipeline, the Markdown compiled unchanged through the mapping a sync gives it. Every diagnostic is printed as a sync names it, code and message; any error rejects the whole sync, and the exit status is then 1. What it cannot check is printed as "not checked": the source's credentials (a sync refuses a page whose text holds one) and, without --images, the images (each gets stand-in bytes; --images downloads them as a sync does, with its host, type and size checks). With --mappings and --source-path the page gets the source's rule values (path, fields), and an ignore rule skips it; without them it gets a stand-in path and no fields, so a rule's values and a page's required fields are not checked. The page is compiled alone: links to other pages, path conflicts and ownership are not checked. As in a sync's listing, a document with a hidden name on its path (one that starts with ".") is skipped, and the Drive path, with the source's subfolder (--subfolder, else "settings.subfolder" of a source in --mappings) before it, may be at most 1000 characters. --save &lt;file&gt; writes the document as a snapshot (every temporary image URL removed): the «before» of an edit. --diff-against &lt;file&gt; checks that snapshot too and prints a unified line diff of the lesson Markdown, before → now, each hunk headed by its slide and block (images named by their Docs object ID), and what changed in the compiled page (title, description, fields, body), when both versions compile without errors. --doc uses FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID and FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET (scope drive.file: only documents your OAuth client created, such as those drive to-docs uploaded), after a consent in the browser. Exit status 1 when an error was found, 2 for a wrong command line.

```text
foliwake drive check [flags]
```

| Flag | Description |
| --- | --- |
| `--code <value>` | the site's code folder (the one with components/) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--diff-against <value>` | a snapshot (--save) to compare with: prints the line diff |
| `--doc <value>` | the document to read now (its Drive file ID) |
| `--help` | Show CLI help. |
| `--images` | download the document's images now and check them as a sync does |
| `--input <value>` | check a documents.get JSON (or a --save snapshot) from this file instead of reading Drive |
| `--json` | print the result as JSON |
| `--mappings <value>` | a JSON file with the source's mappings rules (a list, or the source) |
| `--save <value>` | write the document read as a snapshot to this file (the «before») |
| `--site-url <value>` | the site's address: a link to it is kept as a root path, as in sync |
| `--source-id <value>` | the source's ID in messages (default: the "id" of a source object in --mappings) |
| `--source-path <value>` | the document's path in the source folder, as a sync shows it ("Georgia/topic/lesson/ru") |
| `--subfolder <value>` | the source's subfolder (default: "settings.subfolder" of a source object in --mappings) |

```bash
foliwake drive check --doc <document ID> --code ../site/build
foliwake drive check --doc <document ID> --code ../site/build --save before.json
foliwake drive check --doc <document ID> --code ../site/build --diff-against before.json
foliwake drive check --input now.json --code ../site/build --diff-against before.json --json
```

### `foliwake drive stamp-ids`

Make the {#id} of Google Docs lessons invisible (named ranges), checked to keep each page the same

For each Google Docs lesson that drive to-docs uploaded before the IDs became invisible (2026-11-20): every {#id} it shows — at the end of a slide heading, in the ID cell of an answer row — becomes a named range on that heading or answer (the reader takes the ID from it), the visible text is deleted, and the emptied ID column of each block form is deleted (--keep-id-column: left empty). Each document is first changed on a copy and compiled with the site's blocks from --code: when its page would change, nothing is written and the run stops. Without --apply nothing is written at all (a dry run): each document's counts are printed. With --apply each document is changed by one batchUpdate at the revision just read (a document someone edited meanwhile is refused and left as it is; run again), then read back and compiled again. The documents: those a to-docs manifest records as done (--manifest), every document under a Drive folder (--folder), or one (--doc). Your OAuth client must be the one the documents were uploaded with (FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID, FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET; scope drive.file: the tool reaches only the files it created). A rerun is safe: a document without visible IDs has nothing to do. Run --apply only once the server reads invisible IDs (the engine with the Google Docs reader of 2026-11-20): an older reader gives such slides Google's heading IDs. Exit status 1 when a page would change or changed, or a document could not be read or changed.

```text
foliwake drive stamp-ids [flags]
```

| Flag | Description |
| --- | --- |
| `--apply` | write the changes (without it: a dry run) |
| `--code <value>` | the site's code folder (the one with components/) |
| `--doc <value>` | one document (its Drive file ID) |
| `--folder <value>` | every Google Docs document under this Drive folder ID (subfolders too) |
| `--help` | Show CLI help. |
| `--keep-id-column` | empty the ID cells of answer rows but keep the column |
| `--manifest <value>` | the manifest of a `drive to-docs --tree … --upload` run: its done documents |

```bash
foliwake drive stamp-ids --doc <document ID> --code ../site/build
foliwake drive stamp-ids --manifest ./to-docs/manifest.json --code ../site/build
foliwake drive stamp-ids --manifest ./to-docs/manifest.json --code ../site/build --apply
```

### `foliwake drive strip-ids`

Remove the visible {#id} of Google Docs lessons; slides get the slug of their heading, checked

For each Google Docs lesson that drive to-docs uploaded before 2026-11-20: the {#id} at the end of every slide heading and the ID column of every block form are deleted (a form that holds a picture keeps the column, emptied and narrowed: deleting it would make Google re-create the picture). A slide then gets the slug of its heading text as its ID (like Adobe EDS: «Рука поднята» → ruka-podnyata), so links to its old ID stop working; each change is listed old → new. An answer whose text or place would not give it the same ID (answer IDs carry meaning) keeps it, typed at the end of its text: Налево {#left}. Each document is first changed on a copy and compiled with the site's blocks from --code: when its page would change in anything but those slide IDs, nothing is written and the run stops. Without --apply nothing is written at all (a dry run). With --apply the same requests first run on a Drive copy of the document (in a folder "Foliwake strip-ids checks (safe to delete)" in My Drive; the copy is deleted afterwards), which is read back and checked: when Google changed the copy's page otherwise than expected, the document is not written and the run stops, naming the first line that changed and a diagnostic file (strip-ids-diagnostics/&lt;document ID&gt;-&lt;time&gt;.json beside the ledger: the requests sent and the element that differs, as Google and as the local check have it; document content only). Then each document is changed by one batchUpdate at the revision just read (a document someone edited meanwhile is refused and left as it is; run again), then read back and compiled again, and recorded in the ledger (--ledger), so a rerun skips it and never deletes an {#id} an author types later. The documents: those a to-docs manifest records as done (--manifest), every document under a Drive folder (--folder), or one (--doc). Your OAuth client must be the one the documents were uploaded with (FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID, FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET; scope drive.file). Run --apply only once the server reads slugs (the Google Docs reader of 2026-11-21): an older one gives such slides Google's heading IDs. Exit status 1 when a page would change or changed, or a document could not be read or changed.

```text
foliwake drive strip-ids [flags]
```

| Flag | Description |
| --- | --- |
| `--apply` | write the changes (without it: a dry run) |
| `--code <value>` | the site's code folder (the one with components/) |
| `--doc <value>` | one document (its Drive file ID) |
| `--folder <value>` | every Google Docs document under this Drive folder ID (subfolders too) |
| `--help` | Show CLI help. |
| `--ledger <value>` | the file that records the stripped documents (default: strip-ids.json beside --manifest, else in the current folder) |
| `--manifest <value>` | the manifest of a `drive to-docs --tree … --upload` run: its done documents |

```bash
foliwake drive strip-ids --doc <document ID> --code ../site/build
foliwake drive strip-ids --manifest ./to-docs/manifest.json --code ../site/build
foliwake drive strip-ids --manifest ./to-docs/manifest.json --code ../site/build --apply
```

### `foliwake drive to-docs`

Move a Markdown lesson of a Drive folder to a Google Docs document (same page), checked first

Writes the lesson in the block-table convention of Google Docs lessons and checks that the document compiles to the same page (body, title, description) as the Markdown file, with the site's blocks from --code. Without --upload nothing leaves this computer: the Word file is written to --out for inspection (a dry run). --upload --folder &lt;ID&gt; uploads it into the lesson's Drive folder as a Google Docs document named like the file ("ru"), with your OAuth client (FOLIWAKE_GOOGLE_OAUTH_CLIENT_ID, FOLIWAKE_GOOGLE_OAUTH_CLIENT_SECRET; a "Desktop app" client; scope drive.file: the tool sees only the files it creates), reads it back and checks it again. --tree &lt;dir&gt; moves every page of a folder in one language (--lang) into a NEW Drive folder tree: the files the source's rules (--mappings) publish in that language are written as Word files under --out, mirroring the folders, and checked; with --upload --to &lt;ID of the new root&gt; the folders are mirrored there (a folder named like --tree, then the same folder names) and each document is uploaded, read back and checked again. A manifest (--manifest, default &lt;out&gt;/manifest.json) records each lesson, so a rerun skips what is done and retries the rest. The source tree is never changed; there is no --commit in this mode. --path-prefix /v2 makes the new tree a second source beside the old one: its rules put every page under /v2, and &lt;out&gt;/&lt;source-id&gt;.source.json and .mappings.json are written with the commands that add it (the old source and its pages stay as they are). --commit --archive &lt;dir&gt; then moves the Markdown file out of the source folder, so the next sync lets the document take over the page (SOURCE_PAGE_REPLACED: same page ID, address and history). A slide's ID is the slug of its heading text in the document (a heading whose ID changes is only noted); an answer whose text or place would not give it its ID gets it typed at the end of its text ({#left}); --stamp-ids writes no ID and keeps the lesson's IDs as invisible named ranges instead, as before 2026-11-21. Every difference is listed; pictures Google re-encoded are compared by their pixels (the same picture is a note, not a difference; --save-images &lt;dir&gt; writes the document's pictures to look at). A difference stops the run unless --accept-diff. Exit status 1 when the lesson cannot move or the pages differ.

```text
foliwake drive to-docs [flags]
```

| Flag | Description |
| --- | --- |
| `--accept-diff` | go on although the pages differ (the differences are listed) |
| `--archive <value>` | with --commit: a folder outside the source folder for the Markdown file |
| `--code <value>` | the site's code folder (the one with components/) |
| `--commit` | after a passed check, move the Markdown file to --archive |
| `--doc <value>` | check a document this tool uploaded before (its Drive file ID) instead of uploading again |
| `--file <value>` | the Markdown lesson in the local Drive folder (…/lesson/ru.md) |
| `--folder <value>` | with --upload: the Drive folder ID of the lesson's lesson/ folder |
| `--help` | Show CLI help. |
| `--include <value>` | with --tree: the kinds that move, comma-separated (the rules' "kind"; a page without one is "lesson"); default: all |
| `--lang <value>` | with --tree: the language whose pages move (the rules' "lang" value) |
| `--manifest <value>` | with --tree --upload: the manifest file (default: &lt;out&gt;/manifest.json) |
| `--mappings <value>` | with --tree: a JSON file with the source's mappings rules (a list, or the source object) |
| `--out <value>` | where the Word file is written (default: ./&lt;name&gt;.docx); with --tree, the folder for the Word files (default: ./to-docs) |
| `--path-prefix <value>` | with --tree: the new tree is a second source with every page path under this prefix (e.g. /v2); its source and rules are written to --out |
| `--save-images <value>` | with --upload or --doc: write the document's pictures, as Google serves them, to this folder |
| `--site-url <value>` | the site's address (e.g. https://lessons.example.org): a link to a page of the site (/lessons/x) is written under it and read back as /lessons/x |
| `--source-id <value>` | with --path-prefix: the second source's ID (default: lessons-docs) |
| `--stamp-ids` | keep the lesson's slide and answer IDs as invisible named ranges (default: slides get the slug of their heading, answers that need it a typed {#id}) |
| `--subfolder <value>` | with --tree --upload: the folder created under --to that mirrors --tree (default: the name of --tree; "" for --to itself) |
| `--to <value>` | with --tree --upload: the Drive folder ID of the new root |
| `--tree <value>` | every page of this local Drive folder (the source's folder, e.g. …/Lessons/Georgia) in --lang |
| `--upload` | upload the Word file as a Google Docs document and check the real document |

```bash
foliwake drive to-docs --file "<Drive>/Lessons/<topic>/<lesson>/lesson/ru.md" --code ../site/build
foliwake drive to-docs --file …/lesson/ru.md --code ../site/build --upload --folder <lesson/ folder ID>
foliwake drive to-docs --file …/lesson/ru.md --code ../site/build --doc <document ID> --commit --archive "<Drive>/Lessons/archive/<lesson>/lesson"
foliwake drive to-docs --tree "<Drive>/Lessons/Georgia" --mappings rules.json --code ../site/build --lang ru --out ./to-docs --path-prefix /v2 --site-url https://lessons.example.org
foliwake drive to-docs --tree "<Drive>/Lessons/Georgia" --mappings rules.json --code ../site/build --lang ru --out ./to-docs --path-prefix /v2 --site-url https://lessons.example.org --upload --to <new root folder ID>
```

### `foliwake index build`

Build one indexed file (.fwix) from CSV or JSONL rows, under the public-projection policy of a dataset document: only authorized columns, only public rows, an accepted schema, and no credential value that the site configuration names (when there is one; otherwise it says "no secret check"). Prints names and counts, never row values

```text
foliwake index build [INPUT] [flags]
```

| Flag | Description |
| --- | --- |
| `--block-size <value>` | uncompressed block size: 4k to 1m, a power of two |
| `--config <value>` | the site configuration whose credential values rows are checked against |
| `--dataset <value>` | the dataset document (tabular-dataset/1) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--delimiter <value>` | CSV delimiter |
| `--file <value>` | the file entry of the document to build |
| `--format <value>` | input format when the names do not tell |
| `--json` | Format output as json. |
| `--memory <value>` | the sort buffer capacity, at least 1m; growing, sorting and merging add short-lived copies and small buffers (see the limitations) |
| `--out <value>` | the .fwix to write (replaced only after the whole check passes) |
| `--work <value>` | the folder for a private work folder (default: the system temp folder) |

```bash
foliwake index build stores.csv --dataset stores.dataset.json --file stores --out data/stores.fwix
foliwake index build part-1.jsonl.gz part-2.jsonl.gz --dataset d.json --file openings --out o.fwix
```

### `foliwake index verify`

Check a whole indexed file (.fwix): header, meta, every index page, every block and every payload. Prints counts and the key spec, never keys or values

```text
foliwake index verify [FILE] [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |

```bash
foliwake index verify data/stores.fwix
```

### `foliwake inspect page`

Show what pages use in storage, whether each file is there and what keeps it; reads names, sizes and records only (admins; core sites.storageGraph)

```text
foliwake inspect page [PAGES] [flags]
```

| Flag | Description |
| --- | --- |
| `--at <value>` | an earlier live release (sr_…, as `site status` and --json show it) |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--diff` | compare with the release before |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--max-checks <value>` | check at most this many files (default 300); on the server itself only, refused with --server |
| `--preview` | the current preview instead of live |
| `--refresh` | read the storage again, past the answer the server keeps for 30 seconds |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--timeout <30s>` | answer after at most this time (default 10s); on the server itself only, refused with --server |

```bash
foliwake inspect page /guide/start
foliwake inspect page id:guide-start /guide/maps --diff
foliwake inspect page /guide/start --at sr_… --json
```

### `foliwake login`

Sign this computer in to a Foliwake server through the browser (device code)

```text
foliwake login [SERVER] [flags]
```

| Flag | Description |
| --- | --- |
| `--browser` | open the approval page in the browser (--no-browser only prints its address) |
| `--default` | make this server the default of other commands (the first sign-in always is) |
| `--insecure-storage` | keep the token of a sign-in in a 0600 file even when a system keychain works (without one, the file is used anyway) |
| `--json` | Format output as json. |

```bash
foliwake login https://foliwake.example
foliwake login http://localhost:8080 --default
foliwake login 127.0.0.1:8098 --no-browser
```

### `foliwake logout`

Revoke this computer’s sign-in to a Foliwake server and forget its token

```text
foliwake logout [SERVER] [flags]
```

| Flag | Description |
| --- | --- |
| `--forget-only` | forget the token here even when the server cannot revoke it (it then stays valid there until it expires) |
| `--json` | Format output as json. |

```bash
foliwake logout
foliwake logout https://foliwake.example
foliwake logout cloud
```

### `foliwake migration commit`

Release the reviewed preview of new code: code and pages go live as one site release (core migration.commit)

```text
foliwake migration commit [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the reviewed preview and its code, sr_…@cd_… (`site status` prints them) |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--sequence <value>` | deployment ordering, e.g. a CI run id; an older one than live code is refused |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake migration commit --expect sr_…@cd_…
foliwake migration commit --expect sr_…@cd_… --sequence <ci run id> --json
```

### `foliwake migration prepare`

Rebuild every live page against prepared code as the preview; live is unchanged (core migration.prepare)

```text
foliwake migration prepare [CODE] [flags]
```

| Flag | Description |
| --- | --- |
| `--add <value>` | pages that are not live and join the site with it (comma-separated IDs) |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--content <value>` | this folder instead of the site's content sources; refused when they need the page ledger |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--remove <value>` | live pages that leave the site with it (comma-separated IDs) |
| `--rev <value>` | the commit the code was prepared from, recorded with the preview |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake migration prepare cd_…
foliwake migration prepare cd_… --rev <sha> --json
foliwake migration prepare cd_… --remove old-page --add new-page
```

### `foliwake next init`

Set up Foliwake pages in this Next.js app (runs `npx @foliwake/next init`)

Takes the same flags as `npx @foliwake/next init`; `foliwake next init --help` lists them. Writes FOLIWAKE_URL to .env.local, wraps next.config in withFoliwake(), and adds one route file and one page.

```text
foliwake next init [flags]
```

```bash
foliwake next init --url https://my-site.example.org
foliwake next init --url https://my-site.example.org --preview --dry-run
```

### `foliwake operation cancel`

Ask a long operation to stop: a queued one stops at once, a running one when it can (core operations.cancel)

```text
foliwake operation cancel [ID] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake operation cancel co_…
```

### `foliwake operation gc`

Show how much the long lists of old operations hold, and remove them with --apply

An old sync keeps a list of its items. An old preview or publication keeps the details of the pages it prepared; those can go, the IDs of its pages stay, and so do the operations. The site setting `operationDetails.keepDays` says after how many days (90; 7 to 3650, or "forever"). Without --apply it only reads: how much is how old, what stays and why, and what blocks a site. With --apply it shows the same, asks, and removes the lists for good; it can be stopped, and run again. It works on the state databases of this computer, never on the store.

```text
foliwake operation gc [flags]
```

| Flag | Description |
| --- | --- |
| `--apply` | remove the lists, after a question |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--site <value>` | only this site (default: every site of the configuration) |
| `--yes` | with --apply: do not ask; needed without a terminal |

```bash
foliwake operation gc
foliwake operation gc --site my-site --json
foliwake operation gc --site my-site --apply
```

### `foliwake operation get`

One long operation: its state, stage, delivery and result (core operations.get)

```text
foliwake operation get [ID] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake operation get co_… --json
```

### `foliwake operation list`

The latest long operations of a site, newest first (core operations.list)

```text
foliwake operation list [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--limit <value>` | how many (default 50) |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake operation list
foliwake operation list --limit 5 --json
```

### `foliwake operation recover`

Check interrupted operations and try to settle them, with the engine’s interrupted work and pending cache refreshes; never runs an operation again. A publication, rollback, unpublish or code release that stopped on its way may go live now: it is named and asked about first (core operations.recover)

```text
foliwake operation recover [flags]
```

| Flag | Description |
| --- | --- |
| `--allow-live <op_…,op_…>` | the interrupted changes that may go live, as the command listed them; refused when another one may too. It is no yes: see --yes. With --input, name them in its liveWrites |
| `--break-lock` | first remove a state lock left by a process that is gone (for example on another host name) |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--timings` | report phase timings, request counts and transferred bytes on stderr (one JSON line with --json); also FOLIWAKE_TIMINGS=1 or FOLIWAKE_TIMINGS_FILE=&lt;file&gt; |
| `--wait` | also wait (bounded) for pending cache refreshes; those still pending then stay recorded and the exit status is 3 |
| `--wait-timeout <value>` | limit of --wait in seconds (default: settle delay + 90 s) |
| `--yes` | do not ask about what may go live; required for that without a terminal and with --json (needless when only cache refreshes wait) |

```bash
foliwake operation recover --wait
foliwake operation recover --wait --yes   # scripts: also what may go live
foliwake operation recover --break-lock --wait   # only when the process named by STATE_LOCKED is gone
```

### `foliwake org create`

Create an organisation (the installation's owner only); your account becomes its admin. Sites are then created in it with `site create --org <id>` (core org.create)

```text
foliwake org create [ID] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--name <value>` | the name people see (default: the id) |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |

```bash
foliwake org create acme --name "Acme Ltd"
foliwake org create acme --json
```

### `foliwake org list`

The organisations you are a member of, with your role (the installation's owner sees every one; core org.list)

```text
foliwake org list [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |

```bash
foliwake org list
foliwake org list --json
```

### `foliwake page changes`

Compare working pages (text and images) with the live site (core content.changes)

```text
foliwake page changes [flags]
```

| Flag | Description |
| --- | --- |
| `--changed` | list only pages that differ from the live site |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--content <value>` | this folder instead of the site's content sources; refused when they need the page ledger |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake page changes
foliwake page changes --changed --json
```

### `foliwake page check`

Validate all pages and components/components.json (core content.validate)

In a project folder (foliwake.config.json) that is not linked to a site, checks the files of the project, with the Foliwake engine: the one on this computer, else in Docker. With --server, FOLIWAKE_SERVER or in a linked folder, checks the copy of the pages on the server, not the files here; the output names the server and the site.

```text
foliwake page check [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--content <value>` | this folder instead of the site's content sources; refused when they need the page ledger |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake page check
foliwake page check --site a --content ./sample-content
```

### `foliwake page replace`

Let another item of its source feed a published page (e.g. a Drive file deleted and uploaded again): the page keeps its ID, address, live version and history. Shows the plan and asks first; preview and live are unchanged until the next sync and preview/publish (core sources.replacePage)

```text
foliwake page replace [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--path <value>` | the path of the page that is live or in preview |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--with <value>` | the native ID of the source item that should feed it (a Drive file ID; `source sync --json` lists the items' native_id) |
| `--yes` | do not ask; required without a terminal and with --json |

```bash
foliwake page replace --path /lessons/signs/ru --with 1AbCdEfGhIjK
foliwake page replace --site my-site --path /lessons/signs/ru --with 1AbCdEfGhIjK --yes
```

### `foliwake page unpreview`

Remove a page from the preview, live untouched: a page that is not live leaves the preview, a live page shows its live version there again. Refused when the preview is not the one you expected (core channels.unpreview)

```text
foliwake page unpreview [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the preview site release you saw (sr_…, as `site status` shows it); refused when the preview is another one |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--latest-preview` | expect the preview as it is now (read once, before the request) |
| `--path <value>` | the path of the page in the preview |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--wait-timeout <value>` | limit of the wait for this write's cache refresh, in seconds (default: settle delay + 30 s); still pending then: exit 3, `operation recover` finishes it |

```bash
foliwake page unpreview --path /lessons/signs/ru --expect sr_…   # the preview release `site status` shows
foliwake page unpreview --path /old-draft --latest-preview
```

### `foliwake page unpublish`

Remove pages from the live site. Asks first. Refused when live is not the release you expected (core channels.unpublish)

```text
foliwake page unpublish [PAGES] [flags]
```

| Flag | Description |
| --- | --- |
| `--accept-omissions` | agree to leave out the rows named in the review (required with --yes if any are omitted) |
| `--all` | show all changes and omitted rows |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the live site release you saw (sr_…, as `site status` shows it); refused when live is another one |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--latest-live` | expect the live release as it is now (read once, before the request) |
| `--redirects` | include the redirect table, alone when no pages are named |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--wait-timeout <value>` | limit of the wait for this write's cache refresh, in seconds (default: settle delay + 30 s); still pending then: exit 3, `operation recover` finishes it |
| `--yes` | do not ask; required without a terminal and with --json |

```bash
foliwake page unpublish help --expect sr_…   # the live release `site status` shows
foliwake page unpublish old-page other --latest-live --yes --json   # scripts
```

### `foliwake preview`

Save drafts to the protected preview (default: all valid pages)

Not on core yet: it calls the engine directly until it moves onto core (channels.preview).

```text
foliwake preview [flags]
```

| Flag | Description |
| --- | --- |
| `--code <value>` | an already prepared code release to compile against instead of live code |
| `--collection <name>` | renew the lookup of this collection (several allowed) with the named pages, or alone; other lookups stay. A preview of all pages renews every one |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--content <value>` | this folder instead of the site's content sources; refused when they need the page ledger |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | machine-readable output |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |
| `--sync` | first sync the named pages from their sources (only their files are read again; other changed files are read too, unchanged ones kept), then preview only them |
| `--timings` | report phase timings, request counts and transferred bytes on stderr (one JSON line with --json; never URLs, keys or content); also FOLIWAKE_TIMINGS=1 or FOLIWAKE_TIMINGS_FILE=&lt;file&gt; |
| `--use-selected <source-id,…>` | publish/preview the previously accepted snapshot of these sources although their latest sync was not accepted |
| `--verbose` | also print codes and the engine's technical text of each problem (for support) |

```bash
foliwake preview
foliwake preview help
foliwake preview --code cd_…   # compile against prepared code
foliwake preview lesson-1 --sync   # sync and preview this page only
```

### `foliwake project preview`

Preview this project's pages on its site's server (a folder linked with site create / site link)

With --redirects, refresh the table from the server's selected sources. Add --page IDs or paths for pages from those sources. No local files are sent in this mode. By default the command sends content/ and the last commit's code, builds the preview and prints its address. Commit changes outside content/ first. Tables go inline. Large data files and files named by pointers use the server's files API. In a linked folder, `foliwake preview` runs this command. Remembers the preview in .foliwake/last-preview.json. Files it does not send are named; --json lists them in notSent, and the problems of the pages in problems.

```text
foliwake project preview [PATHS] [flags]
```

| Flag | Description |
| --- | --- |
| `--json` | Format output as json. |
| `--page <value>` | also refresh this page ID from the server copy |
| `--redirects` | include the redirect table, alone when no pages are named |
| `--verbose` | when the server does not take the pages: also the attempt and the engine's own text |

```bash
foliwake preview
foliwake preview --redirects
foliwake project preview --json
```

### `foliwake project publish`

Publish the pages your last preview changed (or the pages of the given files and folders) to live

With --redirects, review and publish only the table and any pages you name, using live code. In a folder linked to a site: with no paths, the pages the last `foliwake preview` of this folder changed, refused when the preview changed since; with paths (files or folders under content/), their pages; --page names a page by its id or address, also one that has no file here. Lists them and asks in a terminal; --yes for scripts. --expect sr_… publishes a preview you reviewed elsewhere. When the preview was built with new site code (the last commit's styles, scripts or blocks, not live yet), that code goes live with the pages in one release, which one `release rollback` undoes: the one question names both, and scripts pass --yes --with-code (--yes alone refuses). That release takes every live page as the sources have it, so it is refused when you chose some pages and another live page has edits too. Code that a migration prepared waits in the preview: then the pages go live alone, also with --yes, unless you pass --with-code. --json answers what happened in outcome. In a linked folder, `foliwake publish` runs this command.

```text
foliwake project publish [PATHS] [flags]
```

| Flag | Description |
| --- | --- |
| `--accept-omissions` | agree to leave out the rows named in the review (required with --yes if any are omitted) |
| `--all` | show all changes and omitted rows |
| `--expect <value>` | the preview release you reviewed (sr_…); default: the one the last `foliwake preview` here made |
| `--json` | Format output as json. |
| `--page <id|address>` | publish this page: its id, or its address in the preview (may be given several times) |
| `--redirects` | include the redirect table, alone when no pages are named |
| `--with-code` | also release the preview's new site code (styles, scripts, blocks), in one release with the pages |
| `--yes` | do not ask (scripts) |

```bash
foliwake publish
foliwake publish --redirects
foliwake publish --page /news --redirects --all
foliwake publish content/index.md
foliwake publish content/lessons/ --yes
foliwake publish --page /lessons/signs
foliwake publish --yes --with-code
```

### `foliwake project unpublish`

Take the pages of the given files and folders off live

In a folder linked to a site: the pages of the given files or folders under content/ go off live, if live is still the release read just before (or --expect). Lists them and asks in a terminal; --yes for scripts. --json answers what happened in outcome.

```text
foliwake project unpublish [PATHS] [flags]
```

| Flag | Description |
| --- | --- |
| `--expect <value>` | the live release you saw (sr_…); default: live as it is now |
| `--json` | Format output as json. |
| `--yes` | do not ask (scripts) |

```bash
foliwake project unpublish content/old.md
```

### `foliwake publish`

Publish selected pages to the live site

Not on core yet: it calls the engine directly until it moves onto core (channels.publish).

```text
foliwake publish [PAGES] [flags]
```

| Flag | Description |
| --- | --- |
| `--collection <name>` | publish the lookup of this collection (several allowed) as the reviewed preview has it, with the named pages or alone; needs --expect |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--content <value>` | this folder instead of the site's content sources; refused when they need the page ledger |
| `--debug` | print the underlying error, paths included, on stderr |
| `--expect <preview-release>` | publish only if the reviewed preview (its sr_… release ID, printed by `preview` and `site status`; on a branch host, the X-Publish-Expect value sr_…@cd_…), its source snapshots and the live code are unchanged and are the pair you saw; required on sites with snapshot sources |
| `--json` | machine-readable output |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |
| `--timings` | report phase timings, request counts and transferred bytes on stderr (one JSON line with --json; never URLs, keys or content); also FOLIWAKE_TIMINGS=1 or FOLIWAKE_TIMINGS_FILE=&lt;file&gt; |
| `--use-selected <source-id,…>` | publish/preview the previously accepted snapshot of these sources although their latest sync was not accepted |
| `--verbose` | also print codes and the engine's technical text of each problem (for support) |
| `--wait` | wait (bounded, see --wait-timeout) for the cache refresh; if it is still pending then, that is reported: exit 0 once the change is committed (only this operation's refresh is awaited); the pending refreshes stay recorded for `operation recover` |
| `--wait-timeout <seconds>` | limit of --wait in seconds (default: settle delay + 30 s) |

```bash
foliwake publish help
foliwake publish home questions --wait
foliwake publish help --expect sr_0123456789abcdef0123456789abcdef
```

### `foliwake redirects check`

Check the server's selected source tables against a release. Exit 1 for a refused table.

```text
foliwake redirects check [flags]
```

| Flag | Description |
| --- | --- |
| `--all` | show every row in text as well as in JSON |
| `--channel <value>` | which release to use (default preview) |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--exit-code` | exit 2 if an accepted table leaves rows out |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake redirects check --all
```

### `foliwake redirects list`

List released rules or compare live with preview.

```text
foliwake redirects list [flags]
```

| Flag | Description |
| --- | --- |
| `--all` | show every row in text as well as in JSON |
| `--changes` | show additions, replacements and removals |
| `--channel <value>` | which release to use (default preview) |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--exit-code` | exit 2 if --changes finds any matching changes |
| `--find <value>` | match part of the source or destination, case sensitive |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake redirects list --changes --find news
```

### `foliwake redirects test`

Test paths against a release or ask the site directly. Hosts, queries and fragments are dropped.

```text
foliwake redirects test [ADDRESS] [flags]
```

| Flag | Description |
| --- | --- |
| `--channel <value>` | which release to use (default preview) |
| `--column <value>` | the CSV column heading |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--exit-code` | exit 2 if any tested address returns 404 |
| `--file <value>` | one address per line or a CSV file with commas or semicolons |
| `--json` | Format output as json. |
| `--missing <value>` | write distinct missing paths to a new CSV file |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--url <value>` | ask this origin directly with HEAD (first 100 only), without following redirects |

```bash
foliwake redirects test /old
foliwake redirects test --file old.csv --column URL --missing missing.csv
foliwake redirects test --url https://example.org /old
```

### `foliwake release diff`

How the current preview differs from live, before you publish it: first what pages would lose, then the pages that are new, changed, moved or only on live, with their pictures and files, and how to publish. Changes nothing. Exit 1 when it could not be compared, or only in part (core channels.changes)

```text
foliwake release diff [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--exit-code` | exit 2 when everything was compared and there are warnings (default: exit 0 then) |
| `--json` | Format output as json. |
| `--page <address|id>` | only this page: its address in the preview or on live (/lessons/signs), or its id |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake release diff
foliwake release diff --page /lessons/signs   # that page alone, nothing cut
foliwake release diff --json --exit-code   # scripts: exit 2 when there are warnings
```

### `foliwake release rollback`

Restore earlier code, pages and redirects in a new live release. Without a release ID, go one step back (undo the latest change to live: the release live before it), after showing what changes and asking. With a release it asks too. Refused when live is not the release you expected (core channels.rollback)

```text
foliwake release rollback [TO] [flags]
```

| Flag | Description |
| --- | --- |
| `--all` | show every row in text as well as in JSON |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the live site release you saw (sr_…, as `site status` shows it); refused when live is another one |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--latest-live` | expect the live release as it is now (read once, before the request) |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--wait-timeout <value>` | limit of the wait for this write's cache refresh, in seconds (default: settle delay + 30 s); still pending then: exit 3, `operation recover` finishes it |
| `--yes` | do not ask; required without a terminal and with --json (one step back with --json and without it: the plan) |

```bash
foliwake release rollback   # one step back: shows the plan, then asks
foliwake release rollback --yes   # one step back without asking (scripts)
foliwake release rollback --json   # the plan as JSON; nothing changes
foliwake release rollback sr_… --expect sr_…
foliwake release rollback sr_… --latest-live --yes --json   # scripts
```

### `foliwake servers`

List the Foliwake servers this computer is signed in to; * marks the default

```text
foliwake servers [flags]
```

| Flag | Description |
| --- | --- |
| `--json` | Format output as json. |

```bash
foliwake servers
foliwake servers --json
```

### `foliwake servers use`

Make a signed-in server the default of commands that name no server

```text
foliwake servers use [SERVER] [flags]
```

| Flag | Description |
| --- | --- |
| `--json` | Format output as json. |

```bash
foliwake servers use https://foliwake.example
```

### `foliwake site adopt`

Bind an existing bucket and its state to a configured site; publishes nothing (core sites.adopt)

```text
foliwake site adopt [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site adopt --config foliwake.config.json --site my-site
```

### `foliwake site create`

Create this project's site on your Foliwake server (core sites.create; admin)

In a project folder (as `foliwake create` makes it), signed in with `foliwake login` to any Foliwake server: creates the site in an organisation where you are admin (--org; never chosen silently), with its repository (--repository, default: the folder's Git origin), and release 1 from the folder's last commit (its code and pages, sent as a Git bundle), links the folder to it and prints what to set up next (GitHub, workflows, content sources). Nothing on GitHub is changed. The site takes the settings of foliwake.config.json that say how content/ is read (address rules, owned paths, images, data files, collections). To use a site that exists already: `foliwake site link <id>`.

```text
foliwake site create [ID] [flags]
```

| Flag | Description |
| --- | --- |
| `--code` | send the last commit for release 1 (--no-code: release 1 waits for the first code prepare) |
| `--json` | Format output as json. |
| `--org <value>` | the organisation (default: the only one where you may create sites; several: asked in a terminal, refused without one) |
| `--relink` | replace the link of this folder (.foliwake/connection.json) to another server or site without asking |
| `--repository <value>` | where the code lives, e.g. https://github.com/acme/mytest (the server checkout's origin; default: this folder's Git origin as an https:// address; `none`: no repository yet) |
| `--server <value>` | the Foliwake server (origin, host, or `cloud` for Foliwake Cloud; default: $FOLIWAKE_SERVER, else the only server you are signed in to; several: asked in a terminal, refused without one) |
| `--skip-settings` | create the site even when it cannot take every setting of foliwake.config.json (they are listed); default: refused before anything is created |

```bash
foliwake site create mytest
foliwake site create mytest --repository https://github.com/acme/mytest
foliwake site create mytest --server foliwake.example --no-code
```

### `foliwake site delete`

Delete a site from the server (an admin of its organisation): its settings and history go, its state and checkout are set aside, its bucket is kept for the operator to empty. Refused while it works, has live pages (unless --force) or memberships, invitations or CI keys name it (core sites.delete)

```text
foliwake site delete [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--confirm <value>` | the site id, typed again: confirms without a question (needed without a terminal and with --json) |
| `--debug` | print the underlying error on stderr |
| `--force` | delete a site whose live release has pages (they stop being served) |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site delete --site old-site
foliwake site delete --site old-site --confirm old-site --json
```

### `foliwake site edit`

Edit a stored site's settings in $VISUAL or $EDITOR; saved only if nobody changed the site meanwhile (core sites.update)

```text
foliwake site edit [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the revision you saw (`site show`); default: the one opened in the editor |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site edit --site my-site
```

### `foliwake site history`

Who changed a stored site's settings, when, and which settings (core sites.history)

```text
foliwake site history [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--limit <value>` | how many changes, newest first (default 20) |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site history --site my-site
foliwake site history --site my-site --limit 50 --json
```

### `foliwake site link`

Link this project folder to an existing site on your Foliwake server (developer or admin)

Signed in with `foliwake login` to any Foliwake server: checks that the site exists and that you are a developer or admin of its organisation, and writes .foliwake/connection.json in this folder. Nothing changes on the server. A second developer who cloned the repository only links.

```text
foliwake site link [ID] [flags]
```

| Flag | Description |
| --- | --- |
| `--json` | Format output as json. |
| `--relink` | replace the link of this folder (.foliwake/connection.json) to another server or site without asking |
| `--server <value>` | the Foliwake server (origin, host, or `cloud` for Foliwake Cloud; default: $FOLIWAKE_SERVER, else the only server you are signed in to; several: asked in a terminal, refused without one) |

```bash
foliwake site link mytest
foliwake site link mytest --server foliwake.example
```

### `foliwake site list`

Configured sites with hosts, repositories and bindings (core sites.list)

```text
foliwake site list [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |

```bash
foliwake site list --config foliwake.config.json
foliwake site list --json
```

### `foliwake site preview-token`

A site's preview token, for an app that reads preview (HTTP Basic, user preview); site admins only, and every answer is written to the audit log without the value (core sites.previewToken)

```text
foliwake site preview-token [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site preview-token --site my-site
foliwake site preview-token --site my-site --json
```

### `foliwake site reset-storage`

Recreate a site's storage in one action: archive its state, delete its objects in its own bucket, bind both again, prepare its code (release 1) and sync its sources. Publishes nothing: live is EMPTY (no pages) until you publish again. Prints the plan first and asks for the site id (the installation's owner only; core sites.resetStorage)

```text
foliwake site reset-storage [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--confirm <value>` | the site id, typed again: confirms the reset without a question (needed without a terminal and with --json) |
| `--debug` | print the underlying error on stderr |
| `--dry-run` | print the plan (what is lost, what is done) and change nothing |
| `--json` | Format output as json. |
| `--rev <value>` | the commit to prepare again (default: the commit live code came from, else HEAD) |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site reset-storage --site my-site --dry-run
foliwake site reset-storage --site my-site
foliwake site reset-storage --site my-site --confirm my-site --json
```

### `foliwake site set`

Change one setting of a stored site, only if nobody changed the site since it was read (core sites.update)

```text
foliwake site set [PATH] [VALUE] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--expect <value>` | the revision you saw (`site show`); default: the one read just before the change |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--unset` | remove the setting instead of setting it |

```bash
foliwake site set --site my-site media.resize engine
foliwake site set --site my-site branchHostDomain preview.foliwake.example --expect 3
foliwake site set --site my-site liveAliases --unset
```

### `foliwake site show`

A site's stored settings and their revision, on a server that keeps its sites in a database (core sites.get)

```text
foliwake site show [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site show --site my-site
foliwake site show --site my-site --json
```

### `foliwake site status`

Live, preview, code and pending work at a glance (core sites.status)

```text
foliwake site status [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake site status
foliwake site status --site my-site --json
```

### `foliwake site unlink`

Remove this project folder's link to its site (.foliwake/connection.json); the server is not changed

Removes .foliwake/connection.json from this folder, so `foliwake preview` and `publish` no longer go to that site. Nothing is sent to the server: the site, its releases and its pages stay there. Prints the server and site it unlinked. A folder that is not linked is not an error: it says so and exits 0. A connection file this version cannot read is left as it is unless --force. To move a project to another server: `foliwake site unlink`, then `foliwake site create <id> --server <server>` (or `site link <id> --server <server>`).

```text
foliwake site unlink [flags]
```

| Flag | Description |
| --- | --- |
| `--force` | also remove a .foliwake/connection.json this version cannot read |
| `--json` | Format output as json. |

```bash
foliwake site unlink
foliwake site unlink --json
foliwake site unlink --force
```

### `foliwake source add`

Adds a content source to a site: checks it first (settings, credentials, connection, files and their addresses), then saves it after a confirmation; nothing is fetched (core sources.probe, sources.add)

```text
foliwake source add [flags]
```

| Flag | Description |
| --- | --- |
| `--allow-private-host <value>` | a host on a private network the source may reach, e.g. a Drupal inside the server's network (operator.allowPrivateHosts; the installation's owner only; repeatable) |
| `--base-url <value>` | Drupal: the site address |
| `--basic-password <value>` | Drupal: the credential name of its password |
| `--basic-user <value>` | Drupal: the credential name of a read-only user name (HTTP Basic) |
| `--branch <value>` | Git: the branch (default main) |
| `--check-only` | check and print, save nothing |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--display-name <value>` | the name the dashboard shows |
| `--folder <value>` | Google Drive or Google Docs: the folder link or ID |
| `--force` | save even when the connection check fails |
| `--id <value>` | the new source id (lower case, digits, "-") |
| `--identity <value>` | Google Drive: file-id (default; renames keep the page) or front-matter |
| `--json` | Format output as json. |
| `--key <value>` | Google Drive or Docs: the credential name of the service-account key (default GOOGLE_SA_KEY) |
| `--language <value>` | Drupal: a language code, the default first (repeatable) |
| `--list-title <value>` | Drupal: the heading of the article list page, per --language in the same order (repeatable) |
| `--mappings <value>` | a JSON file with path mapping rules (default: each file names its address) |
| `--owns <value>` | a path the source owns, such as /lessons or "=/" (repeatable) |
| `--page <value>` | Google Docs: &lt;document link or ID&gt;=&lt;page path&gt;, one published page (repeatable) |
| `--plugin <value>` | the connector |
| `--repository <value>` | Git: the https address of the repository |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--subfolder <value>` | Google Drive or Git: the folder inside that holds the pages |
| `--token <value>` | Git: the credential name of a read-only token (private repository) |
| `--yes` | save without asking (scripts) |

```bash
foliwake source add --site my-site --id lessons --owns /lessons --folder https://drive.google.com/drive/folders/1AbC…
foliwake source add --site docs --plugin git-markdown --id docs --owns /docs --repository https://github.com/acme/docs
foliwake source add --site news --plugin drupal --id news --owns /articles --base-url https://cms.example.org --language en --list-title "News"
foliwake source add --site docs --plugin google-docs --id guides --owns /guides --page https://docs.google.com/document/d/1AbC…/edit=/guides/intro
```

### `foliwake source adopt-pages`

Let a source take over published pages that no source owns yet (published by an earlier configuration: one folder), at paths it owns; preview and live are unchanged (core sources.adoptPages)

```text
foliwake source adopt-pages [SOURCE] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake source adopt-pages git
foliwake source adopt-pages git --site a --json
```

### `foliwake source check`

Checks content sources without changing anything: settings, credentials, the connection and, with --listing, the files and the page addresses they would get; a saved source (--source) or a new one described with the flags of `source add` (--id …) (core sources.probe)

```text
foliwake source check [flags]
```

| Flag | Description |
| --- | --- |
| `--allow-private-host <value>` | a host on a private network the source may reach, e.g. a Drupal inside the server's network (operator.allowPrivateHosts; the installation's owner only; repeatable) |
| `--base-url <value>` | Drupal: the site address |
| `--basic-password <value>` | Drupal: the credential name of its password |
| `--basic-user <value>` | Drupal: the credential name of a read-only user name (HTTP Basic) |
| `--branch <value>` | Git: the branch (default main) |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--display-name <value>` | the name the dashboard shows |
| `--folder <value>` | Google Drive or Google Docs: the folder link or ID |
| `--id <value>` | the new source id (lower case, digits, "-") |
| `--identity <value>` | Google Drive: file-id (default; renames keep the page) or front-matter |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--key <value>` | Google Drive or Docs: the credential name of the service-account key (default GOOGLE_SA_KEY) |
| `--language <value>` | Drupal: a language code, the default first (repeatable) |
| `--list-title <value>` | Drupal: the heading of the article list page, per --language in the same order (repeatable) |
| `--listing` | also list the files and their page addresses (slower: reads the whole source) |
| `--mappings <value>` | a JSON file with path mapping rules (default: each file names its address) |
| `--max <value>` | at most this many files in the listing (default 500) |
| `--owns <value>` | a path the source owns, such as /lessons or "=/" (repeatable) |
| `--page <value>` | Google Docs: &lt;document link or ID&gt;=&lt;page path&gt;, one published page (repeatable) |
| `--plugin <value>` | the connector |
| `--repository <value>` | Git: the https address of the repository |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--source <value>` | one source of the site (default: every enabled source) |
| `--subfolder <value>` | Google Drive or Git: the folder inside that holds the pages |
| `--token <value>` | Git: the credential name of a read-only token (private repository) |

```bash
foliwake source check --site my-site
foliwake source check --site my-site --source lessons --listing
foliwake source check --site news --plugin drupal --id news --owns /articles --base-url https://cms.example.org --language en
foliwake source check --site my-site --input '{"site":"my-site","candidate":{…}}'
```

### `foliwake source gc`

Remove old local source snapshots, and the bytes only they held (a dry run unless --apply)

Keeps, per source: the selected snapshot, those an operation that has not finished may need, those the newest preview was built from, the last 3 used ones and those used in the last 30 days. The site setting `snapshots` changes the two numbers: keepLast (1 to 1000) and keepDays (7 to 3650, or "forever"). Prints the values in force and how many bytes each reason holds. The files of a source removed for good go a week after its removal, once a preview without it was made. The same runs for one source after every sync that selected a new snapshot of it. Never touches the store: live pages, history and rollback do not need old snapshots.

```text
foliwake source gc [flags]
```

| Flag | Description |
| --- | --- |
| `--apply` | remove them (default: only list what would be removed) |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--json` | Format output as json. |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |

```bash
foliwake source gc
foliwake source gc --apply
```

### `foliwake source list`

The site's content sources: plugin, owned paths and selected snapshot (core sources.list)

```text
foliwake source list [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake source list
foliwake source list --site a --json
```

### `foliwake source mappings check`

Dry run of a source's path mappings over the documents it already has (the selected snapshot, or a working folder's files): each document's page path now and with the rules, unmatched files and problems; reads no upstream and changes nothing (core sources.mappingsCheck)

```text
foliwake source mappings check [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--file <value>` | check the rules in this JSON file (a list of rules) instead of the configured ones; needs --source |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--source <value>` | only this source (default: every source with path mappings) |

```bash
foliwake source mappings check
foliwake source mappings check --site my-site --source docs-en
foliwake source mappings check --source docs-en --file mappings.json
```

### `foliwake source pending`

Edits waiting in the content sources that the selected snapshots do not have: a read-only check, nothing is fetched into a snapshot or stored (core sources.pending)

```text
foliwake source pending [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--source <value>` | content source id of the site (see `source list`; default: every source) |

```bash
foliwake source pending
foliwake source pending --source lessons --json
```

### `foliwake source plugins`

Registered content-source plugins, their versions and the planned catalog (core sources.plugins)

```text
foliwake source plugins [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |

```bash
foliwake source plugins
foliwake source plugins --debug   # why a plugin failed, on stderr
```

### `foliwake source remove`

Take a disabled source with a remote upstream out of a site for good: it leaves the settings and the preview, and the server frees its files about a week later. It cannot be undone. Shows the plan first and asks for the source's id, makes a preview of every page and lets the server compare it; it never publishes. Run it again after an interruption: it goes on. Exits 1 when it is blocked, failed or not finished (core sources.removePlan, sources.remove)

```text
foliwake source remove [SOURCE] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--confirm <value>` | the source id, typed again: agrees to the plan without a question (needed without a terminal). It counts once: after lost removals were written back, or when the plan changed, the command stops |
| `--debug` | print the underlying error on stderr |
| `--dry-run` | print the plan (what goes, what stays, what blocks it), change nothing |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |

```bash
foliwake source remove old-docs --dry-run
foliwake source remove old-docs
foliwake source remove old-docs --site my-site --confirm old-docs --json
```

### `foliwake source sync`

Read content sources into private snapshots and select them; preview and live are unchanged (core sources.sync)

```text
foliwake source sync [flags]
```

| Flag | Description |
| --- | --- |
| `--code <value>` | the prepared code of a migration: read and check the sources against it instead of live code |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error on stderr |
| `--full` | read every item of the source again (no incremental sync: unchanged items are not kept from the selected snapshot) |
| `--input <value>` | raw JSON for the full operation input; overrides the other input flags |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |
| `--site <value>` | site id (default: the site this folder is linked to, else the only site of the configuration or server) |
| `--source <value>` | content source id of the site (see `source list`; default: every enabled source) |
| `--timings` | report phase timings, request counts and transferred bytes on stderr (one JSON line with --json); also FOLIWAKE_TIMINGS=1 or FOLIWAKE_TIMINGS_FILE=&lt;file&gt; |
| `--verbose` | also print codes, snapshots, attempts and the engine's technical text (for support) |

```bash
foliwake source sync
foliwake source sync --source content --json
foliwake source sync --source lessons --full
foliwake source sync --code cd_…   # before `migration prepare cd_…`
```

### `foliwake update`

Update this CLI to the latest @foliwake/cli on npm (a server in Docker: `foliwake docker update`) On macOS and Linux a global npm install of this CLI is updated with npm, never with sudo. Other installs (pnpm, Yarn, Bun, a project dependency, an npx run, other systems) get the command to run instead.

```text
foliwake update [flags]
```

| Flag | Description |
| --- | --- |
| `--check` | only say the installed and latest versions and the command it would run |
| `--json` | Format output as json. |
| `--yes` | run the update without being asked (needed without a terminal) |

```bash
foliwake update
foliwake update --check
foliwake update --yes --json
```

### `foliwake whoami`

Show the server, who this command acts as and what it may do (core whoami)

```text
foliwake whoami [flags]
```

| Flag | Description |
| --- | --- |
| `--debug` | print the underlying error on stderr |
| `--json` | Format output as json. |
| `--server <value>` | call this Foliwake server (origin or host) instead of the local configuration (default: the folder's .foliwake/connection.json, then $FOLIWAKE_SERVER, then your default server) |

```bash
foliwake whoami
foliwake whoami --server cloud
foliwake whoami --json
```

<!-- commandsstop -->

## Server processes

These start a server and keep running until Ctrl+C (or SIGTERM). They are not core operations: they take no `--json`, `--input` or `--server`, and the servers they start call core themselves where they change a site.

<!-- processes -->

### `foliwake admin`

Local configuration dashboard on 127.0.0.1 (default port 8099)

A server process, not a core operation: the dashboard for one configuration file, on loopback only, with sign-in by account, until Ctrl+C. The dashboard itself calls core.

```text
foliwake admin [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--create` | allow a configuration file that does not exist yet (the first saved site creates it) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--drafts-dir <value>` | where unfinished "Add site" setups are kept (default $FOLIWAKE_ADMIN_DRAFTS_DIR, else .&lt;config file name&gt;.admin-drafts next to the configuration; created 0700) |
| `--history-domain <value>` | local override of the history host domain (default addresses.historyDomain, else history.localhost) |
| `--history-port <value>` | loopback port of the read-only website history listener (default 8097; 0 picks a free one) |
| `--port <value>` | port to listen on (default 8099; 0 picks a free one) |

```bash
foliwake admin --config foliwake.config.json
foliwake admin --config new.config.json --create --port 0
```

### `foliwake api serve`

Serve core over HTTP with account sign-in and CLI login (device code), on 127.0.0.1

```text
foliwake api serve [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder); sign-in state is kept beside it |
| `--debug` | print failures with their paths on stderr |
| `--port <value>` | loopback port (default 8098; 0 picks a free one) |
| `--public-origin <value>` | where browsers and the CLI reach this listener, e.g. https://foliwake.example behind a gateway (default: $FOLIWAKE_PUBLIC_ORIGIN, else http://127.0.0.1:&lt;port&gt;) |
| `--trust-proxy` | behind a gateway: rate limits use the last X-Forwarded-For entry as the client address |

```bash
foliwake api serve --config foliwake.config.json
foliwake api serve --config /site/foliwake.config.json --public-origin https://foliwake.example --trust-proxy
```

### `foliwake dev`

Serve working files with live diagnostics (http://127.0.0.1:3000)

A server process, not a core operation: serves the working files (or the selected snapshot of the site's source) with diagnostics, until Ctrl+C. With --remote: content from the deployed preview (default) or live site, code from this checkout.

```text
foliwake dev [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--content <value>` | this folder instead of the site's content sources; refused when they need the page ledger |
| `--image <value>` | without the engine on this computer: the Foliwake image dev runs in (default: the image of the Docker instance this folder is linked to, or of the only one; else ghcr.io/foliwake/foliwake:main) |
| `--port <value>` | port to listen on (default 3000) |
| `--remote <[preview|live]>` | content from the deployed preview (default) or live site, local components/, scripts/ and styles/; endpoints from ./foliwake.remote.json. Live only when named; never a fallback |
| `--remote-auth-env <NAME>` | with --remote-url: NAME of the environment variable holding the HTTP Basic password (never the password itself) |
| `--remote-auth-user <value>` | with --remote-auth-env: the HTTP Basic user name |
| `--remote-config <value>` | with --remote: another endpoints file than ./foliwake.remote.json (same format, secret-free) |
| `--remote-url <value>` | remote mode with this site origin instead of foliwake.remote.json (https; http only for loopback) |
| `--site <value>` | site id from the project configuration (required when it lists several sites) |
| `--watch` | watch local components/, scripts/, styles/ and Markdown content and reload open browser pages after changes (one reload per burst of saves; problems are shown in the page until fixed). Without it, refresh by hand |
| `--watch-polling` | with --watch: detect code changes by polling file stats (default on macOS); --no-watch-polling: native file-system events (default elsewhere). Precedence: this flag, then FOLIWAKE_WATCH_POLLING=1\|0, then CHOKIDAR_USEPOLLING, then the platform default |

```bash
foliwake dev
foliwake dev --watch
foliwake dev --port 3001
foliwake dev --config foliwake.config.json --site a
foliwake dev --remote --watch            # in the frontend checkout: preview content, local code
foliwake dev --remote live --port 3001
foliwake dev --remote-url https://preview.foliwake.example --remote-auth-user owner --remote-auth-env PREVIEW_PASSWORD
```

### `foliwake integration serve`

Editor integration API and review route (Drupal editor; 127.0.0.1:8095 by default)

A server process, not a core operation: the editor integration API and its review route, until Ctrl+C. It calls core as the integration service.

```text
foliwake integration serve [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--connections <value>` | editor integration connections file (environment variable NAMES only) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--port <value>` | port to listen on (default 8095; 0 picks a free one) |

```bash
foliwake integration serve --config foliwake.config.json --connections integration.json
foliwake integration serve --config foliwake.config.json --connections integration.json --port 0
```

### `foliwake serve`

Serve published content: live (8080), preview (8081) or all

A server process, not a core operation: every configured site on the shared live and preview listeners, read from their stores, until Ctrl+C. Preview needs the preview token; beyond loopback it needs TLS.

```text
foliwake serve [TARGET] [flags]
```

| Flag | Description |
| --- | --- |
| `--config <value>` | project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder) |
| `--debug` | print the underlying error, paths included, on stderr |
| `--live-port <value>` | live port for `serve all` (default 8080) |
| `--port <value>` | port to listen on (`serve live` or `serve preview`) |
| `--preview-host <value>` | bind preview beyond loopback (requires --tls-cert, --tls-key and a preview token) |
| `--preview-port <value>` | preview port for `serve all` (default 8081) |
| `--tls-cert <value>` | PEM certificate for HTTPS preview |
| `--tls-key <value>` | PEM private key for HTTPS preview |

```bash
foliwake serve live
foliwake serve preview
foliwake serve all
foliwake serve all --live-port 9080 --preview-port 9081
```

### `foliwake server`

Run the whole server on one port: dashboard, API and CLI login, live and preview sites (the Docker image runs this)

```text
foliwake server [flags]
```

| Flag | Description |
| --- | --- |
| `--data <value>` | data folder: configuration, accounts, secrets, storage (default: $FOLIWAKE_DATA_DIR, else /data) |
| `--debug` | print failures with their paths on stderr |
| `--port <value>` | the one port (default: $FOLIWAKE_PORT, else 8080) |

```bash
foliwake server                       # data in /data, http://localhost:8080/
foliwake server --data ./data --port 8090
```

<!-- processesstop -->
