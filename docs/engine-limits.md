# Engine limits

Measurements, internals and history of what the engine does not do yet, for people who work on it. The limits that a user of
Foliwake meets, with the way round, are on [current limitations](../website/reference/limitations.md); most of them are here
too, with their numbers and reasons. Put a new limit there in one or two sentences, and its details here.

The items marked (demo) were found setting up a new site with `create-foliwake`.


## Installing

- The full `foliwake` command runs from a checkout of the open repository (`git clone`, `pnpm build`, `npm link`;
  [quickstart](https://docs.foliwake.org/guide/quickstart#install-the-cli)). The `foliwake` package on npm (0.11 and later) installs and
  runs the server with `docker …` and runs `dev` in a container of the image. Since 0.16.0 it has the `asset`
  commands too. The commands that need the engine itself (`index build` and `index verify` among them) run in the
  server's container (`foliwake docker exec -- <command>`) or in
  [a container of their own](https://docs.foliwake.org/guide/writing-content#index-build-in-docker). The image `ghcr.io/foliwake/foliwake`
  (amd64 and arm64) is public. The site-code packages (`create-foliwake`, `@foliwake/site-check`, the SDK) are on npm.
- The engine's `foliwake` is the open `@foliwake/cli` (npm) with the engine's own commands: the commands both have
  (sign-in, `site`, `page`, `source`, `code`, `branch`, `release`, `operation`, `create`, `dev`, `docker` …) are the
  package's, run here with the engine's local runtime. The engine pins one exact version; a command the engine needs
  changed is changed in the public SDK repository and released there first. Core over HTTP is versioned
  (`GET /api/version`, API 1) but the server does not refuse an old CLI by version.
- `foliwake create` is the `@foliwake/cli` command and writes the project with `create-foliwake`, the one project
  writer: the engine has no starters of its own (`blocks new --react` takes `scripts/react-view.js` from
  create-foliwake). The engine pins `create-foliwake` at the version its `@foliwake/cli` pins (both 0.33.0), so `create`,
  `blocks new --react` and the engine's tests use the same starters; the two always move together.
- The Docker package does not write the GitHub workflows of a frontend repository: add `code deploy` with a CI key
  yourself ([release code from CI](https://docs.foliwake.org/guide/docker-installation#release-code-from-ci)).
- A project's `foliwake.config.json` may leave out `storage`, `stateDir`, the hosts and `id` (a local project:
  `dev` and `page check` only); `create-foliwake` 0.9.0 and later write such a project. The dashboard
  (`foliwake admin`) shows such an entry as a problem: its sites name their storage.
- `foliwake create --template <demo>` (`create-foliwake` and `@foliwake/cli` 0.16.0 and later) does not check that the
  engine image is new enough for the demo. If `foliwake dev` refuses its configuration, run
  `docker pull ghcr.io/foliwake/foliwake:main`, then `foliwake dev --image ghcr.io/foliwake/foliwake:main`. Without
  `--image`, `dev` uses the image of the Docker instance that the folder is linked to, or of the only instance on the
  computer, which the pull does not change.
- On `foliwake server`, links to live and preview (dashboard, history banner, branch previews) name the public port
  only for `localhost` site domains. A site domain of its own on a port other than 80/443 (for example
  `FOLIWAKE_PUBLIC_ORIGIN=http://foliwake.lan:8080`) gets links without the port: set the site's public addresses in
  Addresses & access. Commands run in the container (`foliwake docker exec -- publish`) still print the container's
  listener ports (8080/8081).
- Content-source plugins are not isolated. A plugin runs inside the engine process: it can read every site's
  credentials, the installation's secrets (`FOLIWAKE_AUTH_SECRET`, `FOLIWAKE_PREVIEW_SECRET`, storage keys) and
  every site's storage. Put only plugins you have reviewed into the plugin list file (`FOLIWAKE_PLUGINS`); the
  connectors shipped with the engine are reviewed with it.
- Reserved credential names (`FOLIWAKE_…`, `<SITE>__PREVIEW_TOKEN`, `OTEL_…`) keep the configuration from handing
  the server's own secrets to a plugin; they do not contain a plugin, which can still read the process environment
  (above). The rule knows names, not values: a source may still name a variable that the same configuration uses for
  something else, such as a site's storage keys under names of its own (`AWS_SECRET_ACCESS_KEY`); give a source a
  credential of its own. `credential set` still stores a `FOLIWAKE_…` name that is not a server setting (a cache hook secret may use
  one); no source can name it.

## People and sign-in

- On a server that creates its sites (`provisioning`, every Docker instance), the dashboard's «Add site» shows the
  `sites.create` ID rule (up to 12 characters, a letter first, single hyphens) but does not refuse an ID that breaks
  it yet ([#41](https://github.com/foliwake/foliwake/issues/41)); `foliwake create … --create-site` does.
- A site belongs to exactly one organisation, for good: `site set org` is refused (`SITE_ORG_FIXED`). Create
  a site with another id there, or delete this one first: an id exists once on a server. The new site starts empty. Only the installation's owner creates an organisation (`foliwake org create`).
  `foliwake site delete` (see [delete a site](https://docs.foliwake.org/guide/accounts#delete-a-site)) never touches the bucket. Only a new
  site that uses the same bucket (by default: the same id in the same organisation) needs it emptied first, which
  destroys the old site's versions and media.
  The dashboard's site screens do not offer deletion yet.
- `sources.probe` (`source check`) reaches the upstream with the site's credentials but is still a query (a GET):
  the published `@foliwake/cli` calls it so, and API 1 changes only by adding. Through the dashboard every core
  call, a GET included, needs the session's CSRF header and the server's own origin, so a link or another site
  cannot make one. It becomes a mutation together with a `@foliwake/cli` release that knows it.
- A source's accepted upstream (its binding: the repository, a Drive folder, a Drupal address) is compared after
  the sync's first request to the upstream, because each connector computes it while it connects. An organisation
  admin cannot move a source that uses an installation credential (see
  [what an organisation admin may change](https://docs.foliwake.org/guide/accounts#what-an-organisation-admin-may-change)), so only the
  installation's own address change reaches a new upstream with that credential before `SOURCE_BINDING_CHANGED`
  stops the sync. Checking it before any request needs connectors to name their binding from the settings alone.
- A device sign-in (`foliwake login`, the author extension) is approved by typing its code, never from a link,
  and the page shows where and when it started; a person who is talked into typing someone else's code still
  approves that sign-in. A key's life is counted from its last use (30 days for an account with installation
  authority, 90 for other CLI keys): a key in steady use does not lapse by itself; revoke it under **Signed-in
  computers**.
- Sign-in links asked for in the browser: one client address gets 10 requests a quarter of an hour, then a refusal;
  one e-mail address gets at most 3 mails in that time, whoever asks. Past that the page answers as always and
  mails nothing, so nobody can lock a member out (a link already mailed still works), but anyone may still send a
  member those 3 mails. Behind a proxy without `FOLIWAKE_TRUST_PROXY=1` every browser shares the proxy's address, and
  one client's limit (sign-in links, device codes) refuses them all; the server warns once on stderr when
  `X-Forwarded-For` arrives while the proxy is not trusted. The limits are kept in the process's memory.
- `foliwake docker install` and `configure` set `FOLIWAKE_TRUST_PROXY=1` only for a public address on a port bound
  to 127.0.0.1. With `--bind 0.0.0.0` (Varnish or not: the server's own port is published on the same address) a
  client reaching the port directly could forge `X-Forwarded-For`, so the trust stays off and every browser behind
  the proxy shares its sign-in limits. The CLI's block in `.env` comes last, so the value cannot be overridden
  there; keep the proxy on the same computer and the port on 127.0.0.1.
- On an https server the sign-in session, the device-approval CSRF value, the preview hand-over and website history
  use `__Host-` cookies, which a page on a sibling host (a site at `x.live.<domain>`) cannot set. On plain http
  (local use) browsers do not allow that prefix: the plain names stay, and a sibling host could still plant a
  session or CSRF cookie there (a planted preview or history cookie no longer hides the real one). Serving sites
  from a registrable domain of their own, apart from the dashboard's, is still the stronger separation. The
  upgrade that introduced these names signs everyone out once (session, preview and history cookies).
- The dashboard's session cookie is `SameSite=Lax`, not `Strict`: the preview sign-in hand-over reaches the
  dashboard by a link opened from mail or chat, and a `Strict` cookie would not come with it.

## Dashboard

- The «How this site works» diagram of the retired Overview screen is gone; the live commit and the next release
  are on Code ([#47](https://github.com/foliwake/foliwake/issues/47)). «Needs attention» is on Pages.
- Pages reads its rows a part at a time (`pages.tree`, `pages.list`, `pages.search`), but the strip, the page
  drawer and the blocked reasons still read the release view, which lists every page of the site.
- An open dashboard asks `GET /api/sites/<id>/refs` every 4 seconds while its tab is visible: two reads of the bucket
  and one small file per source, kept for 2 seconds for all tabs (`src/admin/site-refs.ts`). Pages, Sources, Code and
  History read again only when something is not what they show. It is a poll, not a push: on a bucket billed by request,
  one tab that stays open all day costs about 43,000 reads, and many tabs of one site at most about 86,000. Each request
  also checks the session in the accounts database. Another storage of a site is noticed after up to 30 seconds.
- How many pages a version has is counted from its whole page list, once per version and server process. History counts
  only the live version, the one before, the first and returns to an earlier one; of the others it says nothing.
- Pages resolves a selection of folders with `channels.changes` and publishes the resolved pages through the
  dashboard's own publish job (progress, Undo, the reviewed source snapshots); it does not call `channels.publish`
  with `select`.
- On Pages, the tree under a search, «To publish» or a source filter shows the matching pages grouped by folder,
  every folder open; those folders cannot be closed. Rows are not virtualised (folders and pages are read 50 to
  100 at a time instead). The publish moment of the design (the ink run, the rolling version number, the pressed
  stamp) is a static «Live · version N» stamp. «Update this page» is in the page drawer only.
- **History › Activity** shows this admin's jobs only while this admin runs: they are kept in memory, and a restart
  forgets them (the operations core records stay).
- **Finish it** ([more](https://docs.foliwake.org/guide/operate#interrupted)):
  - A preview or publication started in the dashboard is forgotten when the server restarts in the middle of it, so
    nothing on the screen says that it stopped. It is settled with the next «Finish it» of the site (which names it
    first when it may go live) or by `foliwake operation recover --wait`. The preview that the removal of a source
    makes is recorded, and **Sources** says that it stopped.
  - An operation whose process was killed shows as running for up to 30 seconds, until its claim runs out. That is a
    hint: a paused process or another clock can cause it too. Finishing leaves an operation alone that holds a lock of
    the site; one without a lock that comes back later stops, for its claim is gone.
  - Claims are compared by the clock of whoever reads them. Finishing holds no lock while it waits for the cache between
    two attempts, so another recovery whose clock runs fast may take its operation then. The first one stops writing to
    that operation, and the other one closes it.
  - A live version from before the state database was restored counts as refreshed only after a purge of the whole
    site: a purge of pages alone, as older versions recorded it, is sent again with the next recovery.
  - A purge that recovery queued while no cache was configured names none. It is run as before by the first cache that
    is connected, and not by a second one. Cloudflare alone does not run it: it waits until a Varnish is configured.
  - The question says that redirects go live with an interrupted change, not which ones.
  - A cache update that somebody else is finishing is not shown as running. Finishing it a second time does no harm.
  - Nothing is offered while the server that runs an operation still works on it, and for a site whose lock another
    host holds the command stays: `foliwake operation recover --break-lock --wait`.
  - Everybody who may update the preview may finish, also when that brings an interrupted publication live; it was
    confirmed by somebody who may publish. This is the rule of `operations.recover` for every client.
- **History** has no make-live animation yet: after «Make live again» the list and the panel change at once.
- **Sources › Edit settings** is still the form built from each plugin's settings: it has no «Where pages go» table
  of repository folders and site paths, and «Add a token» opens the form without unfolding the token field. The
  add form still names the plugin types.
- **Code** shows a release by its commit and time: the commit message and its author are not read, so the waiting
  and live sheets have no title of their own.
- **Undo** after a Release is the ordinary one step back (**Make previous code live…**): code and pages return as they
  were before the release.
- **Add site** keeps the engine's own fields (a content plugin and its settings, a code folder on the server, an
  S3-compatible bucket): there is no starter design, no folder-to-path mapping field and no prefilled data volume.
  A new site still needs a restart of the live and preview servers before its addresses answer.
- **Installation › Members** has no owner role (admins are the top role), and the dashboard does not show names it
  does not have; the last full admin is not offered Remove on their own row.
- The site switcher names a site by its ID and first live host: sites have no display name.
- **Settings › Storage** moves a site between this server's disk, Cloudflare R2, AWS S3 or another S3-compatible
  service ([#61](https://github.com/foliwake/foliwake/issues/61)): «Move storage…» picks the new place and checks
  the connection, shows what moves, and starts the move after the site ID is typed (publishing may be paused for
  the whole move; it is not by default). The run shows on the tab: progress, Stop, Resume of a stopped or failed
  move, and the result. Not yet in the dashboard: cancelling a stopped or failed move (deleting the partial copy),
  moving back to the old copy and removing it; the engine does them (below), the tab says so and offers no control
  for them. The done state does not link to a guide for a Cloudflare Worker that reads the old bucket. Reset
  storage stays at the bottom of the tab, not yet folded into a closed «Danger zone», and a non-owner is not told
  who the owner is. The CLI command follows. The move's limits today: only sites kept in the site database move (a
  project that lists its sites in its file is refused); a stopped or failed move is resumed or cancelled
  (`sites.cancelStorageMove`) until it switches the site over, after that only moving back undoes it; one old copy
  is kept at a time: the site moves back onto it (`target: { kind: 'previous' }`) or it is removed
  (`sites.removePreviousStorage`), and until then the site is not moved elsewhere (`STORAGE_PREVIOUS_KEPT`); a move
  whose server process stalled (recovery took it) but still runs may write a few more files to the new storage
  after its cancel ended (write-once files only, never refs; they are unused and can be deleted by hand); a stopped
  cancel or removal of an old copy is waited out by time: no move goes onto that storage until its last deletes
  can no longer arrive (a 30 s deadline plus 30 s), but an S3 provider that applies an accepted delete even later
  could still remove a file of a new copy there ([#74](https://github.com/foliwake/foliwake/issues/74) will fence
  by storage generation or on the server); each file is copied whole in memory, so a
  site with a file over 256 MiB cannot move ([below](#storage-move-large-files)); every file is read back to check
  it (on AWS S3 that traffic is billed); a version name saved in History at the moment the move switches the site over
  is refused and must be saved again; and a Cloudflare Worker that reads the old bucket keeps reading it until its
  settings are changed.

## Content

- <a id="collections"></a>[Collections](https://docs.foliwake.org/guide/structured-content): a sync does not check references to entities
  (`page check` and `foliwake dev` resolve them against the working tree's tables). An entity is shown in text, as a
  term or as a picture shipped with the site code (`"from": "code"`, under `collections/<collection>/`); a picture
  beside the table in the content source is not shown yet (`ENTITY_FILE_UNSUPPORTED`), and SVG pictures come only
  with the site code. Block fields come later. A `ref` is
  shown one level deep: the display of its target may not show a `ref`. An entity's link (`url`) is checked for its
  scheme, not against the site's pages as a page's own links are. "Data updated" is shown for the preview's pages,
  not for pages only live has. The admin's Pages screen shows it as a page mark only, when the page has no other mark:
  it has no filter control, no per-folder count and no action to preview only the marked pages (the Pages API has the
  filter and the counts; `foliwake collection status --preview` previews them); an edit of a working folder's table shows on the Pages screen after the next
  preview or sync. The usage index of a preview is built at the first status read after it, not by the preview. A
  code release that changes what a model or collection allows keeps live pages as they are and only warns
  (`COLLECTION_CONFIG_CHANGED`): a field it makes private stays in published pages until they are published again. A
  migration reads the table again for pages whose versions the new rules cannot read: when the table lacks a newly
  mapped column, or the new code names a table live code does not read, sync with `--code` first. Where the code
  waiting in preview and the prepared code of such a sync read one table, they read it with their columns together, and
  a failure of that read affects both: a table live code reads too keeps only the live columns, and a table live code
  does not read is not kept at all. Deriving and storing a version stay per code. There is no migration language.
  No key aliases: a renamed key
  is a removed entity and a new one. Tables are read-only: nothing is written back. A table a collection reads cannot be
  offered as a download. Nothing deletes old versions of tables yet; they stay in the site's store. The secret check of
  a table compares the credential values the site configuration names (storage keys, tokens, zone IDs, app hook secrets,
  its sources' credentials); it cannot show that a table is free of other private data. Tables are read from CSV, JSON
  and JSONL files of Git, Markdown-folder, `cli-push` and `google-drive-markdown` sources, and from Google Sheets of the
  two Drive connectors. The `google-docs` connector reads no table files (it lists only documents and Sheets, and its
  access cannot download a file): use a Sheet there. A table file of a `cli-push` source must arrive with a push: it
  counts against the push's size (about 500 KB), and CLI versions up to 0.14.1 send only pages and images, so their
  pushes carry no table. A push keeps a table whole, never as a pointer, when the folder push is planned with the
  collections' table paths (`tables`, from `collectionTablePaths`); a CLI that does not pass them sends a table over 256
  KiB as a pointer, and the sync then finds no table. A table file in Drive is downloaded at every full sync; one Drive
  lists without a checksum is refused. A Sheet tab's grid may have at most 200 001 rows and 256 columns, and at most 100
  000 cells in the columns read (provisional, not yet measured against real Sheets): delete unused rows or columns. A
  Sheet and a page are read at different moments: the preview shows the table as the last sync kept it. Existing Google
  Docs connections made with an OAuth refresh token must be renewed once to read Sheets (`spreadsheets.readonly`).
  Sheets are read every full sync, even unedited (formulas can change); there is no write-back. Not yet tested against a
  real Sheet edited during a read. A JSON table is an array of objects; an object whose member names are the keys is not
  read. A sync that reads only named pages reads no table and keeps those of its last snapshot. A Markdown folder that
  is not synced (a single working folder) has no kept tables: `collection check` reads them from the folder, and a
  publication without a review reads them as they are then. `foliwake dev` does not refuse a page that links a
  collection's table as a data file; sync, preview and publication do. Collections over 5 000 entities or 5 MiB
  (file-only collections) are refused until outputs exist.
- <a id="image-originals"></a>Image originals (first step of the media catalog, 2026-12-23): the files API takes an
  image (JPEG, PNG, WebP, GIF, AVIF) sent whole with `PUT /api/sites/<site>/files/<sha256>.<ext>`, decodes it whole to
  check it, records its dimensions and stores it at a private key that no origin or public address reads. Not yet:
  - An original is named by an item of the [media catalog](#media-catalog) and read back by its item and version; a
    download by hash is refused (`FILE_ORIGINAL_NOT_BY_HASH`). The dashboard shows small copies of it, which are made
    anew for each request.
  - An original has at most the site's image limit (20 MB by default) and never more than 64 MB, also where an
    installation's image ceiling is higher. Sent this way it goes in one request, without a batch check; the uploads for
    the media catalog (`/media/files/`) take one over 16 MiB in parts that resume, which `foliwake asset` uses; the
    dashboard sends a picture whole. The files API's per-minute limit counts each one, and a server holds at most 128 MB of
    whole bodies at once, those of other files included (`503 FILE_UPLOADS_BUSY`, ask again); that budget is not
    configurable yet. Not in it: a stored file without a receipt that `media.create` or `media.addVersion` checks (one
    at a time for each site), the check of a large file (one in a server process), and pictures the dashboard shows or
    sends (four of each at once).
  - A site without the `files` setting still takes originals from members who may upload files; no storage quota
    bounds them yet.
  - Animated originals come later: an animated GIF, WebP or AVIF and an APNG are refused
    (`FILE_ORIGINAL_ANIMATED`); upload one frame as a still image.
  - Facts are an image's width and height only (`frames` is always 1): no duration of audio, no perceptual hash.
  - The pixel budget of the check is the image pipeline's default (40 million pixels); a site cannot change it.
  - A storage move copies originals but not their receipts and facts (no receipt is moved yet); they are made again
    when the original is checked again on the new storage.
  - Nothing deletes an original.
- <a id="missing-source-folders"></a>`foliwake dev` checks that the folders of `local-markdown` sources exist only when
  it starts. With one source, its pages answer 404 while the folder is gone and come back with it. With several
  sources, `dev` serves the copy it made at the start until it is started again.
- `foliwake dev` of the npm package runs in a container that sees the project folder only. A source whose folder is
  outside the project is missing there (`SOURCE_FOLDER_MISSING`), although the engine's own command can read it.
- `foliwake dev --watch` keeps the built site in memory until a file it was built from changes; the first page after a
  change builds the whole site again, which takes a few seconds with hundreds of pages. A credential value that changes
  while the server runs is compared with collection tables only from the next build on.
- `foliwake dev` trusts the working tree. It refuses links on the way to a collection picture and checks the opened
  file, but it cannot rule out a folder being swapped by another process while a request is answered, as its other
  code routes cannot. Do not run `dev` on a tree that someone else can change at the same time.
- A disabled source (`"enabled": false`) has no `foliwake source disable|enable` command yet: use
  `foliwake site set … sources.<n>.enabled`, the dashboard or core `sources.disable` / `sources.enable`. A local
  Markdown folder cannot be disabled. A Drupal editor integration bound to a disabled source fails its «Update
  preview» with the sync's reason. The dashboard calls a disabled source *paused*.
- [Removing a source for good](https://docs.foliwake.org/guide/sources#remove-a-source-for-good) works for a disabled source with a remote
  upstream only, not for a local Markdown folder. It is done on the **Sources** screen of the dashboard or with
  `foliwake source remove`. There is no undo, and no transfer of its pages to another source.
  - The steps after the first one are made by the open page of the dashboard, not by the server. When the page is closed,
    the removal waits under **Removed sources** until somebody goes on with it and confirms the plan of then.
  - A preview that stopped halfway is looked for among the 50 newest recorded operations of the site. An older one is
    not named on **Sources**, and the removal then starts a new preview.
  - **Removed sources** is worked out from the plan of each source that was ever removed, so it takes longer to appear on
    a site with many of them. Only site admins see it.
  - A removal that both the settings and the state folder lost is found on **Sources** by asking for the plan of one
    source, also on a site with a single local folder. While its plan cannot be read, **Sources** says so, but not
    when core answers that the storage of the site is not there: a new site has none yet, and nothing tells of a removal
    then.
  - The dashboard reads the plan right before each step. The settings can still change between that read and the start
    of the preview, and the preview is then made with the new ones; the plan is asked about again after it.
  - When the storage did not say whether an **Update preview** of the Pages screen arrived, that is finished on Pages,
    not on **Sources**. A removal that goes on before that makes its own preview.
  - An engine from before this version knows nothing of removals, and what it does with such a site is not defined.
    Update every engine of the site first; going back needs the state folder and the settings from before the removal.
  - When both the settings and the state folder are restored from before the removal, and no preview or release was made
    after it, nothing tells that the source had been removed: run the removal again.
  - The folder that keeps the pushed files of a `cli-push` source is not deleted.
  - A state folder from before the site had connected sources (one local folder then), restored over a newer storage,
    knows nothing of a removal, and such a site does not look. A rollback can bring pages of the removed source back to
    live, and the removal cannot be repeated: the old state folder does not know the source. Restore the newest backup
    of the state folder and of the settings before anything is released. A release made in between has no provenance
    record, and no newer state folder closes that gap (`SOURCE_PROVENANCE_MISSING`).
  - While a state database has lost a removal, a preview or publication is refused. One exception: when the storage
    does not answer completely just then, one without new pages may go on and bring pages of the source back. The next
    complete check refuses again until the removal is repeated.
  - A provenance record that is lost or changed in the storage stops syncs, previews, publications and removals
    (`SOURCE_PROVENANCE_MISSING`, `SOURCE_PROVENANCE_INVALID`) when it is read: until a check has passed it, or when
    lost removals are written back, which reads the whole history. Restore it from a backup of the bucket. Without one,
    only new storage helps (`foliwake site reset-storage`). A site with a media catalog refuses that: it has no way out
    but a backup of the bucket.
  - Lost removals cannot be written back on a site with more than 100,000 releases in live or in preview: restore the
    newest backup of the state folder there.
  - A removal does not see an editor integration that runs, nor its connections. Stop it first and start it again after:
    until then it works with its old list of sources and may read the old snapshots of the removed one. It cannot
    bring its pages back to preview or live. It does not start while a connection names the removed source.
  - After the source with the ID `content` was removed, no other source gets page IDs without a prefix.
- A created site's «Project pages» (`cli-push`) gets its pages only from `foliwake preview` in the linked project
  folder, which also builds the preview; there is no push-only command yet
  ([foliwake-js#96](https://github.com/foliwake/foliwake-js/issues/96)). Until the first push the dashboard keeps
  its updates and previews of that site off and says so.
- Each connector supports a defined part of its source: published Drupal articles, explicitly mapped Google Docs, Markdown from Git or a Drive folder.
- Data files ([writing content](https://docs.foliwake.org/guide/writing-content#data-files), first version, 2026-12-12; each item below is a
  planned step of the file layer):
  - They come only from `local-markdown` (also a created site's project pages) and `git-markdown`.
    `google-drive-markdown`, `google-docs` and `drupal` do not offer them yet: on a site with `files`, a page of theirs
    that links a data file fails its sync with `SOURCE_MEDIA_INCOMPLETE`. Planned: Drive files and Docs links to Drive
    files; Drupal later. A server source filled by pushes (`cli-push`) takes data files and pointer files since 2026-12-14. The open CLI sends them from a project folder since `@foliwake/cli` 0.15.0, and indexed files (`.fwix`) since
    0.16.0: `foliwake preview` pushes data files and pointer files, runs the batch check first and uploads large or
    missing files through the files API, so the push carries pointers in their place. An older CLI sends Markdown and
    images only.
  - `git-markdown`: Git LFS is not supported (an LFS data file is refused; commit it directly, within the limits),
    and a data file inside the Drive art folder of `driveImages` is refused (data files come from the commit only).
  - Five data kinds only: GeoJSON (5 MB by default), MP3 (20 MB), text (CSV, JSON, text, 5 MB, opt-in), indexed
    files (`.fwix`, opt-in; their own limits are [below](#indexed-files)) and [videos](#videos) (`.mp4`, opt-in). No PDF,
    PMTiles or archive kind yet, no `maxSiteBytes`, and plugins cannot add kinds. Each kind is one registry entry when
    it comes (PMTiles first).
  - <a id="videos"></a>Videos (`.mp4`, 100 MiB per file by default, an installation ceiling of 2 GiB by default):
    - The first video in a site's Media catalog cannot be read by an older engine: from then on it refuses the catalog
      of that site, and there is no way back. Update every engine of the site before you allow the kind
      ([the order](https://docs.foliwake.org/guide/configuration-storage#videos)). Nothing checks that you did: an engine does not know of the
      others.
    - `foliwake asset add` of `@foliwake/cli` 0.29.0 or newer adds an `.mp4` file to Media as a video, or as a download
      with `--as-file`; an older one always makes a download of it. The Media page adds pictures only.
    - Foliwake sends what was uploaded. It converts nothing, and makes no poster picture, subtitles, smaller versions or
      stream of changing quality. Only MP4 files are videos; WebM, MOV and others are files to download.
    - The check reads the structure of the file and nothing in it: that it begins as an MP4 file, that its parts fill it
      to the last byte, and that its one index names a video track. A file without any pictures behind that index passes
      too. Which codec it has and whether a browser can play it is not known, and nothing warns when the index is at the
      end, so that the video begins later. What a check cannot see plays badly or not at all: look at it in Media first.
    - A file over 64 MiB is linked from a page's own folder only through a pointer. Its check begins after the upload.
    - A ceiling above 2 GiB may be set at your own risk: nothing larger was tried, and neither was a video of 2 GiB.
    - Website history and the review pages of an integration do not show a video, and an origin over a storage that
      cannot stream does not send one. A file of a site's own code (`/code/…`) has no such rule.
    - A local folder storage keeps a file that came in one request, which is up to 16 MiB, in one row, and reads all of
      it for every range.
    - Both Varnish configurations pass every request for an `.mp4` address to the server, also for one in the site's own
      code, and keep no copy. The Worker keeps a copy of a video of up to 16 MiB that was asked for whole; a player asks
      for ranges, which always come from the storage.
    - No block for a video comes with Foliwake: a page has a link, and code of the site makes the player.
    - A relative link to an `.mp4` file on a site that does not allow videos has the warning `CONTENT_DATA_NOT_ALLOWED`
      now. Its HTML is what it was.
  - A link to a data file of a kind the site does not take (an opt-in kind that `files.allow` does not name, or any
    data file on a site without `files`) is told apart by its file name alone. In running text it is the warning
    `CONTENT_DATA_NOT_ALLOWED`: the page can be published, and the link leads nowhere. In a block field it is an error.
    The warning also appears when the site's own code happens to serve a file at that address. For a page of a source
    that offers no data files yet (Drive, Docs, Drupal) the advice to turn the kind on does not help. A link in a
    `lesson` component or in a `blocks-v1` block is not looked at. `page check`, `foliwake dev`,
    `source sync` and `foliwake preview` from a project folder show the warning.
  - `image` is a policy entry of the registry: images keep their own pipeline (default 20 MB, which a site may lower
    and an installation may raise), and image variants keep answering byte ranges although the entry's delivery says
    no ranges.
  - A preview or publish hashes each data file in pieces and streams it from its pinned copy of the content to the
    store (create-only, held to its size and SHA-256 before it becomes visible): no data file is held whole in
    memory (a 150 MB MP3 previews and publishes with tens of MB, on a local folder store and on SeaweedFS). The
    pinned copy stays on disk until the operation ends. Its format's check still reads what it needs (the first
    bytes of an MP3; a GeoJSON or text file whole, within its limit). The size limits are checked after
    preparation, before the first upload, and again on each rebase. `page check` and `foliwake dev` read only what
    a format's check needs, and `foliwake dev` hashes the file in chunks. A preview or publish sends one streamed
    request per file (an S3 store's single-request limit applies, 5 GiB on AWS); multipart writes are used only by
    the upload routes below.
  - Upload routes (`/api/sites/<site>/files/*`, `docs/contracts/files-api.md`, 2026-12-14): a batch check and
    uploads in 16 MiB parts that resume, used by `foliwake asset` and pointer files. Not yet: download
    addresses in the batch check (`operation: "download"`, with pulled pointers and the dev cache; `asset fetch` reads one
    whole file at a time, without ranges), `maxSiteBytes`, takedown refusals, the collector's claims, a cap on open
    upload sessions per site, and an upload grant for CI keys (people with `files.write` only). The rate
    limits (120 batch checks and whole-file uploads, 600 session requests a minute per account) count per server
    process. A storage move does not carry upload sessions over: an upload in flight starts again on the new storage.
  - Pointer files (`<file>.ptr`, 2026-12-14) stand for a file already in the site's store. A file behind a
    pointer is bounded by its kind's limit only: `maxReleaseBytes` counts only files that travelled inside the
    snapshot, and `maxSiteBytes` is not enforced yet, so nothing bounds the total of pointer-backed
    bytes before then; `site status` does not show that total yet either.
  - A sync asks the site's store about each pointer's file before its snapshot can be selected; `page check` and
    `foliwake dev` do not (they check the pointer, its type and size, and a real file beside it). Every sync asks
    again, once per file, also for pages its page cache gives back. `foliwake dev` cannot play a file it has only the pointer of
    (the local cache comes later, with pull; `foliwake asset fetch --beside` puts the file next to its pointer, where dev
    serves it while it matches). Pointers come from local folders and Git; Drive and Docs follow with their files
    later. A GeoJSON file behind a pointer has no feature count in its release record.
  - The CLI's hash cache (`asset push`) trusts an unchanged file only on ext4, XFS, Btrfs, tmpfs, ZFS and F2FS on
    Linux and APFS on macOS (its type number checked on macOS 26 only), and only for a file whose ctime has a part
    below the second. Elsewhere (HFS+, overlayfs, network mounts, FAT, Windows) every file is read on every run.
    Whoever can set a file's ctime (root, a clock change) can make an edited file look unchanged; `--verify` reads
    every file. A pointer file is written only from bytes read at that moment, never from a cached digest; the
    pointers a folder push makes in memory do come from the cache. The rule that re-hashes files hashed within 24
    hours before a publish from a folder exists in the cache but nothing uses it yet (a publish from a project folder
    is the open CLI's). `asset status` calls a pointer unused when no page of the same folder links it; its "cached
    locally" compares the size only (`asset fetch` checks the SHA-256).
  - <a id="asset-commands-races"></a>The `asset` commands do not lock the folder they work in. `asset add` and `asset
    push` read a file again after its upload and write no pointer when it changed, but a change between that read and
    the pointer goes unnoticed: the pointer then names the bytes that were uploaded, not the ones in the file
    (`page check`, preview and the next `asset push` report the mismatch). The check that a path stays inside the
    current folder comes first, too: a folder that another program replaces with a symbolic link after it is followed.
  - The `asset` commands are the CLI package's. The engine's older client (`src/files/local/`) is still in the repository,
    used only by tests ([#212](https://github.com/foliwake/foliwake/issues/212)).
  - The `asset` commands ask `git` whether it ignores a file before they add it to `.gitignore`. A rule of the user's
    own (`core.excludesFile`, `.git/info/exclude`) counts, so another clone may need the line.
  - Upload sessions, claims and receipts are records in the site's store that are never deleted (small JSON). A
    session expires after 7 days; its store multipart upload is aborted when a later request finds it expired or
    takes it over, otherwise it stays at the store (set the bucket's lifecycle rule for incomplete multipart
    uploads). No `foliwake asset uploads --abort-stale` yet.
  - On a local folder store (no multipart writes), and for GeoJSON and text files on any store, parts are spooled to
    a scratch folder of the server process's own under the site's state folder (`uploads/process-<random>/`); no
    process reads or removes another's. A request that reaches another server process, or a server started again,
    rolls the session back to the parts that process holds, and the client sends the rest again: a restart during
    a spooled upload sends the file again from its first part. Several server processes behind one address (a
    Cloud or multi-instance deployment) need sticky routing per upload session, or accept such rollbacks; the
    client stops with `UPLOAD_NO_PROGRESS` when processes keep losing each other's parts. Spooled parts of a session
    nobody finishes stay on disk until a later request on that process ends the session or finds it expired, and a
    batch check removes, at most every ten minutes, that process's folders idle for an hour whose session ended
    (also elsewhere). What a process that ended leaves stays for 8 days (the 7-day session lifetime and a day); a
    batch check on a later process then removes it one session folder at a time, and the process folder once empty.
    Each session takes at most its file and two parts of one process's scratch.
  - On the multipart path the server hashes each file with a SHA-256 written in JavaScript (its state is saved in
    the session record, so any process can take the next part): about 140 MB/s, a few seconds for a 300 MB file.
  - Each part must arrive within the listener's request timeout of 5 minutes: a 16 MiB part needs about 0.45 Mbit/s or
    more. A proxy in front of the server may give up earlier. The timeout and the size of a part have no setting.
  - When the storage asks for fewer requests (`429`), the server repeats its own small requests, but a part is sent
    again by the client (`503 STORE_BUSY`), since its bytes are kept nowhere. The `foliwake asset` commands of
    `@foliwake/cli` up to 0.26.0 do not know this answer: they take it for a failed server, ask twice more and stop; the
    same command again goes on from the last part.
  - Uploads that nobody finished are ended by a later upload on the same site, once their 7 days are over. On a site
    where nobody uploads any more, and for an upload whose server stopped in the moment it began, only a lifecycle rule
    of the bucket removes the parts: set one that aborts unfinished uploads after 8 days or more.
  - A file that is spooled needs room on the server's disk for itself and two parts, and on a local folder storage twice
    its size: it is refused before the first part when the room is not there (`FILE_SCRATCH_FULL`). One that was idle
    for 10 minutes can be refused later too, also when it completes: its parts stay, and it goes on when there is room.
    Two servers on one disk do not know of each other's uploads, and the storage folder is taken to be on the same
    disk as the state folder.
  - A conditional completion (`If-None-Match: *` on `CompleteMultipartUpload`) and the part tests are verified on
    SeaweedFS 4.48 only, where two completions of one file at the same moment may both write it (the same checked
    bytes, written twice); AWS S3 documents it; R2 and MinIO are not verified. The completion request has the store's
    request timeout (10 s by default), which a store that takes long to join many parts may exceed (the upload is
    then asked to complete again).
  - A store without streaming writes (a custom store; every built-in one has them) gets each data file read whole
    into memory, up to 100 MiB; a larger file is refused (`PUBLISH_DATA_LIMIT`).
  - A local folder store (`file://`) keeps a file over 4 MiB that a preview or publish streamed as checked 4 MiB
    pieces in its database; the first such file upgrades the database (schema 2), after which an older engine
    refuses to open that store. Downgrading the engine then needs the store's backup from before the upgrade.
  - Some checks of a stored data file still read it whole into memory where no content ETag answers for it: a
    reviewed preview's older `preview/` copies (previews made before shared media keys), and the storage move.
    Checks of shared files (a migration's reviewed preview, a preview over another state database's preview,
    `FOLIWAKE_VERIFY_EXISTING=1`) hash them as they stream, reading the whole file from the store even where a
    content ETag could have answered without it. An S3 store is asked to check the SHA-256 itself
    (`x-amz-checksum-sha256`) only where a probe showed that it does (SeaweedFS 4.48 does; AWS S3, R2 and MinIO are
    not verified yet); the engine holds every store to the declared bytes whether or not the store checks them.
  - A sync holds each data file and image to its kind's limit on the site, but every file a source plugin hands over
    is also held to the 20 MB limit of a source job (a plugin hands bytes over in memory; planned with Drive
    files): a raised limit above 20 MB works for local folders (`page check`, `foliwake dev`, preview and publish of
    a folder), not through a sync. A plugin is told the extensions, not the limits: before it reads, it holds a data file to the kind's
    default ceiling (GeoJSON and text 50 MB, MP3 200 MB, indexed files and videos 2 GB), and the engine applies the
    site's limit to what it got.
  - Lowering a kind's data file limit (or `maxReleaseBytes`) below a file a live page links makes the next preview,
    publish or migration refuse (`PUBLISH_DATA_LIMIT`), as a lowered `maxReleaseBytes` did, until the file is
    replaced or the limit raised again; a full rollback is not checked and restores the release as it was. A site
    that removed `files` still holds the data files its entries list to the installation's ceilings. A lowered
    image limit applies to source images when pages are prepared again: a release records no image's original size,
    so images already in releases are not checked again. A site's image limit (`files.limits.image`) needs the
    `files` setting; an installation cannot lower the image ceiling below 20 MB (planned: the image paths of sites
    without `files` learn the installation's ceiling).
  - Changing a kind's effective limit (`files.limits`, or an installation ceiling below it) changes the site's source
    digests, so the next sync reads the sources again (as changing `files.allow` does); `maxReleaseBytes` does not.
  - An image refused by the image pipeline names the site's effective limit, not the installation's ceiling.
  - A file over the ceiling of a Worker host, 100 MiB by default (possible once a site's MP3 limit is raised above it),
    is not delivered by it (`503`) until bounded ranges come; the Docker origin delivers it. `site status --json` marks
    such a limit (`files.limits.<kind>.overWorkerCeiling`, `files.workerMaxBytes`, the default Worker ceiling: a Worker
    with its own `MAX_ASSET_BYTES` is not known there).
  - `site status --json` shows each kind's limits, the release ceiling and the Worker ceiling under `files`; the human
    output of `foliwake site status` does not show them yet (the CLI lives in foliwake-js), and `site show` shows only
    what the site set, not the effective limit.
  - An installation ceiling cannot go below a stored site's limit: the server refuses such settings, and a
    configuration file with a site above its ceiling does not load. Lower the site's limit first.
  - A previewed file (data file or image variant) and its published version are one object at
    `media/<sha256>.<ext>`, and publishing the reviewed preview sends none of its bytes again. A page's HTML body
    is still stored twice (under `preview/` for the preview, then for live). The publisher trusts a stored file
    by its size (`head`) rather than reading it back; `FOLIWAKE_VERIFY_EXISTING=1` reads it back. A store
    without `head` (none of the built-in ones) gets the bytes again. A file found gone after the commit is
    reported (`RELEASE_OBJECT_MISSING`), not undone: the publish still succeeds and live answers `503` for that
    file until the same bytes are stored at its key again (for example from a backup). The skipped files are
    not saved with the operation: a commit confirmed later by `operation recover` (its outcome was unknown) is not
    rechecked.
  - A preview origin of an engine older than this change shows the images and files of newer previews as
    missing: upgrade the origin with the engine. Previews made before it keep their `preview/media/` objects and
    still open.
  - On a Worker host the read broker opens any `media/<sha256>.<ext>` for its delivery Worker without checking
    which release lists it, so a file stored only for a preview is readable there by its hash if the delivery
    Worker itself is compromised. Public routes still answer `404` until a live release lists the file. The one
    exception is the format of files that are only downloaded (`.fwdl`), which the broker checks against live itself.
  - One byte range per request is answered by every reader: the Worker, the Docker origin on live and preview (`foliwake
    server`, `foliwake serve`) and `foliwake dev` for data files. Several ranges in one request get the whole file. A
    range from an S3-compatible store is held to its length but not hashed (the hash on record is of the whole file); a
    range from a local folder store (`file://`) reads the whole object and checks it. `foliwake dev` checks a data file
    by what its format reads (the first bytes of an MP3, a GeoJSON or text file whole) and hashes the whole file in
    chunks for its ETag, again when it changes or when 64 other files were checked since; its image variants are sent
    whole, without ranges. Ranges follow the kinds registry: an MP3 (and a companion archive) answers one range; an
    indexed file too, and one over 8 MiB answers [nothing else](#indexed-files-in-parts);
    GeoJSON and text files ignore `Range` and are sent whole, except behind Varnish, which answers ranges from its
    copy of any cached file.
  - Behind the Varnish of `foliwake server` or `cache:up`, the first range of a file fetches the whole file into
    the cache, and later ranges come from that copy. A player that seeks near the end of a large file waits until
    Varnish has it. An indexed file or a video is never in that cache: its ranges go to the server. Ranges of a file
    over the Worker's 100 MiB ceiling are not answered by a Worker (bounded ranges, planned).
  - No asset metadata (credit, licence, alt by file), no takedown list and no cleanup of unused files.
  - <a id="media-catalog"></a>The media catalog
    ([contract](contracts/media-catalog.md)) names a site's files
    through the core procedures `media.*`: create an item from an uploaded file, add a version, change its title, alt
    text and tags, rename it, list and show. `foliwake asset` has the commands that use them (`@foliwake/cli` 0.21.0 and
    later). Not yet:
    - <a id="asset-references"></a>Pages can name pictures (`![…](asset:signs/left-arm)`, see
      [Media](https://docs.foliwake.org/guide/media#on-a-page)). Before a page goes live the storage is asked whether it
      still has each original at its size; other bytes of the same size are found only when a build reads the original
      from the storage.
    - A migration shows the current version of every picture, never the one that is live, so a release of new code can
      change pictures too. The preview names the pages, and an automatic release waits for a person.
    - `foliwake publish` cannot be told which live release you saw (`--expect-live`): when other pages went live
      meanwhile, yours are published on top of them, and only a change of the same page refuses it.
    - No reference names a version (`asset:…@2`) or the library of an organisation, and no focus point is taken from an
      item. A pushed page (`foliwake preview` in a project folder) cannot say that a relative path of it means an item.
    - `foliwake dev` and `page check` ask the server a folder is linked to. There is no option to name another server
      (`--assets-server`), none that turns their warnings about unreachable pictures into errors (`--strict`), and
      `foliwake dev` in Docker, without the engine on the computer, does not know the sign-in of the computer: it shows
      placeholders. Without an answer of the server, offline for example, they show no picture of the catalog, also none
      they showed before. With `--watch`, a changed picture shows at a page load at
      least 30 seconds after the last question to the server; an open page does not reload for it.
    - <a id="draft-pictures"></a>[Draft pictures](https://docs.foliwake.org/guide/media#draft-pictures) (`.foliwake/drafts/`) are shown by
      `foliwake dev` over working files only:
      - A publication started in the dashboard or by CI cannot see that a draft was not sent. It shows the picture the
        catalog has, or refuses a name the catalog does not have. `foliwake asset drafts` tells on your computer.
      - `page check` ignores drafts, and so does `foliwake dev --remote`.
      - `asset send` is for pictures only, and so is `asset review`, which shows each draft beside the version it replaces
        and writes the list that `asset send` takes.
      - Nothing removes a draft that was sent. A file with the bytes of a version is shown as the catalog shows it, so it
        does no harm.
      - There is one folder: `.foliwake/drafts` of the site code, or the one that `draftPicturesDir` names
        ([another folder](https://docs.foliwake.org/guide/media#drafts-folder)). No other is searched, and drafts are not moved when the
        setting changes. `foliwake dev` looks for forgotten ones at its start only.
      - `foliwake dev` in Docker, without the engine on the computer, sees only the folder it runs in: a drafts folder
        outside of it looks empty. The commands of the CLI cannot read the setting without the engine and say so.
      - A drafts folder inside the repository of a source that is not a local folder (Git, Google Drive) is not checked
        against its pages: use a hidden name there.
      - A page load waits for the server also when every picture has a draft. Each request may take up to 5 seconds. A
        site with many names needs several, and an older server is asked twice for the first of them. After about 30
        seconds in all there is no answer.
      - Each request for a size of a draft reads the whole file again.
      - A server older than this version does not tell earlier versions: a draft is then new, the current picture, or not
        verified. A newer one tells the newest 50 versions of a picture, and a draft that matches none of them is not
        verified when there are more.
    - The mark «Data updated» tells a replaced picture and a changed alt text that a page took. It does not tell an alt
      text that an item got after the page was previewed without one. The Pages list asks the storage once for
      each page of the preview that shows a picture of the catalog, so it is slower on a site with thousands of them.
    - When `operation recover` completes a publication or a migration preview whose outcome was unknown, its result does
      not repeat the notices of the first attempt: that pages may look different while new code waits, and which pages
      got another picture. The warnings about the text of the pages (a block shown as text) are not repeated either,
      for any preview, and the command does not say that they are missing. Only the result of the operation itself, as
      the API gives it for a preview that a server had started, says that they were not kept. `foliwake page check` tells
      them ([#223](https://github.com/foliwake/foliwake/issues/223)).
    - <a id="media-downloads"></a>Files of every type can be added: recordings, tables, indexed files, videos on a site
      that [allows them](#videos), and any other file (PDF, ZIP, HTML; at most 5,000,000,000 bytes) as one that is only
      downloaded
      ([contract](contracts/media-catalog.md) §8.1, §11). That takes
      `foliwake asset add <file> --as <name>` of `@foliwake/cli` 0.27.0 or newer, or the API: the Media page adds pictures
      only.
      - Pages link them with `[text](asset:<name>)` ([Media](https://docs.foliwake.org/guide/media#on-a-page)). Not yet:
        - `foliwake dev` sends a file only once all of it is on this computer: a player waits for the first one, and a
          download shows no progress. Four files are fetched at once, the others wait for them. What was fetched stays in the user's cache folder (`files/`, on macOS
          `~/Library/Caches/foliwake/files`), which has no limit of its size, as that of the pictures beside it has
          none. Delete it to free the space; nothing else is lost.
        - A file over 200 MB is not fetched by `foliwake dev`: it names `foliwake asset fetch --item`, which puts the file
          into that cache folder (`@foliwake/cli` 0.28.0 or newer).
        - `foliwake dev` that the npm command line runs in Docker has neither the sign-in nor the cache folder of this
          computer: links to the catalog lead nowhere there.
        - `foliwake dev --remote` passes such files, and the data files of pages, through. The npm command line does so
          since `@foliwake/cli` 0.28.0.
        - A block has no field of its own for a file: a link stands in a text or list field. The Markdown text of a
          lesson component takes none.
        - Collections, indexed file readers and other inputs that name a file by its path take no name of the catalog.
        - For an unknown name in a link, `page check` and `foliwake dev` suggest no nearest names; a sync does.
        - A recording of the catalog has no `.source.json` beside it, so nothing warns that its text changed.
        - Files behind pointers stay there: nothing moves them into the catalog.
        - The note that the files of a restricted page are public goes by the `access.yaml` of the site code. Without that
          file a Worker closes every page; the engine knows of the Worker only by the `cache` setting of the site
          (`cloudflare`).
        - An earlier version of the Worker or the server does not deliver a file that is only downloaded as described:
          update them before you publish a page that links one.
      - Nobody looks into a file that is only downloaded: it is not searched for viruses, and its type is what its
        author called it.
      - Whether the host that will deliver a file can send one of its size is not checked at the upload. A preview and a
        publication check it for a site whose `cache` names Cloudflare, by the number the site states
        ([`maxAssetBytes`](https://docs.foliwake.org/guide/deploy-cloudflare-worker#largest-file), else 100 MiB): the engine does not read the
        Worker's own setting. A Worker without that `cache` setting, or another proxy with a limit, is not known. The
        data files of a page's own folder are not held to it, except videos.
      - A storage without create-only multipart uploads takes files up to 100 MiB, except a local folder, which takes
        every size and reads a file twice from its disk when the upload completes. No storage quota bounds a site.
      - When a publication broke off and is sent again after the site's `maxAssetBytes` was made smaller, the videos of
        the pages' own folders are not measured again. Those of the media catalog are.
      - An upload of 5 GB was tried once on one computer, into a store that keeps nothing; never on a real
        storage service.
      - Website history, the review pages of an integration and the media proxy of `@foliwake/server` refuse such a file
        and a video instead of sending it.
      - A download by item and version answers byte ranges, but `foliwake asset fetch` and the Media page do not go on
        with one that was cut off: it starts again. A damaged file in the storage is found at its last piece, when the
        rest was already sent: the download then ends before it is complete. A range is not checked for damage. A
        download by hash has no ranges.
      - The Media page plays recordings (MP3) and [videos](#videos) (MP4), and not an MP4 file that is in Media as a
        download: add that one again under another name, link it and publish the page. Playing needs a browser
        that says where a request comes from (`Sec-Fetch-Site`, `Sec-Fetch-Dest`; Safari since 16.4) and a dashboard on
        https or localhost. A server process sends to 8 players at once, of the 16 places below; one more says that and
        can be tried again. How much a browser fetches ahead, how long a paused player keeps its place, and whether it
        goes on by itself after the server ended an answer that nobody took for 30 seconds, is decided by the browser.
        Several large recordings or videos that a local folder stored in one row can use up the 128 MiB below, also for
        downloads.
      - A server process sends 16 files that are no pictures at once, and holds 128 MiB of files that a local folder
        storage stored in one row; one more gets `503 DOWNLOADS_BUSY`. Neither number has a setting, and one account may
        take all the places. `foliwake asset fetch` of `@foliwake/cli` up to 0.26.0 does not ask again by itself: run it
        again.
      - The Media page shows files that are no pictures with their name, type and size, and renames, trashes and
        downloads them (up to 200 MB, since the page holds the whole file). It takes no new ones and no new
        versions of them: use `foliwake asset add <file> --as <name>`, with `--update` for a new version.
      - <a id="media-models"></a>The Media page shows 3D models as `.glb` files of glTF 2.0 up to 50 MB, and no others:
        not `.gltf` with files beside it, nor `.blend`, FBX, OBJ, STL or USDZ.
        - Shapes packed with `EXT_meshopt_compression` and `KHR_mesh_quantization` are read. Draco, KTX2 pictures, the
          newer `KHR_meshopt_compression`, shapes repeated by `EXT_mesh_gpu_instancing`, triangles written as strips or
          fans, numbers of its shape at rest written as changes to others (sparse accessors), pictures that are damaged
          or other than PNG, JPEG and WebP, and parts in other files are refused, with the reason.
        - It is refused as too large when it unpacks to more than 512 MB, draws more than 10 million triangles or 20,000
          parts, or has a picture over 8192 pixels wide or high, or pictures of more than 134 million pixels together. A
          model below these may still be slow on a weak computer.
        - It is shown at rest: animations are counted and not played, and other shapes a mesh can take (morph targets)
          are left out. Its own lights and cameras are not used, so it can look different on a site.
        - Two models are not shown side by side: one takes the place of the other, seen from the same side when they
          are of about the same size and at the same place. Nothing marks what differs.
        - It needs WebGL 2. The list shows no small picture of a model. No block for a model comes with Foliwake: a page
          links it as a download.
      - <a id="media-documents"></a>The Media page shows drawings, text and PDFs to look at, not to change, and the list
        has no small pictures of them.
        - A drawing (`.svg`) up to 5 MB, from 500 KB after a click. It is shown as a picture: scripts, links and
          anything it takes from another address (pictures, fonts, styles) are left out, so it can look different on a
          site. One with neither a size nor a `viewBox` is cut off when it is larger than its frame. One that asks for
          more than 100,000 shapes, repeated ones counted, is refused; one below that can still be slow. `.svgz` is not
          shown.
        - Text in UTF-8 only: CSV, JSON, GeoJSON, plain text, and files called `md`, `log`, `tsv`, `jsonl`, `xml`,
          `yaml`, `yml`, `toml`, `ini`, `vtt`, `srt`, `html`, `htm`, `css`, `js` or `mjs`. Only the first 64 KB are
          read, without a way to see more. There are no colours, no search, and GeoJSON is no map.
        - A CSV file shows 50 rows and 50 columns at most. Its separator (comma, semicolon or tab) is guessed by the
          first row, which is always taken for the names of the columns. A file that breaks the rules of quotes is shown
          as text, with the reason.
        - A PDF up to 50 MB, in the browser's own viewer. How it looks, and what the keyboard does in it, is that of the
          browser. Safari on an iPhone or iPad may show the first page only. A browser without a viewer, or one set to
          download PDFs, offers the download.
        - A link in a PDF can open in place of the dashboard; **Back** returns to it. When the title or the tags have
          changes that are not saved, most browsers ask before they leave, but none promises it: save first.
        - **Full window** is there for models, drawings, text and PDFs. While a PDF has the keyboard, its viewer keeps
          the Escape key for itself. In Chrome, Tab leads from **Back to the details** through the toolbar of the
          viewer to the pages, and Tab and Shift+Tab lead out at either end; this was not tried in other browsers.
          Pictures and videos have large views of their own.
      - On a Worker, a file that only an older release lists answers `503` until requests have walked the live history
        down to it, 100 releases each. The origin and the read broker walk one after the other, so a file between
        release 101 and 200 takes two such answers, where an image takes one. It starts again after each start of
        either Worker isolate, and for a file that was not asked for while 1,000 others were. A site whose requests
        always meet one of these, such as one with more than 1,000 old files asked for in turn, may answer `503` for
        them every time.
      - The read of a whole object by the read broker (`read()` of `createReadBroker`) refuses these files; only its
        streams send them.
      - That Varnish passes these files is tested with a real Varnish only where Docker runs, not in the checks of pull
        requests, and nothing of this was tried on a deployed Worker.
    - An item does not remember the file it came from, so the server cannot tell an update of `photo.png` from another
      file of that name: a new version is always asked for as one.
    - A list, a search and the look for duplicates read every item in memory; there is no index. A name, title, alt text
      or tag matches as a plain part of the text. A list has no stable snapshot: an item renamed, or
      given a new version, between two pages can be missed or seen twice.
    - Where a picture stands (`media.uses`, and the details on the Media page) is told of the live site and the preview
      only. It does not know pages that were never previewed, drafts on a computer, branch previews and earlier versions
      of the site, and it does not say where on a page the picture is. Whether a page is still in its source is told from
      the last sync; a page in a working folder is not told. That a page has its source does not mean that it still
      names the picture: only a new preview shows that. At most 200 pages are named; all are counted. The list of
      pictures has no such count; the filter **On no page** has those that no page shows.
    - <a id="media-unused"></a>The server tells which items of Media no page shows (`media.unused` of the API). It means
      that no reference was found on the pages of the live site and the preview, not that an item can be removed. It
      does not look at:
      - pages that were never previewed, working files and drafts on a computer, and branch previews;
      - earlier versions of the site: a rollback can bring a use back;
      - tables, models and data fields of collections, narration files, and the code of the site;
      - addresses of files that somebody wrote by hand, here or on another site.

      Items in the trash are not told. One answer has at most 5,000 items and says when there are more; narrow it by
      folder, kind or tag. The sizes are those of the current versions, not the space that would be freed. When the live
      site or the preview cannot be read, no item is told.

      The filter **On no page** of Media in the dashboard shows this answer. It does not combine with the search, with
      **No alt text** or with another order. It is one reading: it is made again after a change in Media, a preview or a
      publication in the same dashboard, while one from the command line or by another person needs **Read again**. For
      a file that is neither a picture nor only downloaded it says the kind, not the extension, which the answer does
      not have. Only this filter is kept in the address, with the folder, the kind and the tag beside it; the other
      filters of Media are not.
    - The engine checks the `asset:` references of the working files of a project for the open CLI (`assetReferences` of
      its local runtime), by the rules of `foliwake page check`. It reads the pages of sources that are folders on the
      computer, and names other sources as not read. It does not check examples of blocks, collections, narration files
      or code. The site code is the one in the folder, while a sync uses the code that is live. When a page has an
      error of another kind, that part and the page's good links to files are told as not checked until it is gone.
    - The engine reads where the working files of a project name a picture (`namedPictures` of its local runtime), for
      `foliwake asset usage` and the question before `asset add --update` of the open CLI.  Only sources that are folders on the computer (`local-markdown`) or the folder of
      `--content` are read; another source is named as not read. A name in a component has the line of the component, not
      of its field. Examples of blocks and pictures of collection tables are not looked at. The open CLI alone, without
      the engine, reads no working files and says so. `asset add` and `asset push` take the project of their
      folder or of `FOLIWAKE_CONFIG`; they have no `--config`. Between the look and the change a page may begin to use the
      picture: that is not noticed.
    - The Media page shows a picture at most 1600 pixels wide or high, as a compressed copy: thin lines and their
      colours can differ from the original. Download it to judge them. Two versions are compared by eye; nothing marks what
      differs. `foliwake asset fetch --item <name>` downloads the current version only.
    - <a id="media-trash"></a>A picture can be put in the [trash](https://docs.foliwake.org/guide/media#trash) and taken out;
      nothing removes it for good. The trash is never emptied, and its files stay in the storage.
      - A trash is refused only for pages of the live site and the preview. A page that was never previewed, or a working
        file, may still name the picture: its next sync, preview or `page check` is refused until the picture is restored
        or the page changed.
      - After a rollback the live site can show a picture that is in the trash. The page works. What builds that page
        again is refused until the picture is restored: its preview, a publication without a preview,
        `migration prepare`, and `code deploy`, which rebuilds every live page. `code release` and `code rollback` keep
        the live pages as they are and are not refused.
      - The names of a picture in the trash cannot be given to another one, and one former name cannot be released.
      - `foliwake asset trash` and `restore` need `@foliwake/cli` 0.26.0 or newer. A `foliwake dev` older
        than the server shows a picture in the trash like any other, and a server older than the CLI is named as one.
      - A change of the catalog that nobody answered for stays unknown in the dashboard, also after the day in which it
        can be sent again. `foliwake asset import` takes it as not made after 25 hours; if it was saved after all, its
        item is left as it is, and the command says that it may be of an earlier run.
      - Several pictures cannot be put in the trash at once. The storage graph does not say that a picture is there.
    - No rights by folder or for an organisation library.
    - The dashboard's Media page narrows the list by a folder, one tag, a text and a missing alt text, and orders it by
      name or by the newest version. A picture with an alt text in one language counts as described: no filter finds a
      missing translation. A new title, alt text, tag or name does not make a picture newer. The choices are forgotten
      when the page is left or read again. Several pictures cannot be changed at once. It takes at most 100 files at a
      time and sends them one after another, each in one request. A batch that is closed is not kept: choose the files
      again, and those already there are told as copies. The browser hashes every file, which it does only on a secure
      address (https, or localhost).
    - A file that the storage lost is brought back in Media for pictures only: **Replace…** with the same file, then
      **store it again**. For a recording, a video or another file the server takes the same bytes again (the uploads of
      the media catalog), and `foliwake asset add --update` sends them; the dashboard does not offer it, and `asset send` and
      `asset import` see that the item has this file already and send nothing.
    - The Media page is for accounts with authority over the installation, like every screen of a site in the dashboard.
      The server answers other members by their role (`media.read`, `media.write`), and the CLI serves them.
    - Small pictures are made at each request and are not stored: a page of large originals takes a moment when it is
      opened for the first time. At most four are made at once in one server process. The browser keeps them and asks the
      server every time whether it still may show them.
    - A catalog change holds the site's state lease, so it waits for a publish, a sync or a storage move of the site, and
      they wait for it. A change that waits longer than the site's lock wait (60 seconds by default) is refused
      (`STATE_LOCKED`) and may be sent again.
    - The lease lives in the site's state folder. Several servers may serve one catalog only from one state folder, as
      for every other write of a site.
    - The storage of a site that has a media catalog, or in which a first change of one was ever begun, cannot be reset:
      `site reset-storage` is refused (`RESET_STORAGE_CATALOG`) and changes nothing. A reset uses the same keys again, and
      a write of the old catalog still on its way could damage the new one. To start over, create a new site with storage
      of its own. For the same reason, do not empty the bucket of such a site by hand and use it again.
    - A reset of a site's storage that stopped while it emptied the storage waits one minute when it is run again, until
      deletes of the stopped run can no longer land; until then the site is not bound, and a first code release or an
      adoption is refused (`SITE_RESET_UNFINISHED`). The minute is an assumption about the storage service, as for a
      cancelled storage move: a service that applied a delete even later could remove a file stored since.
    - Cancelling a storage move, or removing the old copy, leaves the keys of a catalog that was begun there and never
      used (below `catalog/v1/`, a few small records). Such a storage is then no empty target for a move.
    - A picture without a record of its check, or with `FOLIWAKE_VERIFY_EXISTING=1`, is decoded while the change holds
      the site's lease: other writes of the site wait for that moment.
    - Repeating a request after its item was changed again reads the journal from its first entry to give the first
      answer, so it takes as long as the first read of the catalog.
    - Damage is not recorded in the store. A process that reads an integrity failure, an unsupported root, a root of
      another epoch or a store that breaks its capability refuses that catalog until it is restarted; other processes go
      on until they read it themselves. Reads do not go on from the last good state; they are refused too.
    - A journal is written so that an older engine can read it until it holds what only a newer one knows (an entry of
      `catalog-entry/2`: the first picture put in the trash or taken out of it, the first file that is only downloaded;
      one of `catalog-entry/3`: the first version of a [video](#videos)). From that entry on
      the older engine refuses the catalog as damaged, and with it every preview and publication of a page that names a
      picture. Pages that are live stay. Upgrade every server of a site before one of them uses the new changes; there is
      no way back to the older engine after.
    - Nothing probes beyond its own reads, and nothing verifies a journal at start or daily: damage of history that no
      read touches stays unseen until a cold replay reads it.
    - No restore of a data backup into a running catalog (stop every process that reads or writes the catalog, and
      restart them after), no repair, and no storage move of a site with a catalog: such a move is refused
      (`STORAGE_MOVE_CATALOG`) at its plan, its acceptance, a retry, a resume and its switch, as long as its switch
      could still happen. The last check and every catalog write hold the same lease. A server killed while it
      founded a catalog can leave the first record of one that was never used: such a site is refused its move too.
    - Writers of one catalog are not served in turn: under sustained contention one writer can lose every round until
      it answers `CATALOG_BUSY`, and its caller sends the request again with the same id.
    - A deadline bounds the calls the engine waits for, not a store that blocks the process: a filesystem store call
      can overrun it by its own length.
    - A process keeps each catalog it served (one per store place and scope) until it restarts.
    - A process that starts with no memory of a journal cannot tell a root that was rolled back, replaced or lost:
      after a lost root it may found the journal again. A candidate that no root names yet is not authenticated by
      who wrote it.
    - No snapshots: a process replays the journal from entry 1 when it first reads it and keeps the whole state in
      memory, so a catalog's journal must fit in memory. Measured on one laptop, from a local folder store, each cold
      read in a fresh process (the high-water mark of resident memory the kernel reports, 57 MiB before the read):
      100,000 one-change entries in 7 to 9 seconds, at 466 to 495 MiB; 64 MiB of large entries in 1.3 seconds, at
      232 MiB; 2,000 short epochs in 1.1 to 1.8 seconds, at 120 to 148 MiB, the batches of older epochs reading up to
      12 times as many keys as the chain holds.
    - No jobs and no folder moves. Request records are kept for good, not only for 48 hours.
    - Stored bytes that nothing names are never collected: an upload that never reached a commit, one whose process
      crashed between the upload and the commit, versions replaced past retention. Their objects stay in the
      storage, unnamed and invisible to sites; collection (contract §7) is not built yet.
    - On R2 a catalog commits at most about once a second (one write per second per object), and interactive commits
      wait behind bulk work on the same catalog; the time to an answer under load is not measured yet, nor is the
      reserve of a commit for its last reconciliation (3 seconds). The read settings stay at 32 keys of an older epoch
      and 16 reads in flight: on short epochs 16 keys and 8 reads read fewer keys and ran faster, which is not tuned
      yet. Memory and times were measured on a local folder store only, not on S3 or R2.
  - `data` is accepted as the older name of `files` (its `allow` lists extensions such as `".csv"`); it will be
    removed once nothing uses it.
- Indexed files (`.fwix`, format 2, draft; `foliwake index build` and `index verify`, first version,
  2026-12-14):
  - An indexed file answers lookups and scans by its key only: no filters over other columns, no sorting by
    another column, no text search, no joins. Each access path is a file of its own.
  - The format is a draft ([spec](contracts/indexed-file.md)):
    files written today may need a rebuild before it is frozen.
  - <a id="indexed-files"></a>A site links a `.fwix` file as a data file of the kind `indexed` (opt-in,
    `"files": {"allow": ["indexed"]}`, since 2026-12-15). Page code reads it with `@foliwake/client/indexed-file` (npm,
    0.16.0 and later; [guide](https://docs.foliwake.org/guide/writing-content#read-indexed-files)). The writer, `@foliwake/indexed-file`, is not
    on npm yet.
  - **An indexed file over 64 MiB** is accepted only by `foliwake asset add` (or `asset push`, or a push from a folder)
    and a pointer, up to the site's limit (100 MB unless it sets `files.limits.indexed`; the installation's ceiling is
    2 GB unless it sets another). The server stores it first and then checks all of it, which takes minutes for
    gigabytes; until that passed it is in no release and cannot be downloaded (`FILE_NOT_VERIFIED`).
    - It needs a store with multipart uploads that never replace a file: an S3-compatible one. A local folder store
      refuses it (`FILE_STORE_NO_MULTIPART`).
    - **For trusted uploaders only.** A file that fails the check stays in the store, and nothing bounds such bytes yet:
      there is no `maxSiteBytes` and no cleanup. Watch the storage of a site that uses this.
    - One server process checks one such file at a time, beside up to two small ones: plan for three busy threads. It
      gives the check 3 minutes and 1 minute more for each 100 MiB. These numbers have no setting.
    - What a file of 2.1 GB (159 million records) cost, measured twice, with the server, the command and SeaweedFS on
      one laptop that was busy with other work (load average 50 to 250, the whole run at low priority). A quiet
      machine is faster: the check alone took 80 seconds of one core there. A real server, AWS S3 and R2 were not
      measured.

      | Cost | Measured |
      |---|---|
      | Check and hash on your computer, before the upload | 415 to 417 s |
      | The same command again, when the server has accepted the file | 4 s (it hashes the file and sends nothing) |
      | Upload in parts of 16 MiB | 108 to 123 s |
      | Whole check on the server | 271 to 347 s |
      | Memory of the server during it | 174 to 205 MB more |
      | Reads from the store for the check | 2.1 GB; 4.2 GB when it was found in the store and is hashed first |
      | Storage | 2.1 GB for every version you add, kept after it is replaced or refused |

    - An upload that is stopped and never finished leaves its parts in the store. Foliwake ends such an upload only when
      somebody adds the same file again; set a rule on the bucket that removes incomplete multipart uploads after
      8 days or more (an upload can be continued for 7).
    - The server remembers why a check failed for ten minutes and only in the process that ran it. After a restart, or
      behind several processes, the command may end with `FILE_CHECK_WAIT_TIMEOUT`: run it again, nothing is sent
      twice.
    - `page check` and `foliwake dev` read a copy beside its pointer whole, to compare its SHA-256, and check only its
      first 64 KiB; the page says so (`CONTENT_DATA_PARTLY_CHECKED`). `foliwake index verify` checks the whole file.
      `foliwake dev` hashes the file once more at the first request after a change, so that request waits.
  - <a id="storage-move-large-files"></a>A storage move copies no file over 256 MiB, of any kind, because it reads each
    one whole into memory (`STORAGE_MOVE_OBJECT_TOO_LARGE`). A site that holds one when the move starts is refused
    before anything is copied; when one appears during the move, the next pass stops and the new storage keeps what was
    copied before. Nothing is switched in either case: keep the present storage and cancel the unfinished move
    (`sites.cancelStorageMove`). Such a site can move once a move streams large files, which is not built yet.
  - After the switch, a file of that size that still reached the old storage stays there with a warning
    (`STORAGE_MOVE_LATE_LARGE_FILE`); add it again. A move also leaves validation receipts behind, so every file behind
    a pointer is checked again.
  - The whole check stops at 1 GiB of unpacked records, or 8 times the file if that is more
    (`CONTENT_DATA_TOO_LARGE`). Files that compress more than 16 times can reach this bound below 64 MiB.
  - The whole check of a file up to 64 MiB takes up to a minute of processor time, measured on a laptop. It runs
    on its own thread, so the server answers other requests meanwhile, and it is stopped after 180 seconds
    (`CONTENT_DATA_UNCHECKED` on a page, `FILE_CHECK_TIMEOUT` for an upload): a slow or very busy server can reach that
    with a good file that compresses well; try again or split it. One server process runs two checks at once and at
    most one for uploads; others wait, and an upload is asked to come back when eight wait. These numbers have no
    setting yet. A preview or a publish cannot be cancelled during a check.
  - For a file up to 64 MiB the completion of an upload waits for the check. A proxy that gives up on the request
    earlier (often after 60 or 100 seconds) ends the check too, so its timeout must be longer than the check takes. A
    larger file is checked after the request was answered, so no proxy ends its check.
  - The whole check of a file up to 64 MiB runs again in `page check`, `foliwake dev` (once per version of the file), a
    sync, every preview and every publish of a page that links the file; a file behind a pointer is checked once and has
    a receipt after that.
  - <a id="indexed-files-in-parts"></a>**An indexed file over 8 MiB is sent in parts only**, since 2026-12-15: one
    range with both ends, at most 2 MiB; other forms of `GET` are refused with `403` (a range past the end is `416`,
    a matching `If-None-Match` on an allowed request `304`), on the site, its previews and `foliwake dev`
    ([guide](https://docs.foliwake.org/guide/writing-content#large-indexed-files)). This stops a download in one go and nothing more: **a
    visitor can still copy the file piece by piece** and put it together. Foliwake does not limit how many requests an
    address makes; that limit belongs to the gateway, the proxy or CDN in front of it. The sizes have no setting, and
    there is no switch that makes a large indexed file downloadable: publish an export as a file of its own.
  - Browsers do not keep ranges of such a file, so a visitor's next page load reads them again. Behind Varnish every
    request for an indexed file, small ones included, reaches the server, so such files stop working when it does.
    A whole copy that a browser or a CDN kept from an earlier version stays there until it expires.
  - <a id="indexed-file-slices"></a>**Slices of such a file that browsers and caches may keep** exist on the live sites
    of `foliwake server` and are **off by default** (`FOLIWAKE_SLICES`,
    [settings](https://docs.foliwake.org/guide/docker-installation#settings)). So far this is the server's part only:
    - Foliwake's own reader for web pages does not use slices yet, so turning them on makes no page faster today.
    - Behind the server's own Varnish they need a storage of their own (`FOLIWAKE_CACHE_SLICE_STORAGE`), else the server
      refuses to start. `foliwake docker install --cache varnish` cannot start Varnish with that storage yet, so for now
      this works only with a Varnish that you start yourself. No CDN in front was tried.
    - A Varnish with that storage must be started new with the rules that name it. One that ran other rules before has
      pages among the slices, and slices can push those pages out; nothing detects this.
    - All sites of a server share that storage, so one busy file can push out the slices of another. A site whose pages
      set cookies gets no slices from Varnish.
    - The setting holds for every site of the server. `foliwake serve`, previews, the website history, `foliwake dev`
      and the Cloudflare Worker have no slices.
    - A slice is not hashed. If the storage once returns wrong bytes of the right length, browsers and caches may keep
      them, also after the storage was repaired. A year is only how long a copy normally counts as fresh: a cache may
      renew it or go on serving it after that, so there is no deadline by which a wrong copy is gone. The slices of one
      file can be removed from the server's Varnish by a `BAN` request with the header `X-Ban-File`; there is no command
      for it, and a fetch that was under way may store old bytes again. Browsers and other caches are not reached.
    - A whole file can be copied slice by slice, as it can by ranges, and the server does not see copies that a cache
      answers.
  - The history viewer and the Drupal review pages do not open an indexed file over 8 MiB (`403`).
  - On a Cloudflare Worker the same rule holds in the code, but it has not been tried on a deployed Worker; parts of a
    file over `MAX_ASSET_BYTES` (100 MiB by default) are refused there.
  - Ranges of an indexed file are read from the store for every request and are not cached on a Worker. A range from
    an S3-compatible store is not hashed: a reader checks each block itself (CRC-32, which finds accidents, not
    attackers).
  - An origin deployed before this kind existed does not know its type: deploy the Worker and the server first, then
    allow the kind.
  - `foliwake index inspect`, `index diff` and building a view from a primary file (`--from`) are not there yet.
  - An indexed file is public data once it is published: anyone with its address can read it whole, block by
    block (the index lists first keys, every block its keys). Rebuilding or rolling back does not take an
    earlier published file off the internet while a release in the history names it.
  - `index build` reads CSV and JSONL, plain or `.gz`; no Parquet. Payloads are rows (`row-json/1`,
    `row-json-group/1`); opaque `bytes` payloads come only from an application's own builder through
    `@foliwake/indexed-file`. Pages from rows (`pages`, `datasetPage`) wait for the planned `tabular` source plugin.
  - The policy refuses column names that look personal unless they are acknowledged. It is a warning against
    accidents: it cannot detect personal data in values.
  - The secret check compares rows with the credential values that the site configuration names (`--config`,
    `FOLIWAKE_CONFIG` or `./foliwake.config.json`, with the sites of a site store; a named configuration other
    than the folder's stops the build): with the engine's secret set, a value of 3 characters or more anywhere in
    a cell, a shorter one as a whole cell. Outside a site configuration the build has no secret check and says so;
    it never knows credentials that the configuration does not name.
  - One thread compresses: no parallel workers yet (2.3 million rows: about 55 s on a laptop). `--memory` bounds
    what the sort buffer allocates (row bytes and 28 bytes of numbers a row); a growing buffer and the sort hold a
    short-lived copy. Merging adds, per run (at most 64), a 64 KiB read buffer, the bytes of one unfinished entry
    and one parsed entry; the writer holds one block and one leaf page. JavaScript's heap may grow past these
    until it collects (`--max-old-space-size` caps it).
  - The parsers hold one input record (at most 16 MiB) and may use many times its size in memory while they read
    it; `--memory` does not bound them.
  - Normalized values are checked for credentials after their text has been checked (which serializes them once,
    bounded by the field size), and before the row's payload is made.
  - The new file is staged in a private folder next to `--out` and moved there only after the whole check; an
    interrupted build (Ctrl-C, SIGTERM) removes its scratch, a killed one (SIGKILL) may leave private
    `.<name>.staging-*` and work folders, which no build reads again.
- Git text with Drive images (`git-markdown` with `driveImages`, not accepted yet; see
  [connect a Git repository](https://docs.foliwake.org/guide/connect-git#images-from-a-google-drive-folder)):
  - A change in the Drive art folder alone starts no sync (no Git push, no Drive notification is watched): run
    `foliwake source sync` or **Update this source**, or schedule syncs.
  - Every sync lists each Drive folder on the way to a referenced picture (one request per folder and page of 1,000
    files), even when nothing changed; only the downloads are saved.
  - A picture without Drive's `sha256Checksum` (verified by MD5) has no fingerprint: its page is read and the
    picture downloaded in every sync.
  - Files committed to Git below the prefix are ignored with a warning, but the engine still downloads them (the
    Git acquisition has no path exclusion).
  - The Drive files each page used are recorded in the snapshot (`observed.drive_art_<n>` in the snapshot
    manifest); no `foliwake` command shows them yet.
  - `foliwake art pull` needs the source in a local project configuration and its credential variables set in the
    shell; it copies the whole folder (no per-lesson selection) and downloads one picture at a time. It checks a
    local file again right before replacing it, but a save in the instant between that check and the replacement
    can still be overwritten.
  - Art keys (`art:<key>`): the shared library (`art-library.json` in the Drive art folder) is downloaded in every
    sync, and an entry without `sha256` and `type` costs one Drive request per variant and sync. Before a picture is
    downloaded, its folder chain up to the art folder is checked: one more request for a pinned entry and one per
    folder that the sync did not list (cached per sync); a sync that downloads nothing checks nothing. Locally, a page
    gets its country's variant only when its `country` field is known (front matter or local mappings), else the
    default. Markdown editors cannot show `art:` images yet: some Markdown editors resolve only relative paths; it would need
    to read the same rule (`_art/<country>/<key>.<ext>`, else `_art/default/…`, from the folder that holds `_art/`,
    the country from the front matter or a configured default) and the files `foliwake art pull` writes. Pages that
    are not rendered (`renderPages`) do not list their art keys in `images`.
  - Checked with a fake Google Drive only. Against the real Drive it ran once, read-only, on a sandbox folder that
    holds no picture: sign-in and the folder listing worked; a real picture download is not checked yet.
- The Google Drive Markdown connector does not follow Drive shortcuts, and its page identity setting cannot be
  changed after the source is created. See [connect a Google Drive folder](https://docs.foliwake.org/guide/connect-google-drive).
- Google Docs documents in a Drive folder are read only with `docs: read` (default `skip`: skipped with a warning)
  and `identity: file-id`. A document is one page with one tab (a second tab is an error); one document per
  language (`ru`, `en`, `ka`), no language tabs. A document and a Markdown file with the same name in one folder
  are an error of both pages: the sync is refused until one of them is moved. A document's fingerprint is its
  Drive version: a change to the site's block definitions reaches an unchanged document only with a full sync.
  Pending suggestions are not published, comments are not read. Every image of a document that is read is
  downloaded again, four at a time: Google gives an inserted image no fingerprint to compare, and
  an image on `docs.google.com` costs two requests (a redirect to `*.googleusercontent.com`). On the dev server one
  lesson with about 14 images took about 9 s to read while its images were downloaded one by one.
- A scoped sync (`sources.sync` with `scope.items` or `scope.pages`, fast preview) reads the named
  items, but the connector still lists the whole source to find them: Drive and Docs list the folder tree as a full
  sync does, so a scoped sync saves the reads of unchanged pages, not the listing. Every other item is kept by its
  unchanged content fingerprint or read; a source without fingerprints (`cli-push`, a first sync) reads everything.
  A page that is new upstream is not in any selected snapshot, so `scope.pages` refuses it: sync its whole source.
  `foliwake source sync` has no `--items` or `--pages` flag until the `@foliwake/cli` package adds them; pass the
  scope with `--input '{"site":"…","target":{"source":"…"},"scope":{"pages":["…"]}}'`.
- Images inserted in a Google Docs document are downloaded only from Google's image hosts over https without a
  port: `*.googleusercontent.com` and exactly `docs.google.com`. An image on `docs.google.com` must come back as an
  image (a sign-in or other page is refused with `SOURCE_FORBIDDEN`: share the document or its folder with the
  source's account), and its only redirect that is followed is one to `*.googleusercontent.com`. An image on any
  other host is refused (`SOURCE_UNSUPPORTED`); the refusal names the host and the first folder of the path so the
  host can be reviewed and added. The `docs.google.com` path is checked only with test fixtures, not yet in a real
  sync.
- Block tables in Google Docs (`block | <name> [word]`, then `<field label> | <value>` rows): fields hold text, bold,
  italic, code and pictures inside text (not in a heading field or a code field), no links. `page` and `section`
  table values are plain text (formatting is dropped). A quote is an indented paragraph, so a paragraph indented only
  for looks becomes a quote. A link to the site's own host becomes a root path, but a page whose document did not
  change keeps the links it was read with until a full sync (the hosts are not part of a document's fingerprint); a
  link to another lesson's document is published as its Google Docs address (not rewritten to the lesson's page
  path); table cells hold one line each (cell alignment is not read);
  every Heading 2 is a slide; a slide's ID is a typed `{#id}`, else a stored named range (`fw1:slide:…`, read but
  no longer written), else the slug of its heading text; an answer's is a typed `{#id}`, else `fw1:opt:…`, else its
  label (`idValues`) or place (`a1`);
  horizontal lines are dropped. There is no sidebar to insert blocks: copy a table from another slide. The
  standalone Google Docs connector (an explicit page list) still writes no blocks and stays refused on a site
  with `authoring: blocks-v3`.
- Variant labels: a Google Docs caption may name a variant by its label
  (`Question (greenhouse lamps)`), but Markdown takes the variant's name only (`:::question lamps`), and
  `drive to-docs` still writes the name in the captions it makes. A `variantIds` mismatch is a warning, not an
  error: the page publishes and the site decides what it shows (the lessons site, a plain list).
- Sidekick edit links: a caption with a link to `https://sidekick.foliwake.org/edit` (that
  host on the default port and that path, https only), over the whole caption or part of it, is read as its text
  with the link ignored and a trailing «✎» dropped; the link text is caption text (only the «✎» goes). Nothing is
  served at that address, the Sidekick extension catches the click. `drive to-docs` does not write these links, and
  a document it rewrites loses them until Sidekick adds them again. Only a block's caption reads it so (in the older
  two-column table, the name cell); a link to that address anywhere else is handled like any other link (a block
  field still takes no links).
- Slide IDs from heading text (slugs): `drive strip-ids` models Google's handling of its requests
  locally (one batchUpdate that deletes text, inserts ` {#id}` and deletes columns, from the end backwards; a merged
  row of a block form assumed to shrink by one column). One real document (a question prompt
  with a bold word in a merged cell) changed although that model said it would not; the exact change is not known
  yet. Since then `--apply` runs the requests on a Drive copy first and writes nothing when the copy differs.
  The cause, seen on such a copy: deleting a form's ID column makes Google drop bold and italic (true or false)
  from the runs of the merged cells it moves (colour and size stay). The batch now puts back the styles that are on
  (bold, italic, underline, strikethrough, small caps, baseline, link, font) right after each table's column
  requests; other fields Google might drop are not known yet. Deleting the column also re-creates an inline image
  of a moved merged cell as a new object (watering_dark), so a form that holds an image keeps its
  ID column, emptied and narrowed to 6 pt (the answer column widened by as much): it shows nothing, but the table
  keeps three columns.
  It sees links of a page to its own old slide IDs, not links from other pages or the app (`…/lesson#intro`): the
  ledger's old → new list is what to fix them with. `drive to-docs` types an answer's `{#id}` only when its text or
  place would not give it; the lessons site's `question` has `idValues` only for its lamps, so direction answers
  keep a typed ID until it has them too. Editing a heading changes its slide's ID, and nothing reports it yet: a preview warning "slide ID changed from X to Y" against the published version is planned (it needs
  the published page in the sync/preview diagnostics, which are being reworked). The transliteration covers Russian,
  Ukrainian and Belarusian Cyrillic and Georgian; other non-Latin scripts (Greek, Armenian, …) are left out of the
  slug, so a heading only in such a script gets `slide`, `slide-2`, …: such lessons need a typed `{#id}` for stable
  links.
- Stored (invisible) slide and answer IDs: checked only with fixtures in the shape of the Docs
  API, not yet on real documents. Not yet tried: what undo, "Make a copy", suggestions, a fully retyped paragraph, a
  deleted or duplicated table row and a document imported from Word do to named ranges, and whether the indexes
  `drive to-docs` computes for its local check match Google's. Copying or cutting and pasting a slide or answer drops
  its stored ID (the copy gets the slug of its heading, or its label or place). An answer about directions whose text is
  not one of the block's labels gets its place (`a3`), so its arrow is not drawn: there is no error for it until
  authors pick directions in a form (planned: a Docs add-on). The lessons site's `question` definition has
  `idValues` only for the lamps of `lamps`, none for directions yet. `drive stamp-ids` assumes Google shrinks the merged rows of a block form when it deletes its ID
  column (a refusal leaves the empty column); the ID column of a block form without answers stays (it is merged,
  so it shows nothing). A slide added by hand gets the slug of its heading.
- `foliwake drive check` checks one Google Docs document as a sync's reader would, but locally: the source's
  credentials are unknown (a credential in the text is not detected), images are stand-in bytes unless `--images`,
  the page is compiled alone (links to other pages are not resolved against the site, path conflicts
  and ownership are not checked), and the source's rule
  values apply only with `--mappings` and `--source-path`. It prints these as "not checked". `--doc` needs the
  owner's OAuth client and a browser consent (`drive.file`); agents can pass a saved `documents.get` JSON with
  `--input`. Listing parity with sync is incomplete: ignore rules and the subfolder-prefixed path limit can be
  judged differently, the 32-folder depth limit is not checked, and without `--source-path` a title containing
  `/` is read as folders.
- `foliwake drive to-docs` moves one lesson, or with `--tree` every page of one language into a new folder tree,
  from the local Drive for desktop folder, and needs your own
  OAuth client ("Desktop app", scope `drive.file`) to upload. Its check is exact (same body, title and
  description), but what Google's Word import keeps (styles, alt text, image bytes) is checked only when the real
  document is read back: a re-encoded image is a difference. Word files carry PNG, JPEG and GIF images only;
  `id`, `path`, `template` or `authoring` in front matter, code blocks, HTML, a list inside a quote, two quotes in a
  row, table column alignment and a `---` that starts no slide keep a page in Markdown. A loose list (blank lines
  between its items) becomes a tight one, so its page differs. A link to a page of the site needs `--site-url`.
  The check accepts two differences as notes: a heading whose ID differs (a slide's ID is the slug of its
  heading text in Google Docs; a link to the old ID is still a difference), and a line
  break inside a paragraph that becomes a space (the same text in a browser, other HTML). There is no template document generated from the site's blocks yet. `--tree` moves pages into a new
  tree only (new Drive files, so new page IDs); pointing an existing source at the new folder is refused
  (`SOURCE_BINDING_CHANGED`), so the new tree is a second source under a path prefix (`--path-prefix /v2`) beside
  the old one; there is no rebind that keeps the old page IDs and history at the old addresses. `source add` has no
  flag for `"docs": "read"`: it is set with `site set` after the source is added. A long upload asks for consent
  again after 50 minutes (no stored token).
- In `foliwake server`, the Drupal editor integration reads `/data/foliwake.connections.json` when the server
  starts: a changed file, or a new site it names, needs a restart. It does not follow the site store, and the
  connections are not managed from the dashboard or the CLI.
- A new source's `operator` settings (a Drupal on a private host: `operator.allowPrivateHosts`) are accepted from
  the installation's owner in `sources.probe` and `sources.add` (an organisation admin's are refused,
  `OPERATOR_ONLY`). On the command line that is `source add --allow-private-host`.
- (demo) The source `site create` makes for the project's `content/` owns the whole site (`/`):
  another source can be added only after narrowing it (`site set sources.0.owns '["=/"]'`).
- Block definitions cannot use the field kinds `items`, `content` and `link` yet (`Unknown field type`). Only
  their HTML is defined and accepted by the sanitizer
  ([content components §4.7](contracts/content-components.md)).
  The block kit already reads them (`@foliwake/block-kit` 0.19.0, the engine's `site-kit/`).

## Publishing

- A second fence of a reference counts up in `fences`, so that its token is a new one also where tokens come from the
  content. An older engine that fences the same reference keeps the count as it is. So this holds only while every
  engine that writes to the site has it.
- `channels.changes` with `detail` tells how the preview differs from live, page by page: pictures and files a page
  would lose, moves, pages only on live, and what a publication does about code. `foliwake release diff` (`@foliwake/cli` 0.27.0
  or newer) shows it; no screen does yet.
  It does not compare texts (the dashboard's page drawer does), nor list the changed files of the code. Pictures of a
  source have no names in a release, so for these it tells only whether the lists of stored files differ: a picture
  shown twice and now once is not noticed there, while a picture of Media is counted by its places. It compares the
  current preview with live, not a branch and not any two releases.
- A server fetches the commit CI names only over HTTPS, with a read token stored as `<SITE>__CODE_TOKEN`; SSH deploy
  keys are not supported. `credential list` does not show these tokens.
- On a site with a repository, `code deploy`, `code prepare` and `branch update` release only a commit on the allowed
  branch (`code.deployBranch`, or the preview's branch and `<code.buildPrefix><branch>`), named by its SHA (full or
  short) or as that branch itself; tags, other branch names and forms such as `HEAD` or `<sha>~1` are refused. The
  server asks the repository for that branch's tip on every such request, also when its checkout has the commit, so
  the repository must be reachable. `code deploy` itself still needs the full SHA.
- A site created without `--repository` gets its repository later from the installation's owner
  (`site set code.repository <url>`; `code` is the installation's field, an organisation admin cannot set it):
  the server checkout's `origin` then follows, and `code deploy --rev` adds a missing `origin` before it fetches.
  An `origin` that names another repository is never replaced (`CODE_REPOSITORY_MISMATCH`).
- (demo) A site default dialect (`site.yaml` `authoring: blocks-v3`) applies to the pages of
  every source, and a site with a Drupal or Google Docs source refuses it: every code prepare fails with
  `CODE_RELEASE_INVALID` until the key is removed and the pages name their dialect in their front matter.
  `create-foliwake` 0.8.0 wrote that default; 0.9.0 and later do not (their pages name `authoring: blocks-v3`).
  `foliwake preview` and `operation get` now give the reason (`The pushed code could not be prepared: …`).
- A creation of a site that stopped (site code that release 1 refuses, a refused bundle, a refused store, a
  killed server) is asked for again with the same request: same ID, organisation and repository. It goes on from
  what is there. The site stays registered, with its state folder, and is listed with
  `binding unreadable: STORE_MISSING` until the creation succeeds or the site is deleted. A request for that ID
  with another repository or organisation is refused (`SITE_EXISTS`): delete the site first. A creation whose
  server process is gone is settled by the next request itself; one that still runs answers
  `SITE_CREATION_BUSY`. A site whose release 1 is live is never undone or made again (`SITE_EXISTS`), also when
  the answer of its creation was lost: link the folder to the site.
  - A site whose creation failed on an older engine (up to commit `a2aebc55`) cannot go on: its state has no binding
    and cannot be told from another installation's (`SITE_STATE_CONFLICT`). Run `foliwake site delete`, then
    create it again.
  - A failed attempt removes a bucket only when these attempts made it and its binding (`site.json`) is still
    the one this site's state wrote; in a bucket of the operator it removes only that binding, and in a storage
    folder not even that. Anything else stays: a bucket bound by another installation, and a bucket that an
    attempt made and a killed server did not bind. The next attempt uses what it finds.
  - A creation that brings code binds the bucket when it takes it, before the checkout. A site created without
    code is bound by its first release, as before.
  - Two installations that name the same storage and bucket for a site never remove each other's bucket, but
    both may write a first release into it. Give each installation its own storage or bucket names.
- A site created without code (`site create --no-code`) gets release 1 from its first `foliwake preview` in the linked
  folder, or from the first `code prepare`; the help of `--no-code` names only the second.
  - When the server stops after release 1 and before the preview, the code is live and the preview is not built:
    `operation recover` says so (`PREVIEW_INTERRUPTED`), and the next preview goes on from release 1.
  - A new site is bound to its storage when its first code is prepared, also when that code is refused. Until then
    there is nothing to recover from: when the server stops during a push or a first preview of such a site,
    `operation recover` ends with `SITE_NOT_ADOPTED`. After a stopped push, new pushes are refused (`PUSH_BUSY`) as
    well, until `code prepare` on the server has bound the site and recovery has run. Without code on the server, make
    a new site. Once the site is bound, recovery runs, also without a release. A first preview without code that the
    server stopped before the site was bound is then told as `NOT_STARTED`, not as `SITE_NO_RELEASE`: nothing was
    recorded of why it was refused. Preview again.
  - Until release 1 no reference kind is known: a link such as `[text](go:home)` is a warning in the first push, and
    the preview checks it with the code. Kinds named `data` or `file` do not pass that push.
- Everything that uses the server's checkout of a site takes turns: a preview that brings code, `code prepare`,
  `code deploy`, branch previews (`branch update`) and the server's own cleaning. A deploy waits up to 10 minutes for
  its turn, the others 2 minutes, and are then refused (`CHECKOUT_BUSY`): run them again. The lock is a small hidden
  file beside the checkout's folder (`.<folder>.checkout.lock`); beside a folder whose parent cannot be written it is in
  the site's state folder. Two users of one folder do not wait for each other when they take different locks: two sites
  that share such a folder, or, also for one site, a host and a container of which only one may write the parent. A
  lock that another system user made may be closed to you; the request then fails.
  - A request whose site got another code folder, repository, `code.deployBranch` or `code.buildPrefix` in its settings
    while it waited is refused (`CODE_SETTINGS_CHANGED`): start it again. A new repository address
    reaches the checkout's `origin` after the same wait of at most 2 minutes; when the checkout is busy for longer, the
    server's log says so and `origin` stays: set the repository back and again.
- An address of a code repository with a password, a query, a fragment, a backslash or a space inside is refused
  (`CODE_REPOSITORY_INVALID`, for a fetch `CODE_FETCH_UNAVAILABLE`), in every form. Git's own variables (`GIT_*`) around
  the server or a command do not reach the Git commands that work on a site's checkout.
- The checkout remembers the last 20 branch tips it fetched, so a fetch brings only what is new, and
  `foliwake server` cleans it (`git gc`) when it has more than five packs: it looks 5 minutes after its start and then
  every hour, and the log says what a cleaning gave (`[code] site …: its Git checkout was cleaned, …`).
  - What nothing refers to any more goes with a cleaning once it is older than Git's `gc.pruneExpire` (two weeks), by
    the age of the file it was stored in, not from the day it lost its last reference. There is no date by which it is
    gone: a checkout with few packs is not cleaned.
  - A cleaning has at most a minute. One that was stopped loses no code, but may leave temporary files or part of its
    work. The next one goes on after a day, when there are still more than five packs, and removes temporary files
    older than an hour; with fewer packs they stay. None of these numbers has a setting; `git config gc.auto 0` in the checkout turns its cleaning off.
  - Only checkouts in the data folder of `foliwake server` are cleaned, and only of sites with a repository. One at any
    other place may be a person's own: the Git commands its owner runs clean it. `foliwake admin` cleans none.
  - A preview that brings code replaces the checkout, so the next fetch after it brings the whole branch once more.
- A checkout that is missing is made again from the site's repository by the next `code deploy`, `code prepare --rev` or
  `branch update`. One that is damaged is not repaired: delete its folder (`sites/<site>/frontend` in the data folder)
  and deploy again. `code prepare` without `--rev` needs a commit in the checkout and is refused on a new one. A site
  without a repository has its code history only where its author keeps it.
- In a folder linked to a site, `foliwake page check` checks the site's pages on the server; with `--content <dir>` it
  checks local files. A local check shows page paths in its messages; a check over HTTP still shows `<path>`.
  `foliwake dev` serves `<path>.plain.html` like preview and live (no headers of a release: it has none).
  It sends no `X-Page-Id` or `Content-Language` on a page or a plain body either: an app that checks a page's
  identity needs a preview or live origin.
- CI keys (`account keys create`) are managed from the CLI against a server (`--server`), not in the dashboard, and
  not with `foliwake` inside the container. A key expires 365 days after it is made (at most 730 days with
  `expiresInDays`); `@foliwake/cli` 0.33.0 has no `--expires-in` flag and its plain `account keys list` does not show the
  expiry (`--json` does). A key made before keys had an expiry has none and works until it is revoked: rotate it
  ([CI key expiry and rotation](https://docs.foliwake.org/guide/docker-installation#ci-key-expiry-and-rotation)). There is no single rotate
  command: make the new key, update the CI secret, then revoke the old key.

- A site has one preview. While new code waits there, a preview of a few pages is built on that new code and keeps it
  waiting ([while new code waits](https://docs.foliwake.org/guide/code-rollout#while-new-code-waits)): those pages cannot be previewed on the
  code that is live, and publishing them before the code is released builds them on the live code, not as previewed.
- A preview of one page (fast preview) still makes about 23 store requests, whatever the size of
  the site (the published-pages ledger alone reads 10 objects), and it reads every page's front matter to check
  paths and links (about 0.2 s of CPU for 230 simple pages; about 3.9 s on the dev server for its 461 lesson pages).
  Measured locally with 60 ms per store request: 1.3 s for one page of 230 unpublished pages, 1.6 s for one page of
  230 live pages (3.7 s and 481 requests before copies of live were trusted). A preview whose base
  was committed by another server or a restored state database still checks every object it keeps or copies from
  live, one request each. Publishing still compiles the page again instead of copying the previewed objects.
- Pages learns about a preview, a push or a sync made elsewhere (the CLI, another admin) at its next check, at most a
  minute later while the tab is visible, or at **Check now**; until then its steps and its result show the earlier
  state. «N pages waiting» counts the edits of sources that can be checked, the pages a sync already fetched and the
  pages whose data changed; the edits of a local folder, or of a project not pushed yet, are only known when the
  preview is updated. On a site with very many such pages, or a slow bucket, the time of the request may end before
  their records are read: step 1 then says that it could not be told whether data changed, and **Update preview**
  stays possible. A file replaced in Media while Pages stays open is counted at **Check now**, or when Pages is opened again.
- The check for waiting edits (`foliwake source pending`, the Pages screen) names a changed table of a collection only
  for a Git source; a changed table file or Sheet in Google Drive is not counted: update the source to take it in. A Git
  page whose data file has a companion record is counted as unknown after every commit, and so is every page of a Git
  source whose last snapshot has no recorded fingerprints (made by an older version), until its next sync.
- «Update this page» (fast preview) is on each page row of the Pages table and the tree view, and
  in the page drawer. It syncs the page's own source for that page, then previews that page; a page that is new
  upstream is in no selected snapshot yet, so it is found only by updating the whole preview. Core has no single
  operation for it: a client calls `sources.sync` with `scope.pages`, then `channels.preview` with the same `pages`
  (two operations); the engine's `foliwake preview <page-id>… --sync` does both, with the source credentials of its
  environment as the dashboard does. It is far from the 3 s goal on the dev server: one lesson
  document of the 227 in its Docs folder took 52 s from the CLI (about 40 s from the dashboard). Besides the image
  downloads and the copies of live (both reduced since), the scoped sync listed the whole Drive folder (3.4 s) and
  copied every other document of the snapshot (3.2 s); both are gone now (documents found by file ID,
  snapshots linked). Measured on the dev server after that: 34 s, of which the sync 19 s (the
  document and its images 4.9 s, retained documents 2.7 s, every page of the source compiled 4.9 s) and the preview
  15 s (every page of both sources scanned twice, 4.3 s each; the store's capabilities probed again 1.4 s). Since
  the page cache (state directory `cache/pages`, entries swept after 14 days unused), a page whose bytes, path
  mapping, images and compile code are unchanged is not parsed or compiled again: only changed pages are, while the
  site checks (duplicate IDs and paths, link targets) still cover every page; not yet measured on the dev server.
  An engine run without a build id (from sources) uses no cache. Still open: the ledger read twice in a sync
  (1.3 s). Retained documents are still read and checked for credentials, but their image references come from
  the page cache by the document's digest instead of a parse each. A new CLI process no longer probes
  the store when a success of the same store configuration was recorded in the state directory within
  `FOLIWAKE_CAPABILITY_CACHE_TTL_MS` (default 10 minutes, at most 1 hour); a longer lifetime is not decided.
- A sync of named Google Docs documents (`docs: read`, file-ID identity, as «Update this page»
  and `preview <page-id> --sync` do) finds them by file ID and does not list the Drive folder. Every other page is
  kept as the selected snapshot has it, not verified for live: publishing such a page syncs it by ID first. Until
  the next sync without a scope (the dashboard's Sync, `source sync`) lists the folder, such a sync does not see new
  documents, two items with one name in a folder, a document and a Markdown file that claim one page file, or a
  renamed folder above a kept page. Naming a Markdown file still lists the whole folder. Drive's `changes.list` feed
  (listing only what changed since the last sync) is not used yet: every sync without a scope lists the folder.
- The private folders of operations in a site's state (`<state>/tmp`) are removed by their operation. After a crash the
  next operation that makes one there removes them, once the lock of the process that made them is gone (a file
  `<folder>.owner` beside each), never by age. A folder without that file stays until somebody removes it: one that an
  earlier version left, or one of a process that stopped in the moment it made it. The lock is a file lock: processes
  on different computers that share the state folder over a network rely on its file locks, as the state database
  does. A symbolic link to a snapshot in such a folder is removed as the link it is: the snapshot stays.
- The copy of a project folder for one operation (`content-snapshot-…` in the system's folder for temporary files) is
  removed by its operation and by nobody else: that folder is shared with other programs, so Foliwake removes nothing
  there that a stopped process left. The system cleans it, or somebody does.
- A project folder that changes while it is copied: a file or folder in it that became a symbolic link meanwhile stops
  the operation (`SOURCE_FOLDER_MISSING`), and one that is saved meanwhile is copied as it was when it was opened. A
  folder is read through its opening (`/proc/self/fd/…` on Linux, `/.vol/…` on macOS), so a folder above that is
  replaced meanwhile leads nowhere else. Where the system has no such name (another system, Linux without `/proc`,
  a volume of macOS without `/.vol`, as some network and FAT volumes), the folder is read by its path: a link in the
  place of a file or folder is still refused, a folder above it that is replaced by a link at that moment is
  followed. Whether the system has the name is asked once for a copy, at its root, and once for each further volume
  below it; after a yes, a folder whose own name fails has changed and stops the operation (`ESTALE`), as a folder
  that was removed after it was opened does on macOS. A hard link to a file outside the folder cannot be told from a
  file and is copied.
- A content folder is read 100 folders deep. A deeper one stops the operation (`ENAMETOOLONG`): each folder on the
  way down is one open file.
- Source snapshots are hard links to read-only, content-addressed objects in the site's state
  folder (`objects/sha256/…`): a sync keeps unchanged files as links. This needs one file system: across file systems
  the files are copied as before. Snapshots taken before this change are linked as later syncs keep their files.
- A preview or publication reads the selected snapshots where they are. Its private folder in `<state>/tmp` holds one
  symbolic link for each synced source, to the files of its snapshot, beside the copies of project folders; the
  content of a site with several sources is put together there once for each operation. No file of a snapshot is
  linked, copied or removed for it. What follows from that:
    - Nothing but the rules of the cleaning below keeps a snapshot while it is read. They hold it for as long as an
      operation runs: the selected one stays, one that a preview or publication names stays until that operation has
      finished, and every other one for at least a week after another was selected.
    - The pages are taken from the list of files in the snapshot's manifest, and a page that did not change is known
      by the digest the manifest has for it: its file is not opened. A chosen page is always read and compiled from its
      file. So a file of a snapshot that somebody changed or removed by hand is noticed only for the pages an operation
      builds, where before every file was linked first. Nothing in the engine writes into a snapshot.
    - Nothing repairs such a file by itself, and there is no forced sync. A sync with nothing new keeps the selected
      snapshot. A removed file is read again by the next sync that finds any change. A file written over in place is
      its stored object (`objects/sha256/…`, one file under two names), and a sync keeps a file by its digest without
      hashing it again: every later snapshot has the damaged bytes, until that very page changes upstream; changed
      back, the old damaged snapshot is selected again. What repaired it when tried (one source, one laptop):
      `sources/<source>` and `objects` of the site's state removed, then a sync; with the objects kept the damage
      came back.
    - The page cache keeps a result only under the digest of the bytes it was made from. When a file of a snapshot is
      parsed, its bytes are hashed; if they are not those of the manifest, the page is built from what is there, one
      line in the log of the server names the file (`[content] <file>: this file of a synced source was changed by
      hand on the server …`), and nothing of it is kept. A page that is already in the cache under the manifest's
      digest is not opened, so its damage is not seen until it is built.
    - For each page that did not change, one small file of the page cache is still opened (two on a site with several
      sources, which are read twice: for the check of their owners and by the publisher). The first preview and the
      first publication after new code or a new engine find nothing in the cache and read every page once.
    - The engine follows only the links it made itself in its own private folder. A symbolic link in content is still
      left out of a copy and refused as a file outside the content folder.
    - The read-only commands (`foliwake dev`, `page check`, `page changes`) of a site with several sources still get a
      hard link for each file of a snapshot: they list the folders themselves. With one synced source they read the
      snapshot's folder directly, as before.
  After a sync that selected a new snapshot, the old ones of that source are removed, unless one of these holds: it is
  selected; an operation that has not finished may need it; the newest preview was built from it; it is among the last
  3 used; it was used in the last 30 days. The [site setting `snapshots`](https://docs.foliwake.org/guide/configuration-storage#snapshots)
  changes the two numbers. Then the objects no snapshot links go. The files of a source that was removed for good go
  a week after its removal, whatever the setting says, also `"forever"`. A paused source has no syncs, so only
  `foliwake source gc --apply` cleans it; without `--apply` that command shows, for every source, what would go, and
  how many bytes each reason keeps.
- The source files of old versions are kept on the server for that limited time only, also those of pages that are
  live. Live pages, history and rollback come from the object store and do not need them. There is no command to get
  the source files of an old version back: keep them in Git or in the document itself, or set `keepDays` to
  `"forever"`. A command that asks for a removed snapshot answers `SOURCE_SNAPSHOT_GONE`: sync the source, then update
  the preview. An update in the Drupal editor that stopped
  halfway and goes on later than `keepDays` may end with it too.
- The cleanup never removes the selected snapshot. When it is lost or damaged (`SOURCE_SNAPSHOT_DAMAGED`: its manifest
  is missing), restore the state folder from a backup; a sync does not always repair it.
- After the state database was restored from an older backup, it may not know which snapshot is selected. Nothing of such
  a source is removed until its next sync that brings something new; `source gc` names it.
- A `foliwake dev` that reads a synced source keeps reading the snapshot of its start. When that snapshot was replaced
  longer ago than `keepDays` and is removed, restart `dev`.
- The state database keeps the whole record of every operation, however old, with its full result, until
  somebody approves the removal of its long lists (`foliwake operation gc --site <id> --apply`). On a site with
  months of history it can reach hundreds of megabytes.
  `foliwake operation gc` shows, without changing anything, how much the lists of old syncs, previews and
  publications hold, by age, and what blocks a site: work or a storage reset that is not finished, a record that is
  missing or cannot be read, or a state folder of another site. It reads each database in one transaction, during which the server's `-wal` file can grow.
  Measured on a generated database of 500 MB, on a laptop: 2.7 s, and about 75 MB of memory above the start of the
  process. SQLite may make an empty `-wal` and a `-shm` file beside a database that nobody has open.
- An operation can say `detailsRemovedAt` (`details_removed_at` in the rows of `sites.status`): since then its long
  lists are gone, and everything else is as it was. A sync then has empty lists, with how many entries each had in
  `removedCounts`. A command line older than 0.32 does not know `removedCounts`: when a retry gets such an old sync, it
  prints "0 page(s)"; from 0.32 on it prints the counts and says since when the lists are gone.
- `foliwake operation gc --apply` removes the lists in batches of at most 20 operations and 8 MB of stored records; a
  larger record goes alone. Each batch is one transaction with its entry in the journal (`operation_cleanings`). It
  takes the state lease without waiting, holds the configuration still, and checks the setting, the approval
  (`operation_retention`) and every operation again. A site that stays busy for 30 s ends the run. A process that is
  killed leaves its row in the journal without an end; the counts in it are true. The setting in a file is held by the
  lock that the engine's own writers take; somebody who edits the file by hand does not take it, and then the next batch
  sees the change. Measured on a generated database of 200 MB, on a laptop, with another process that wrote all the
  time: 29 batches in 6 s, and a write of the other process waited 0.12 s at most.
- The server does the same by itself for sites with an approval: 10 minutes after its start and every 6 hours, one site
  after the other, with a second between two batches. Each look at a site is a process of its own
  (`operations/detail-removal/look-child.js`), for reading a large history takes seconds and would hold up every
  request; it takes memory for that time. It never waits for a busy site: the next try is after 10 to 20 minutes, then
  after twice as long each time, until the next regular look. A server that stops ends the process after its batch, or
  after 10 seconds; one that is killed with the lock leaves it, as any command does (`operation recover --break-lock`).
- The table `operation_looks` has a row per site: the last look and its time, since when the clock has gone on without a
  break, the last look without a problem, and the reason of the present one. A step back of the clock or more than 48
  hours start the period again, and seven days are needed; every batch checks that again and notes the time, or the
  break. From the third break on without a removal that is due, the log says why. The row counts only for
  the file it was written in (path and inode), and a restore removes the table. A copy that is written over the present
  file, or a snapshot of a whole disk, is not noticed.
- Each look also reads the state lock. One that a process of another host name holds is in the log, also when nothing is
  due; it is never taken away.
- A restored database has no write-ahead log, and there a long read keeps out whoever writes. The server turns the log
  on before it reads the history, without waiting, and only when nothing says that the database is another site's.
- The dashboard uses the same program for the numbers and for a decision (`/api/sites/:id/operation-details`,
  `src/admin/operation-details.ts`), each time in a process of its own: a decision does not go on in the process that
  read the numbers, but reads the site again as of the moment that was shown. It compares a hash of the setting, the
  approval, the sizes and the operations, the storage, and the path and inode of the state folder and its database;
  numbers older than an hour are refused too. "Keep everything" needs only the site, its places, its setting and its
  approval to be as they were shown, so a removal by itself that runs meanwhile does not keep it out.
- These processes take turns (`src/admin/site-turns.ts`): one at a time for a site, two for the server. Several readings
  of a site at once are one process. A removal keeps its turn until it ends. The regular look of the server, one site at
  a time, does not take part: it can run beside them, and the state lock keeps it from removing at the same time.
- Right before the approval is written, with the state lock held, the process of a decision asks the server whether the
  session still has authority over the installation. No answer within 10 seconds is a no. After that yes, the removal
  goes on also when the account loses its right: what was approved stays approved until somebody decides otherwise.
- Every answer with the numbers has a random ID, which the server's process remembers for the account and the site. It
  is good for an hour and for one decision. The first submission of that account, from a signed-in session with its CSRF
  header, uses it up before anything else is looked at, also when it is refused, for example without authority or when
  the site cannot be resolved. So a submission that is sent again, or comes after a restart or to another server, begins
  nothing. It is answered by what is known: an approval is in the site's database under that ID (`operation_decisions`,
  written with it), and the process remembers what it saw itself, until the numbers of any site are read more than a day
  after those of the ID. For everything else, as after a restart or when a backup from before the approval was restored,
  the answer is that the outcome is not known. "Nothing was done" is said only of a refusal that the process saw.
- A process of the dashboard that hangs keeps its turn until the server ends: there is no time limit for it.
- A copy made by `foliwake data backup` while a batch is written has the state lock of the cleaning. Restored on a
  computer with another host name, the site stays locked, as after any command: `foliwake operation recover
  --break-lock` frees it, and the cleaning can be run again. `foliwake docker backup` does not take such a copy.
- Each batch knows the operations that were read before. When nobody else has written since, that is all it needs;
  otherwise SQLite compares every row with what is known of it, and only rows that differ are read. That takes longer
  the longer the history is. Measured with 100,000 finished operations and 50,000 links between them, on a laptop: a
  batch holds the database for about 10 ms when nobody else writes, and for about 0.1 s when somebody writes right
  before it; on a busy computer it was 0.24 s once. The engine's other writers wait 5 s for their turn.
  With small records a batch has 20 operations, so such a history takes some ten minutes; the
  command can be stopped and run again.

- The files of the sitemap that `sitemap` in `site.yaml` asks for are built whole for every live release. Measured on
  an M-series Mac, without storage: 30 ms for 20,000 pages (5 parts, 1.2 MiB), 0.13 s for 100,000 (25 parts, 5.9 MiB,
  some 76 MiB of memory for the time of the build), 0.2 s with addresses of 200 characters (23.5 MiB, 120 MiB of
  memory). Rules cost more than pages: with 100,000 pages, 20 `deny` rules that match nothing take 0.5 s and 200 take
  3.7 s. A build that starts from the last manifest was left out: it would save this time only.
- What live has of these files is not sent again. Each file is still looked at in the store twice for every release, one
  request each: once so that one that is gone is stored again, and once right before the reference of live is written.
- `release diff` says when the address of the sitemap goes, not which pages come into it or leave it; a preview has the
  two numbers. The storage graph does not draw its files. `foliwake dev` serves none.

### Author view (`/_foliwake/view/<document>`)

- Only Google Docs documents of `google-drive-markdown` sources with `"docs": "read"` can be viewed. Markdown files of
  a Drive folder, the `google-docs` and `git-markdown` plugins and Drupal have no single-item read yet
  (`VIEW_UNSUPPORTED`).
- A view is compiled with the live code only: there is no `?code=cd_…` for prepared code, and branch hosts
  (`<name>.<site>.<preview domain>` and `<branch>--<site>.<domain>`) do not serve views: branch code runs there, and a
  view reads the source as the visiting author.
- A view checks the page alone. Links to other pages, page paths taken by other pages (`CONTENT_PATH_DUPLICATE`) and
  image sizes and types are not checked (preview checks them); images are shown at the size the document gives, or a
  default size, and every image name in a view ends in `.png` whatever its type.
- Renderings and image links are kept in the memory of the server process only (a view for 20 minutes, an image link
  for 25): after a restart, or once a link has expired, the page is read again on reload. Two server processes do not
  share them.
- A kept rendering is reused only while the document's Google Docs `revisionId` and its Drive version are the ones it
  was read at, so an edit shows on the next reload. That check is two Google requests on every reload (the Drive
  metadata and the `revisionId`), one more than a Drive version check alone. Google may give a new `revisionId`
  without an edit (it is per reader and valid for about a day), and Drive moves its version minutes after an edit;
  either only costs one more full read. The `revision` a view names (`version:N`, also in its `foliwake:view` meta
  tag) is Drive's version, which lags behind edits by minutes.
- Google gives the `revisionId` only to a reader with edit access to the document. When the source's Google account
  can only read it, no rendering is reused: every reload reads the document in full (never a stale page, but slower).
- A reload that arrives while a view of the same document is still being read gets that read's answer, even with
  `?fresh`; an edit made during that read shows on the reload after it.
- Every view opens a new plugin session, so it asks Google for an access token each time (one request more than
  needed). A folder renamed in Drive keeps its old name in views for up to 5 minutes.

### Author extension API (`authors.locate`, `authors.previewPage`)

- `authors.locate` finds a document only in the selected snapshots: a document no sync has read yet (a new one in
  the folder) is not found until its source is synced. Whether the document changed upstream since the last sync is
  checked only for `google-drive-markdown` sources (one Drive request, at most 2 s, `sourceChecked`); for other
  sources `differs: source` compares the last sync with the preview, and `sources.pending` does the upstream check.
  A document moved out of the source folder still answers from Drive until the next sync.
- A page's `preview` and `live` state is the channel's current head that holds the page, not the release that last
  wrote the page, and there is no `by` (who wrote it).
- Problems are the codes the page's preview records (blocks shown as problem boxes), not the full diagnostics of the
  last preview; those are in the result of the preview operation.
- `authors.locate` reads every site the grant covers, one after another; a site whose state or store cannot be read
  is left out of the answer (the server logs it). Branch hosts (`<branch>--<site>…`) are not recognised.
- `authors.previewPage` does not link its sync to the operation: if the server stops during the sync, recovery says
  `NOT_STARTED` (preview and live unchanged) although the source's selection may have moved on.
- The key class follows the client name the sign-in asked with (`foliwake-extension`); it shortens the key's life and
  narrows its procedures, and is no proof of which program holds the key.
- The size gate refuses a release whose site release or content release record is over 12 MiB
  (`RELEASE_RECORD_TOO_LARGE`, about 18,800 pages), always: a site's first release under the gate gets no warning
  instead (a warning is intentionally not built). The budget is not a site setting yet, so a site
  served only by Docker origins cannot raise it, and there is no early warning at 80% of the budget.
- What a server process holds of release records is bounded cache by cache, by an estimate: 1.75 times the bytes of
  their JSON (`record-memory.ts` of `packages/versioned-repository`; measured at 1.6 to 1.73). 64 MiB each for the
  records of an origin and its query indexes, the history of a site, the review pages, the author views and their
  reference tables; 256 MiB for the dashboard of all sites; 128 MiB of parsed records and 64 MiB of bytes for each
  running publication. The sum is not bounded, and what does not fit is read again.
- Not bounded: release records that are being read at the same moment, different ones, and on most paths the same one
  asked for by many callers at once (the history, the review pages, the comparison of releases, author views). Only an
  origin reads a record once for all who wait. A site of 20,000 pages has a content release near the limit of 12 MiB:
  about 52 MiB of memory while it is parsed and 21 MiB after. Ten such reads at once take about 520 MiB, and one search
  of an origin for an old file reads eight versions at a time, about 420 MiB. Many visitors who ask for versions of a
  large site that are not in a cache can exhaust a small server.
- Not bounded on a server: the files a live history has listed, the declared files of its code releases, and the site
  release records of the history pages. They grow with the number of publications. Verified code releases are bounded
  by number (64) and not by bytes, and used again for ten minutes.
- Every preview and publication, also of one page, copies the content of the working folders, reads every page file and
  removes the copy. On one laptop (APFS), 5,000 pages with 10,000 pictures in two sources: opening the content 4 to 5
  seconds, nearly all of it the file system's work on 15,000 files, a preview of one page 6 seconds. It grows with the
  number of files; what did not change is copied and read again.
- Synced sources are not copied or linked for a preview or publication (above: it reads the snapshots where they
  are). The same 5,000 pages with 10,000 pictures from the snapshot of one source: a preview of one page 1.0 second
  where it took 7.2, with two sources 1.5 where it took 8.2; the first preview after new code or a new engine, which
  reads every page, 3.6 and 4.3 seconds where it took 9.6 and 10.5 (one laptop, APFS, store in memory;
  `node tools/large-site/measure.mjs --pages 5000 --sources single` or `synced`). What still grows with the site
  there: the manifest of each snapshot is read and checked whole (about 0.3 s), one cache file is opened for each page
  (about 0.1 ms each, twice with several sources), and the release record is read and written whole.

## Delivery

- [Redirects](https://docs.foliwake.org/guide/redirects) use up to 32 CSV files or Sheet tabs. The combined limit
  per site across languages is 100,000 rows including up to 1,000 prefix rules, and 24 MiB compiled.
  A CSV and its projected table each have a 20 MiB limit. A three-column Sheet tab has room for 33,332
  data rows plus its header. Four tabs of 25,000 suffice with unused grid rows trimmed.
  Targets are local pages or 410.
  Assets and engine routes are reserved. Regular expressions and automatic moves are unsupported.
- The server exposes checks and publication options through core. The npm CLI and dashboard do not yet expose
  these controls. A stored address test cannot see emergency restrictions on a listener. Test the real host too.
- List, check, publication review and rollback share up to four kept results per process, 96 MiB together.
  Each visible row and the summary are charged at their JSON size in UTF-8 plus 128 bytes. A result of
  100,000 rows took 26 to 30 MiB with short addresses and 61 MiB with addresses of 86 characters.
  The least recently used result goes first. A check of 100,000 rows gives other requests a turn between
  its stages; the longest stage, reading the rows of the table, took about 200 ms.
  A result over the budget is kept in parts and computes once for each part. A first page always computes.
  Another process or a restart computes again. A check reads working files and credential values only
  when it computes. A following page notices an edited file by its file number, size and times alone.
  Submitted address batches stay out of this cache.
- The server checks its own listeners. List Workers and reserves separately. The publisher cannot discover a
  missing reserve or prevent a later downgrade. Redirect and 410 responses use `no-store`.
- Exact tables within the original 20,000 active rows and 4 MiB use one object. Larger tables and
  tables with active prefixes use a root up to 5 MiB and 128 slots. A slot holds up to 8,192 sources
  and 2 MiB. Unusually concentrated addresses can reach that limit before the site totals.
- A cold eligible lookup reads the root and one part when any parts exist. For an empty slot the reader
  takes the slot number modulo the directory size as a zero-based index and ignores the part's result.
  Warm misses can differ in read count depending on the cached parts. Delivery drops provenance after validation.
  The record cache charges object bytes plus 240 bytes per active source, suppressed source or directory
  entry. Even the largest allowed root and one largest part cost under 9.2 MiB together, beside 21 MiB
  for a 12 MiB content record in the 32 MiB cache. Other records and more parts can cause eviction.
  Warm partitioned misses still need fresh reference reads, one at delivery and another at the broker.
- At 100,000 rows including 1,000 prefixes, a local broker with a memory store read two redirect objects
  for a cold miss and none on repetition. With a 12 MiB content record and 24 MiB of redirects, 250
  different misses averaged about 3.5 ms each. These measurements exclude remote storage latency.
  Measure CPU and memory on the deployed site before a large move.
- Publishing edits at existing addresses on unchanged code can reuse the partitioned table after checking
  its root and page availability. New addresses can require a part each. Losing a target or changing code
  can require all parts. Full inspection, publication with the table and rollback can read all parts,
  with up to eight concurrent reads per table. Paging limits the response and can repeat that work.
- One missing or damaged part causes 503 responses for its group. The next publication that fully
  rechecks the retained table leaves out the entire table, including healthy parts, and reports a warning.
  Pages can still go live. Sync the sources and preview redirects again. Review needs both tables intact.
  Restore damaged objects from backup if necessary, then review and publish the replacement.

- The Varnish of `foliwake docker install --cache varnish` listens on a port of its own: your proxy sends the live
  hosts there (custom live hosts too). A site created since the last reload is served uncached for a few seconds.
  `deploy/docker/compose.yaml` (by hand) has no Varnish service; use `foliwake docker` for it.
- The Worker origin serves one site per deployment: its site, cache host, token issuer, keys, limits and live address
  are deploy variables, not a table of sites read from the installation.
- The broker and delivery Workers must speak the same broker contract (the form in which a read's answer crosses
  between them), and there is no compatibility between versions of it. Deploy both from the same commit, one right
  after the other, and roll back both. While their contracts differ, every read of a record, a page or an index
  fails closed: a request that needs one gets an uncacheable `503`, never a misread answer. The delivery log names
  both contracts only when both Workers have one; across the update that introduced it, the log says instead that
  the broker has no method `read` (older delivery) or `readAnswer` (older broker).
- After a restart, a Docker origin proves a code or media file in a few store reads when the release live now
  lists it: four on live (its reference, site, content and code release). On preview: three for media of the
  current preview (four if it is a migration) and three for code of the release live now. Everything else still
  walks a whole committed history once per restart, in the request that needs it: a file that only an older
  release lists, a file no release lists (`404`), code of a branch (its first request walks the live and preview
  histories, then the branch's selections, as before), and any asset on an explicit branch host
  (`<label>.<preview host>`, readable branch names), whose first request walks the branch's selection history.
  A walk of site releases costs about one store round trip per release, so 150 releases at 70 ms a read take
  about 11 s. A branch walk reads its selections one after another and then their code releases one after
  another: about two round trips per selection, so 150 selections with code of their own take about 21 s. That
  is longer than the 10 s first-byte timeout of the Varnish package, so the first such live request after a
  restart can answer `503`; the walk goes on, and later requests are answered from what it proved. Requests
  that miss together each start a walk: a record that one of them is reading is read once for all, a record
  read before is taken from the record cache while it holds it, and each reads the reference itself. After a
  failed walk, the next request that still needs the failed segment walks it again. A committed index of
  eligible files would remove the walk; it is not built ([#102](https://github.com/foliwake/foliwake/issues/102)).
- A Worker origin (`readLimits`) reads at most 100 releases of history per request. A file that only an older
  release lists, or no release lists, answers `503 no-store` (with `Retry-After: 30`) until enough requests have
  checked the chain down to it in batches of 100 (the whole chain for a `404`); then it is served, or answers
  `404`. The Worker isolate keeps how far it looked for each of the last 1,000 media files and code releases asked
  for, so the batches add up however much the releases list. When the isolate is replaced, the walk starts again from
  the newest release. When more than 1,000 such files are asked for in turn and the evidence of the batches does not
  fit its 4 MiB either, each may answer `503` every time. Before 2026-12-13 these files answered `404` (wrongly, for a published one). A
  committed index of eligible files would remove the walk ([#102](https://github.com/foliwake/foliwake/issues/102)).
- On preview, a request that is walking a branch's selections when another request finds the branch deleted
  can keep that branch's code eligible on the default preview host until a later request reads the deleted
  reference again. Preview only, behind its sign-in; the read changes above do not touch branch walks.
- The host of resized images is set per site (`media.cdnBase`) and again in an application's `foliwake.remote.json`
  (`app.media.base`); there is no installation-wide media host, and an application does not read it from delivery.
- Varnish is the cache tested end to end. Cloudflare purge by tag and the Worker origin are available but are configured and operated by you ([deploy the Worker origin](https://docs.foliwake.org/guide/deploy-cloudflare-worker)). Other CDN adapters do not exist yet.
- A CDN that keys its cache by the whole address, in front of a Docker origin, its Varnish or the Worker, keeps one
  copy of a code or media file for each asset prefix it is asked with, invented ones included (`/any/_thing/media/…`):
  the delivery service answers every well-formed prefix. Let the CDN pass on or cache only the prefix your site uses
  ([`delivery.assetPrefix`](https://docs.foliwake.org/reference/site-settings#delivery-assetprefix)). Varnish and the Worker's own cache keep
  one copy. Query strings on these files make no copies in a CDN that respects `Cache-Control: private`.
- Page addresses are cached with their query string, as sent: `/a?x=1` and `/a?x=2` are two copies of the page in
  Varnish. A copy answers for 5 minutes and stays in memory for a day, in case the origin goes down; the answer for
  an address with no page stays for 1 minute. A purge of the page removes all its copies. Limit floods of invented
  addresses in your proxy or CDN.
- Wrong preview tokens (HTTP Basic `preview:<token>`) are not rate-limited per client. A guess has no realistic
  chance: `foliwake server` accepts only tokens of at least 32 characters, and the derived ones carry 256 bits.
  Behind a proxy every client shares its address, so a per-address limit would lock everyone out; limit failed
  attempts in your proxy if you need it.
- A new site's preview opens in a browser through the instance's hand-over (sign in to the dashboard), also
  behind a proxy with its own Basic sign-in: the proxy needs only the generic rules
  (`*.live` → cache, `*.preview` → instance; see [behind a proxy with its own sign-in](https://docs.foliwake.org/guide/docker-installation#behind-a-proxy-with-its-own-sign-in)).
  A site's preview token (for scripts and apps) is derived from `FOLIWAKE_PREVIEW_SECRET`. Admins of the site
  see it in the dashboard (Settings → Preview token, written to the audit) and through core `sites.previewToken`;
  the command `foliwake site preview-token` prints it. A server without accounts (a local project) refuses it: read the variable there.
- `foliwake docker backup` ([guide](https://docs.foliwake.org/guide/backup-and-restore)) makes one archive of an instance.
  An instance whose image is too old for such archives, or whose settings are not on this computer, saves its data alone
  (exit code 1). The backup that an update makes while it leaves such an image needs `--image` with a newer one to be
  restored. A command killed with `kill -9` leaves its helper container and a private folder, which can hold the archive.
  - The archive itself is not encrypted. `foliwake data backup-send` keeps an encrypted copy of it in a bucket
    ([guide](https://docs.foliwake.org/guide/docker-installation#backup-bucket)):
    - `foliwake docker backup-timer` prints a timer; there is no line in the dashboard and no rehearsal of a restore.
      Whoever runs `backup-status` hears of a copy that is too old; nobody else is told. With
      `--settings` it asks the bucket for the copy's presence and size, with `--state` it reads the file alone; the
      bytes are compared after the upload and by a fetch, not in between.
    - Foliwake never deletes a copy. The bucket's own rules do, and they and its locks are set at the provider; a check
      sees the lock only where the service tells it in S3's way, and does not try whether the key can delete.
    - The service must take uploads in parts and conditional writes (`If-None-Match`, `If-Match`), also at the end of an
      upload in parts. One that refuses or ignores them is not supported; `backup-check` finds that out, a send does not
      try it. Tried with SeaweedFS only.
    - The bucket is known as the storage of a site by its `site.json` or `refs/live.json`. A key that may neither read
      nor list outside of its own folder cannot tell; that is said, and the copy is sent.
    - Two buckets of one name in two partitions of Amazon (such as `aws` and `aws-cn`) are taken for one and refused.
    - Two first sends of a month that run at the same time can both make a monthly copy; the record names one of them.
    - A record that cannot be read (damaged, or of a newer version) is never repaired or replaced: move it away by hand.
      Until then each send exits with 1, though its copy is good; without the bucket's record it makes no monthly copy.
    - A fetch that is killed can leave a folder beside its target with a part of the decrypted archive. The next fetch
      names it, by the form of its name, and does not delete it.
    - The state file is that of one bucket. When the settings name another one, take a new folder for `--state`: the old
      file can go on naming a newer copy of the bucket before.
    - An archive is uploaded and read back whole each time, and twice for the first copy of a month: nothing is shared
      between copies. An upload that was stopped begins again from its start.
    - A process that is killed can leave parts of an upload without a name in the bucket, for the rule of the bucket to
      remove. They are no copy, and no command shows them.
    - Recipients are the classic native public keys of `age` (`age1…`, X25519), not post-quantum ones (`age1pq1…`), SSH
      keys, passphrases or plugins: the `age` in the image is 1.1.
    - The clock is not checked. A copy is dated by the server's clock. One from the future counts as no good copy and
      never takes the place of one with a real time. Clocks differ a little, so up to five minutes ahead are no future:
      such a copy counts as any other.
    - Two instances with one name in one bucket mix their copies: that is not noticed.
  - An S3 or R2 bucket is not in it. The releases in its manifest are the ones that the server's state knows, not read
    from the bucket: a site that was adopted and never published from this server has none there.
  - A command that was killed while it held a site's state looks like one that runs, also to a backup. It says which
    one; `foliwake operation recover --break-lock` removes it.
  - A backup needs room for a copy of every database and of the included files in the data volume while it runs.
  - An archive has at most 1,000,000 files and folders. A link that leaves the data, a socket or a pipe stops a backup,
    also the one of `foliwake docker update`; the [guide](https://docs.foliwake.org/guide/docker-installation#back-up-and-restore) says how to go on.
  - A restore keeps a server from starting on its data, but does not see one that already runs: stop it first. An image
    from before this can start on a restore that was stopped halfway; a newer one then only says where both copies are.
  - A state that is older than its bucket is told by `data compare`, not repaired.
- The blocks entry of an embedding app is declared in `components/components.json` (`"blocks"`) or, for a site
  whose descriptor the engine generates from its block folders, in `site.yaml` (`blocks: {entry, contract,
  eventPrefix}`). The `create-foliwake` starters ship no blocks module for apps, so a new site names one only when
  its authors add it.
- Page fields in `<head>` (`site.yaml` `head.fields`): `foliwake dev --remote` (a server's pages with
  local code) does not write the tags; of the remote document it keeps only `<title>`, `<meta name="description">`
  and the `lang`, `data-html-contract` and `data-template` attributes of `<html>`. Embedded bodies (`.plain.html`,
  `@foliwake/next`) have no `<head>` and no envelope field for them: an app reads the fields from a query index. A
  delivery service older than the key refuses a `site.yaml` that has it (live pages answer `503`): update the engine
  and the Worker origin before a code release uses it.
- Header and footer pages (`site.yaml` `chrome`, [header and footer](https://docs.foliwake.org/guide/header-and-footer)):
  - Unpublishing a page that the navigation links to is not caught: the nav's link checks run when the nav is
    compiled, so the live navigation keeps a link to a page that now answers `404` until the nav is edited. Planned:
    a warning on unpublish for every live page that links to the page ([#20](https://github.com/foliwake/foliwake/issues/20)).
  - A preview shows every unpublished change, the navigation included: a page reviewed with a new navigation and
    published alone goes live with the navigation live already has. `publish` and the dashboard do not say yet that
    the preview holds an unpublished change to a header or footer page ([#21](https://github.com/foliwake/foliwake/issues/21)).
  - Blocks in a header or footer page get their stylesheets from the loader script, after the first paint:
    `<head>` links only the page's own blocks ([#21](https://github.com/foliwake/foliwake/issues/21)).
  - `page check` and `foliwake dev` do not warn when `chrome` or a page's `header` / `footer` names a page that does
    not exist; preview and live then show no landmark ([#21](https://github.com/foliwake/foliwake/issues/21)).
  - The author's view of one document (`/_foliwake/view/…`) shows the page without its header and footer.
  - With an emergency restriction on a header or footer page, pages served after it no longer show it, but copies
    cached before stay until they expire or the next purge of all HTML.
  - A delivery service older than the key refuses a `site.yaml` that has it (live pages answer `503`): update the
    engine and the Worker origin before a code release uses it.
- Icons and link previews (`site.yaml` `head` settings and a page's `image`,
  [icons and link previews](https://docs.foliwake.org/guide/head-and-social-previews)):
  - `og:url` and `og:image` need the site's public address (`liveUrl`): preview, branch previews, the author's view
    and `foliwake dev` leave them out, and so does live without it.
  - No `og:image:width`, `og:image:height` or `og:image:alt`, no `twitter:site`, no per-page `og:type` (always
    `website`) and no web app manifest. Theme colours are hex colours only.
  - A query index gives the page image as `image.src` and its sizes as `image.srcset` (releases-delivery.md §3.7),
    without its width, height or alt text, and only for a page that names an image or gets one from `pageImage: first`.
  - A page names its own image only in front matter: the Google Docs and Drupal sources write no `image` field, so
    their pages use the site's image.
  - `/favicon.ico` is answered on live and the preview host, not on branch hosts or by `foliwake dev`; their pages
    link the icon, which is what browsers read. `foliwake dev --remote` writes none of these tags.
  - A delivery service older than the keys refuses a `site.yaml` that has them (live pages answer `503`), and an
    older one ignores a page's `image`: update the engine and the Worker origin before using them.
- `/.well-known/foliwake.json` is not registered with IANA (RFC 8615) yet. On the Worker origin it names only
  the live address (`preview: null`, `media.cdn: null`): the Worker has no table of site settings. A change of a
  site's preview address or image CDN reaches cached copies within `max-age=300`; it is not purged by itself.
- Registering an app hook still takes two commands (`cache.providers` and the hook secret credential); there is no
  `foliwake site hook add <url>` yet. Pages have no description for an app's metadata (`X-Page-Description`).
- Element IDs that authors write (`{#id}`, section and slide IDs) are delivered without a prefix. An author can give
  an element the ID that site code expects, or one that shadows a `window` global: site code must not depend on
  either ([frontend components](https://docs.foliwake.org/guide/frontend-components)).

## Load-test bench

The bench in `tools/bench` (measurement only) has a first baseline. Not yet covered:

- Only the SQLite store. The S3 variant, the latency proxy and physical-request counters for SQLite (statements,
  bytes) are not there; on SQLite the logical store counters of the traces stay at zero.
- No per-operation timing report in the engine: phases come from exported traces, the time from acceptance to
  the executor's claim and the commit acknowledgement are not measured, and a trace at the span cap is incomplete.
- No spans inside a delivery request, no Varnish scenarios (the bench runs the server without one: delivery numbers are the bypass case), no multi-site memory and no process resident size (container memory only).
- No tracing-off control run for the observer effect, and cold starts do not drop the operating system's page
  cache.
- Pages go through the `cli-push` source (2,000 files, about 500 KB a push): heads of 10,000 pages and the
  design's media cardinality cannot be built; the `issue-102` profile matches depth and head size, not media.
- The `deep` profile (5,000 and 10,000 releases) and paired build comparison are not there yet.

## Storage graph

What the [storage graph](https://docs.foliwake.org/guide/configuration-storage#storage-graph) (`sites.storageGraph`, the dashboard's
**Storage graph…** on Pages) does not show or say:

- It draws what the records name, never what the bucket holds: a store cannot list objects for it, so files that
  nothing names are not found.
- It checks that a file is there and its size. It verifies the redirect directory to learn which parts
  belong to the release. It checks the sizes of parts without reading their rows. Even for one selected
  page, a root and 128 parts use 129 of the 300 presence checks, leaving 171 for other objects.
- The records do not say which stored copies were made from one image. Copies used by the same pages share one card,
  and a raster image of the site code (a reference image) counts as a copy. With `media.resize: "cdn"` only stored
  files are shown, not the sizes a CDN makes.
- Not drawn: code releases and their files, query indexes, sitemaps, the versions of collection entries (their
  private uses records are).
- Pictures of the [media catalog](#media-catalog): the graph draws the versions pages are bound to, their private
  originals and the uses records, but no line from a picture to its stored copies, because the records do not say which
  copies were made from which picture. It asks for the size of an original and never for its bytes, so a file with
  other bytes of the same size is not noticed, and no small picture is shown. The reference a page names a picture by is
  read from the uses record of the release you look at; a version only the release before used is named by its item ID.
- The title and path a picture has now are read last, within the 10 seconds but outside the limit of records. A server
  process that has not read this catalog yet must read its whole journal first, and one that is stopped by the time
  starts again at the next request; until it succeeds the graph is given without them and says so. While it reads, other
  calls for the pictures of that site wait in the same process.
- What a missing original means is told from the present preview alone, not from operations that are still running.
- `foliwake inspect page` (0.21) lists the uses record of a page's catalog pictures. Of the pictures and their originals
  it only names what a comparison added and removed, and counts missing originals; `--json` has everything.
- «Kept by» is an explanation from references, not the verdict of a clean-up. It looks at the live version, the
  preview, open operations (unknown without a state database) and earlier versions, nearest first, until a limit
  ends it; the answer says how far it got.
- One request reads at most 64 records (64 MiB), checks at most 300 files, draws at most 2,000 nodes and takes at
  most 10 seconds, for at most 5 pages. What a limit left out is said, never guessed. Heap use is estimated, not
  enforced: one record is parsed at a time. Two steps over a record are not interrupted: parsing it, and listing the
  names of its members once per walk. For a record of 12 MiB, measured on one computer, parsing 55,000 pages took
  50 ms and listing them 5 ms; for 1.4 million empty members it was 500 ms and 170 ms. The uses record of catalog
  pictures is also checked against its digest and read whole in one step. All other work over a record can stop at any
  point.
- Core lets a caller on the server itself raise the limits (up to 50 pages and 1,000
  versions deep), but nothing in this version uses that.
- The history is walked anew by each request, at most 32 versions from the live one; an older version is answered as
  beyond capacity. The preview has no older versions. The website history
  (`SiteHistory`) shares the checks of each step but keeps its own cache, without a bound.
- One graph per site and two per server process at a time; another request is answered as busy (the dashboard waits a
  few seconds and asks again). A store call that never ends keeps that site's place until the process restarts.
  Places, limits and the 30 second cache are per process: several instances multiply them. Reads take the request's
  signal; a `head` check does not (the store interface has none for it) and runs until the store answers.
- An answer is at most 4 MiB. When it would be larger, the comparison is left out first, then the files that no longer
  fit; both are said. A file with more than 16 source names shows the first 16 and how many there are.
- A record that cannot be read is said to be unreadable, never absent. One damaged entry that names no page leaves
  every page the release was not found to have in doubt; so do two entries that claim one page, for that page. A site
  with such a record gets no kept answers: each request reads the storage again.
- The comparison may use 30 % of the time that is left. An older version that does not answer by then is not compared.
- When the live version's ref cannot be read, nothing is answered, also for the preview: the check that the bucket
  belongs to the site needs it.
- Limits count logical calls: a store adapter may make more requests for one of them within its own retry policy.
- Reading the publisher database or a local store read-only may still let SQLite create its `-shm` file beside a
  WAL database. The query of open operations stops at the deadline on any row it scans or returns, its lock wait is
  bounded by the busy timeout, and opening the database file itself is not interruptible.
- The dashboard remembers the pages chosen for the graph, and the pages selected for publication, only until it is
  reloaded.
