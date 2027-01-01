# Configuration and storage

## Four files, four roles

What a site *is* travels with its code; what an *installation* is stays on the server; secrets live in neither.

| File or setting | Who writes it | What it holds |
|---|---|---|
| `site.yaml` (with `query.yaml`, `access.yaml`) in the site's repository | the site's developers | how the site behaves: authoring dialect, delivery, indexes, access. It goes into every code release and rolls back with it ([site settings](/reference/site-settings)). |
| `foliwake.config.json` in the site's repository: the **project file** | `foliwake create`, then the developers | what `foliwake dev` and `page check` need on a developer's computer: `code.root` and the content `sources`. Nothing about storage, hosts or keys. |
| `.foliwake/connection.json` in the project folder (not committed) | `foliwake site create` / `site link` | which server and site the commands in this folder go to: `{server, site, org}`. |
| The server's settings: `/data/foliwake.config.json` and its site database | the server at its first start, `foliwake docker configure`, the dashboard, `foliwake site set` | storage, state, addresses and hosts, cache, the names of key variables. Values of secrets are in the server's environment or stored with `foliwake credential set`, never in a file of the repository. |

One rule decides where a setting belongs: the repository holds what is the same for every installation of the site,
the server's site entry what is the same for every developer, and the environment or `credential set` the values.

## The project file

A minimal project file names the code and the content, nothing else:

```json
{
  "version": 1,
  "sites": [
    {
      "code": { "root": "." },
      "sources": [{ "id": "content", "plugin": "local-markdown", "owns": ["/"], "settings": { "root": "./content" } }]
    }
  ]
}
```

Such an entry, without `storage`, is a **local project**: `foliwake dev`, `page check` and the block commands use it.
Its `id` defaults to `site`, its state folder to `./.foliwake` and its hosts to `<id>.localhost` and
`preview.<id>.localhost`; name them only if you need others. It has no store, so it needs no keys. Preview,
publication and code releases refuse it with `SITE_HAS_NO_STORAGE`: they run on a server
(`--server <address>`, or link the folder with `foliwake site link`).

A site may also name the folder of its [draft pictures](/guide/media#drafts-folder):
`"draftPicturesDir": "../content/.foliwake/drafts"`. Without it they are in `.foliwake/drafts` of the code. The setting is
for the computer you write on. A new site made from the project file does not get it, and a server that keeps its sites in
a database refuses it. An engine older than the setting refuses the whole file (`unknown key`), so update every computer,
image and CI job that reads the file first.

An entry that names `storage` is a full site, as a server keeps it: it also needs `stateDir`, `liveHosts` and
`previewBaseHost`, and a local `foliwake serve all` or `foliwake admin` can run it (below). A file with
installation `addresses`, `provisioning` or a site store is a server's file; every site there names its storage.

Paths resolve relative to the configuration file. A command uses, in this order: `--config <file>`, then `FOLIWAKE_CONFIG`, then `foliwake.config.json` in the current folder (only that folder, not its parents; the command says on stderr that it found it). With several configured sites, add `--site <id>` to site commands.

The Docker image offers its server's configuration as a default (`FOLIWAKE_DEFAULT_CONFIG`). The commands in the
container use it when `FOLIWAKE_CONFIG` is not set; `FOLIWAKE_SERVER` and `--server` still send a command to a server.
`index build`, which works without a configuration, takes the folder's file first. To switch the default off, set
`FOLIWAKE_CONFIG` to an empty value.

A file found in the folder that names credentials is used only after you trust it on this computer, like `direnv allow`: a configuration decides which address receives the credentials named in it, so a cloned repository's file must not do that unread. A file that names no credential variable, no `storage`, no source other than a local Markdown folder and no address beyond this computer (a minimal project file) needs no trust: it sends nothing anywhere. Read it, then run `foliwake config trust`: it shows where each site sends which variables and records the file's path and contents (in `~/.config/foliwake/trusted-configs.json`, or `FOLIWAKE_CONFIG_DIR`). Any change to the file makes it untrusted again. A file you name with `--config` or `FOLIWAKE_CONFIG` needs no trust. `foliwake create` trusts the file it writes.

Credential fields (`accessKeyEnv`, `secretKeyEnv`, `previewTokenEnv`, cache tokens, source `credentials`, and `passwordEnv` in `foliwake.remote.json`) must name variables of their own: always a string, not a system variable (`PATH`, `HOME`, `USER`, …) or one that configures Git or a language runtime (`GIT_…`, `SSH_…`, `NODE_…`, `NPM_CONFIG_…`, `PYTHON…`, `RUBY…`, `PERL5…`, `JAVA_…`, …) and not one of Foliwake's own variables (`FOLIWAKE_TOKEN`, `FOLIWAKE_SERVER`, `FOLIWAKE_AUTH_SECRET`, …). The documented defaults (`FOLIWAKE_S3_ACCESS_KEY`, `FOLIWAKE_S3_SECRET_KEY`, `FOLIWAKE_STORAGE_ACCESS_KEY_ID`, `FOLIWAKE_STORAGE_SECRET_ACCESS_KEY`, `FOLIWAKE_PREVIEW_TOKEN`) stay allowed.

When you are signed in to a Foliwake server, a command without `--config` or `FOLIWAKE_CONFIG` goes to that server, except in a folder that has a `foliwake.config.json`: there it works on that local project. `--server` or `FOLIWAKE_SERVER` still send it to a server.

```bash
export FOLIWAKE_CONFIG="$HOME/my-site/foliwake.config.json"
pnpm foliwake site list
pnpm foliwake page check
```

## A full local installation

To try Foliwake on one computer, use the [quickstart](/guide/quickstart): its server runs in Docker and needs no configuration file. This section is for an engine that runs from a checkout; [a site from an engine checkout](https://github.com/foliwake/foliwake/blob/main/docs/quickstart.md) has a complete configuration with storage. `code.repository: null` binds a local-only Git checkout. If set to a remote URL, the checkout's `origin` must match. Give every site its own bucket, state directory and hosts. Restart `serve all` after configuration changes.

For local trials, `pnpm store:up` starts SeaweedFS on `127.0.0.1:8333`. For a site you configure by hand, the first `code prepare` creates a missing bucket; other commands do not. Storage credentials and preview or cache tokens belong in environment variables, referenced by name in the configuration. Do not put secret values in the JSON file. A storage without `accessKeyEnv`/`secretKeyEnv` gets `FOLIWAKE_S3_ACCESS_KEY`/`FOLIWAKE_S3_SECRET_KEY` or the local test keys, and only when its endpoint is on this computer (`127.0.0.1`, `localhost`, `*.localhost`, `[::1]`); any other `http(s)` endpoint without them is refused.

Back up the bucket, `stateDir` and your content and frontend sources. The bucket holds published releases; the state directory holds workflow history and pending work. Restore state while commands are stopped, then use `pnpm foliwake operation recover --wait` (see [troubleshooting](/reference/troubleshooting#cache-work-after-a-state-restore)). Treat recovery as an operator procedure and inspect the resulting status before resuming publication.

The storage of a site that has a [media catalog](/guide/media#before-you-begin) can be neither reset nor moved yet. To start another site's storage over (an emptied bucket, a fresh state, release 1 again), use `pnpm foliwake site reset-storage --site <id>`, or «Reset storage» in the dashboard's Storage screen; only the installation's owner may. It prints what is lost first and asks you to type the site id. It archives the state under `<stateDir>/archive/` instead of deleting it, deletes only the objects of that site's own bucket, binds bucket and state again, prepares the code and syncs the sources; it publishes nothing. **Live is empty (no pages) until you publish again.** On R2 or S3, the site's storage key needs permission to delete objects. If it stops, it names the step; run it again to go on from there. Restart origin and integration afterwards.

The optional local Varnish cache runs with `pnpm cache:up -- --config <file>` and stops with `pnpm cache:down`. Preview traffic is never cached. For a server installation, see [install with Docker](/guide/docker-installation). The configuration dashboard runs with `pnpm foliwake admin --port 0` and listens on loopback. It provides configuration, source checks, preview, selected-page publication and new code releases. Sign in with an e-mail link; on your own computer, create your account once with `pnpm foliwake account bootstrap --email you@example.com --public-origin http://127.0.0.1:<port>`, using the port the dashboard printed, and open the link it prints. See [accounts, roles and sign-in](/guide/accounts). Keep sign-in links private. Explicit `previewUrl` and `liveUrl` settings control the links shown to authors; an external preview URL is not proof of access protection. `liveUrl` also gives every live page its canonical link ([site settings](/reference/site-settings#the-site-s-public-address)).

### Picture sizes and loading

By default, Foliwake saves a fresh copy at the picture's own width. It tries 480, 960 and 1600 px where smaller
and skips a size if the next larger one offered takes no more bytes and has at most four times as many pixels.
For example, a 960 px copy may cost more bytes than the 1440 px copy. In that case the browser can use 1440 px
instead. The pixel limit keeps a small screen from having to decode a much larger picture just to save a few
bytes. A GIF keeps just its own size.
`foliwake dev` makes sizes on demand, so use a preview to check which sizes will go live.

With an image CDN, choose **Resized by a CDN** under Settings › Images or set
`"media": {"resize": "cdn", "cdnBase": "https://media.example.com"}`. Foliwake checks each picture, strips metadata
and stores it once at its own width. Live pages offer all applicable widths from Cloudflare Images without
comparing file sizes. Preview uses the stored picture. Each width and output format counts as a separate
transformation.

By default, all pictures in the first section load immediately. Foliwake gives high priority to the first content
picture at least 480 px wide and 180 px tall in the first two sections. It loads immediately even after a text-only
opening. Decorations, placeholders and inline references do not qualify. Without sections, the first image loads
immediately and the search for a qualifying picture covers the whole page. Other pictures load as they approach
the screen.

Set `"media": {"loading": "eager"}` or run `foliwake site set media.loading eager` for an offline copy that needs
every picture immediately. This removes all loading hints. The default is `lazy`, also used by `foliwake dev`.
Both settings work with either resizing mode. Prepare a fresh preview and publish affected pages again to update
their sizes and hints, including in `.plain.html`.

## See what pages use in storage {#storage-graph}

An admin of the site can look at what a few pages use in the bucket: their records, their HTML, every stored image
copy and data file, whether each one is there, and what keeps it. The graph also includes the site's redirect
table, even when only one page is selected. It reads release records and the directory of redirect parts.
It checks the presence and size of each part without reading its rows or displaying redirect addresses.

1. In the dashboard, open **Pages** and press **Storage graph…** beside the title.
2. Tick up to five pages and press **Show storage graph**.
3. The pages stand on the left, their records and bodies in the middle, images and other files on the right. A file
   that several pages use is drawn once, with a line from each of them. A missing file is red and says **Missing**.
4. Select a card to see its storage keys, size, the pages that use it and what keeps it: the live version, the
   preview, an unfinished operation or earlier versions.

A [picture of the media catalog](/guide/media) has a card of its own beside the stored copies:
the version the page was built with, named as the page names it. The card says whether the private original of that
version is in the storage; the private uses record, which lists the catalog pictures of a page, stands beside it. When
one of them is missing it is red, and the panel says whether the current preview needs it: then its pages cannot be
published before a new preview. More than five pictures that the same pages use share one card, whose
panel lists each of them with its version, its original and storage key, and a link to it in Media. Select a card to see the item, the version and the original's storage key, and apart from them, under **In the
media catalog now**, the title and path the picture has today and which version is current. In a comparison, a page
that shows a newer version of a picture than before is marked as changed. The new version is marked as added when none
of the pages you look at used it before, and the old one as removed when none of them uses it any more.

**Older** and **Newer** step through the versions that were live, **Compare with the version before** marks what was
added, changed and removed (a page that no longer uses a file is named apart from those that do), and **Only problems**
hides everything that is fine. Looking at the graph never changes which pages are selected for publication. The address holds what you see, so
you can send it to another admin.

The server reads one graph of a site at a time and answers within 10 seconds. When the storage is slow or a page uses
very many files, the graph says what was not checked; an unchecked file is never shown as missing. **Check again** reads
the storage anew: otherwise an answer of the last 30 seconds may be shown. [What it does not
show](/reference/limitations#storage-graph).

In a terminal, `foliwake inspect page /articles/tides` lists the stored files of up to five pages, without the pictures
of the media catalog and their originals; `--diff` compares with the
version before, `--preview` opens the preview, and `--json` prints everything ([flags](/reference/cli)).

## How long source files stay on the server {#snapshots}

Each sync of a source keeps the files it fetched as a **snapshot** in the state folder. Published pages, code and media
are in the object store, so live pages, history and rollback do not need old snapshots. Foliwake removes them after a
time that you can set per site:

```json
{ "id": "docs-site", "snapshots": { "keepDays": 30, "keepLast": 3 } }
```

| Setting | Default | Values | Meaning |
|---|---|---|---|
| `snapshots.keepDays` | `30` | 7 to 3650, or `"forever"` | A snapshot stays for this many days after its last use. `"forever"` keeps every one, except those of a source that was [removed for good](/guide/sources#remove-a-source-for-good). |
| `snapshots.keepLast` | `3` | 1 to 1000 | The last used snapshots of each source stay, however old. |

A snapshot is in use while it is the selected one of its source, and when a preview or publication is made from it. The
selected snapshot, those an unfinished operation may need and those of the newest preview always stay. A week is the
least for `keepDays`, which leaves a running sync or preview time to finish with a snapshot that was just replaced.
What reads one for longer, such as a `foliwake dev` left open, may lose it and has to be started again.

```sh
foliwake site set --site my-site snapshots.keepDays 90
foliwake site set --site my-site snapshots.keepDays forever    # keep every source file
foliwake site set --site my-site snapshots --unset             # back to the defaults
foliwake source gc --site my-site                              # the values in force, and what would go
```

A changed setting takes effect at the next cleanup: after the next sync that brings something new, or with
`foliwake source gc --apply`. What is removed cannot be brought back. For the source files of every old version, set
`"forever"`, or rely on Git or the document's own history. An engine older than the setting refuses a configuration
that has it (`unknown key`).

## How long old operations keep their lists {#operation-details}

The record of every sync, preview and publication stays for good. Two parts of it are long and are not needed later: the
list of all items of a sync, and the details of the pages that a preview or publication prepared. After months they are
most of a site's state database. You can remove them from old operations:

```json
{ "id": "docs-site", "operationDetails": { "keepDays": 90 } }
```

| Setting | Default | Values | Meaning |
|---|---|---|---|
| `operationDetails.keepDays` | `90` | 7 to 3650, or `"forever"` | An operation keeps its lists for this many days after its end. With `"forever"` none is ever removed. |

**The setting alone removes nothing.** A person has to approve the removal for the site once: in the
[dashboard](#operation-details-dashboard), or with this command, which then removes the lists that are old enough:

```sh
foliwake operation gc --site my-site                                  # how much is how old; changes nothing
foliwake site set --site my-site operationDetails.keepDays 30         # when 90 days are not right for you
foliwake operation gc --site my-site --apply                          # the numbers again, a question, then the removal
```

`--apply` works on the computer that has the state folder, for a server in Docker as `foliwake docker exec -- operation gc …`.
It cannot be undone: [make a backup](/guide/backup-and-restore) first. Without a terminal it needs `--yes`.

What stays: the operation itself with its times, outcome, problems and messages, the IDs of its pages, history, undo and
rollback. An answer about such an operation has `detailsRemovedAt`, and a sync says in `removedCounts` how long its lists
were. The newest releases of live and preview keep their lists, and so does an operation whose cache refresh is
pending. While anything of the site is unfinished or cannot be read, nothing is removed, and the report names it.

Only the operations that the command counted before it asked lose their lists. One that is needed again when its turn
comes keeps them; what becomes old enough later waits for the next run.

**What your yes means.** It is stored for the site, with the time that you were shown, as the **shortest** time that
lists stay. From then on [the server removes lists by itself](#operation-details-server): when they are as old as the
setting says then, and never when they are younger than this.

- A longer setting, and going back to the approved time, need no new yes. A setting below it does: until then the
  server keeps the lists for the approved time.
- Setting `"forever"` stops the removal while it is set. **Approving** `"forever"` stops it until somebody approves
  another time, whatever the setting says.
- The approval stays after a storage reset. A restored backup brings back the approval that it has, or none.
- The command shows beside its question what is approved now, and that a yes replaces it.
- When somebody changes the setting or approves something else while the command asks or works, the command stops.

**Every site is asked about once.** Nothing is approved without a person, not even for a new site. With the
default setting a new site has nothing that is old enough for 90 days, so the question matters only then.

You can stop the command at any time and run it again: it goes on with what is left. The database file does not get
smaller; its free space is used for new operations. An engine older than the setting refuses a configuration that has
it (`unknown key`).

### In the dashboard {#operation-details-dashboard}

The owner of the installation finds it under **History › Activity**. When the server has counted lists that are old
enough and nobody has decided about them, a line above the operations says how many there were, when it counted them and
by which setting. The server first looks about 10 minutes after its start. **Decide…** reads the operations anew, shows
the numbers of now with the server's time, and offers two choices:

- **Remove them, and from now on by itself** approves the time of the setting, as the command does, and removes what was
  shown.
- **Keep everything** approves `"forever"`: nothing is removed until somebody decides otherwise.

Neither is offered when the database may belong to another site. A removal is not done when anything changed since the
numbers were read. "Keep everything" also works while the server removes lists by itself: it stops there. Neither is
done when the setting, the approval, the folder or the storage changed, or when your account lost its right meanwhile.
The dialog says why.

**Closing the dialog.** Before you choose, it decides nothing. After you have chosen, it takes nothing back: the
server goes on. Above the operations stands what it does, for every owner and also after a reload: first it looks at
the site again and nothing is approved yet, then your choice is approved and the lists go. Until that has ended,
nobody can choose anything else for the site. When a choice was not carried out, the line says why, for a day or until
the server is started again. When it cannot be found out what became of a choice, the page says so, and the line below
the operations tells what holds. An open page asks for all this when you come back to it, and once a minute while you
see it.

Below the operations stands what was decided and the last removal, with the reason when it ended early. **Change…**
opens the choices again. An old sync without its lists says on which day they were removed.

Another line says when lists cannot be removed: at once when a record is damaged or unknown, and after seven days when
the site was busy or unfinished all that time. It names the operation, and the look of the server that met it. **Finish
it** is there when that operation has stopped halfway. A lock of another computer, and a server whose seven days begin
again and again, are said at once, with the command that helps.

### What the server does by itself {#operation-details-server}

About 10 minutes after its start, and then every 6 hours, the server looks at the operations of each site, one site
after the other. Without an approval it changes no operation. With one, it removes the lists that are old enough, by the
same checks as the command, and says so in its log (`[operations] site …`). `foliwake operation gc --site <id>` shows
the last removal.

- **Your work comes first.** The server removes a few lists at a time and gives the site back in between. When somebody
  publishes, or anything is unfinished, it stops and tries again later: after 10 to 20 minutes, then after longer times.
- **Its clock must have been steady for a week.** A wrong clock would make every operation look old. So the server
  removes nothing by itself until it has looked at the site for seven days, with no step back of the clock and no gap
  of more than 48 hours. They begin again after a longer stop of the server, a restored backup, and a copy or a move of
  the state folder. It also stops at once when the clock is set back while it works. The command does not wait: it shows
  the time and asks you. **When you put back files by hand** over the present ones, or a snapshot of a whole disk or
  virtual machine, the server cannot tell. Set `keepDays` to `"forever"` before you start it, until you have looked at
  what would go.
  When the seven days begin again three times before anything could go, the log says why. Then use the command: some
  servers never have a steady week, for example when each new container gets its state folder as a new copy.
- **What it cannot read, it leaves alone.** With a damaged or unknown record nothing of the site is removed. The log
  says which operation it is, and so does `foliwake operation gc --site <id>`.
- **A server that was killed** at the wrong moment can leave the site locked. On the same computer the next command,
  or the server, goes on by itself. In a new container or on another computer nobody can tell whether the old process is
  gone, so the log names it at the next look, once for as long as the same process has the lock. When you are sure that
  it is, run `foliwake operation recover --site <id> --break-lock`. That also finishes what was interrupted, and can
  bring a publication live: it names it and asks first, and needs `--yes` where nobody can be asked.

## Data files {#data-files}

Data files are off unless the site entry has `"files"`: `"files": {}` lets pages link GeoJSON and MP3 files, `"files": {"allow": ["text"]}` also CSV, JSON and text files, `"files": {"allow": ["indexed"]}` indexed files (`.fwix`), `"files": {"allow": ["video"]}` [videos](#videos) (`.mp4`; list every kind you allow), and `"maxReleaseBytes"` (default 52428800, 50 MB; at most the installation's ceiling, 1 GB unless it sets another) caps the data files one release may list; a release over it is refused with `PUBLISH_DATA_LIMIT`. A site without `files` is unchanged: no source is read again, no page or release changes. See [data files](/guide/data-files).

Sizes have three layers. The kinds registry has a default limit per kind (GeoJSON and text 5 MB, MP3 20 MB, indexed files and videos 100 MB). The installation sets a ceiling per kind and for `maxReleaseBytes` with a top-level `"files"` in its configuration file, for example `"files": {"limits": {"audio": {"maxBytes": 1073741824}}, "maxReleaseBytes": 2147483648}`; without it the ceilings are GeoJSON and text 50 MB, MP3 200 MB, indexed files and videos 2 GB, and 1 GB per release. A kind checked whole (GeoJSON, text) cannot have a ceiling above 64 MiB. An indexed file or a video is checked whole in pieces; above 64 MiB it is accepted only by `foliwake asset add` and a pointer, on an S3-compatible store with multipart uploads ([limitations](/reference/limitations#indexed-files)). `FOLIWAKE_VERIFY_EXISTING=1`, which makes the engine read stored files again instead of trusting their validation receipts, does not apply to the receipt of an indexed file or a video over 64 MiB. Images are a kind too (`image`, 20 MB by default and ceiling): a site with `files` may lower its image limit, and an installation may raise the image ceiling but not lower it below 20 MB, because sites without `files` keep the default. A site sets its own limit with `"files": {"limits": {"audio": {"maxBytes": 104857600}}}` (or `foliwake site set files.limits.audio.maxBytes 104857600`); a value above the installation's ceiling is refused with the ceiling named, and so is a configuration file whose site goes above it (lower a site's limit before the ceiling). The effective limit is the site's (or the default) held to the ceiling; `site status --json` shows each kind's effective limit, the site's value, the default and the ceiling under `files`. Delivery keeps its own safety limits apart from these settings: a Worker host delivers no file over its ceiling, 100 MiB unless the Worker deployment sets `MAX_ASSET_BYTES` (`site status` reports the default). A change of a kind's effective limit makes the next sync read the site's sources again; `maxReleaseBytes` does not. The older name `data` is still accepted (its `allow` lists extensions, such as `[".csv"]`); a site sets one of the two.

### Videos {#videos}

`"files": {"allow": ["video"]}` lets pages link `.mp4` files, and lets the Media catalog of the site take them as videos
that can be played. It is off until you write it, because **the first video in the catalog cannot be read by an older
Foliwake engine**: such an engine then refuses the whole catalog of that site, and with it every preview and publication
of a page that names a picture or file of it. Pages that are live stay. Nothing brings the older engine back, not even
putting the video in the trash.

Turn videos on in this order:

1. Update every Foliwake engine that works on the site: each server, and each computer or job that previews or publishes
   to its storage by itself.
2. Update what delivers the site: the Worker with its read broker, or the server. Load the new Varnish configuration, if
   you run Varnish: the older one would keep whole videos in the cache of the pages.
3. Name the kind, together with the kinds the site allows already: `foliwake site set files.allow '["video"]'`, or the
   configuration file.
4. Add a video and publish a page that links it. The command `foliwake asset add` has to know videos for that: an older
   one adds the file as a download ([limitations](/reference/limitations#videos)).

A Worker sends files of at most 100 MiB unless its `MAX_ASSET_BYTES` says more
([largest file](/guide/deploy-cloudflare-worker#largest-file)).

An `.mp4` file that is in the catalog already stays what it is: a file that is only downloaded, with its name and its
links. To play it, add it again under another name and link that one.

## Collections {#collections}

[Structured content](/guide/structured-content) lets pages show entities read from tables. With the setting below,
pages can show [references to entities](/guide/references-in-text#entity-references), in the preview and on live.
`models/` and `collections/` are reserved folders of the site code: every code release captures
`models/<name>.json` and `collections/<name>.json`, `code prepare` checks them together and refuses a release whose
files do not fit, and they are never served as files. Do not use these folders for anything else.

A site entry with `"collections": {}` turns on the reading of their tables: each sync of a source reads the CSV, JSON
and JSONL files that the collections of the live code (and of new code waiting in preview) name in that source, and
keeps them privately with its snapshot. A collection's table is private: a page that links it as a data file is refused.
A bad row of a table the live code reads fails that sync, so leave the setting out until the tables are ready. Without
it, syncs read no tables and pages reference no entity. `foliwake collection check` and `foliwake collection show` check
the files and their tables either way; neither prints a value of a row.
