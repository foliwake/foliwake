# Current limitations

What does not work yet in Foliwake, whom it hurts, and the way round. In each group the limits that can cost you data, open
a door or cannot be undone come first.

What works is in [feature status](/reference/status). Errors and their fixes are in
[troubleshooting](/reference/troubleshooting). Numbers, measurements and details for people who work on the engine are in
[engine limits](https://github.com/foliwake/foliwake/blob/main/docs/engine-limits.md).

## Installing and updating {#installing}

- **A source plugin is not isolated.** It runs inside the server and can read the secrets, credentials and storage of
  every site. Put only plugins you have reviewed into the list file (`FOLIWAKE_PLUGINS`). Reserved credential names do
  not hold a plugin back; give each source a credential of its own.
- **Some steps have no way back to an older engine.** The first video, the first file that is only downloaded and the
  first file in the trash of [Media](#media-catalog), [removing a source](#remove-a-source) and the first file over 4
  MiB in a storage on the server's disk all write what an older engine refuses. Update every engine of the site first,
  and keep a backup from before.
- **Update every server, Worker, read broker and reserve origin before using new settings.** Older versions
  still parse `site.yaml` and can answer `503` for every live page on an unknown key. Updated readers ignore
  optional additions to saved settings. For releases above level 1, the publisher checks each listed listener.
  It cannot discover an unlisted reserve or detect different versions behind one address. List all reserves
  and [update every replica](/guide/versions-and-updates#updating-settings-readers) before changing code.
  Older Workers can also mishandle indexed files and files that are only downloaded.
- **Update a separate preview service together with the engine.** An older one shows the pictures and files of newer
  previews as missing.
- **The engine has no numbered releases yet.** An official image says `unreleased` and its commit. To know which of
  two official images is newer, compare their labels `dev.foliwake.engine.position`: the higher number is newer.
- **`:main` can go back to an older image** when a maintainer starts an old build again. Compare the position before
  you update, or name an exact image by its digest.
- **The version and the labels of an image prove nothing by themselves.** Anybody can build an image with the same
  ones. Pull from `ghcr.io/foliwake/foliwake`, and check the digest when it matters.
- **The notice of a newer engine compares only servers of `foliwake docker` that run an official image.** With your own
  image, `docker run` or Compose by hand it says at most that a release exists, and gives no security warning. Watch the
  [releases](https://github.com/foliwake/foliwake/releases) yourself.
- The notice is in the dashboard only: no mail is sent. A new server needs 10 to 60 minutes for its first check. When no
  check has worked for 14 days, the last answer is forgotten, a security warning too, and the dashboard says so. A
  server that reaches the internet only through a proxy is not supported by the check.
- Two servers on one data folder share one check a day. Only when both check in the same moment do both ask.
- **`foliwake docker list`, `status` and `update` do not show the version of the engine**, and an update to an older
  image is not refused. Look in the [account menu](/guide/operate#engine-version) before and after.
- The server does not refuse an old command line by its version. When a command behaves oddly, update it:
  `npm install -g foliwake@latest`.
- The `foliwake` command from npm has no `collection`, `data`, `index`, `blocks`, `drive` or `art` commands. Those that
  work on a server's site run in its container (`foliwake docker exec -- <command>`). For the others, use [a container
  with your folder](/guide/writing-content#index-build-in-docker) or a checkout of the repository.
- The Docker package runs the server only. The HTTPS proxy, certificates, DNS and your CMS stay with you.
- `foliwake docker configure` cannot change the storage of new sites. Edit the `FOLIWAKE_STORAGE_*` lines inside the
  managed block of the instance's `.env`; a line outside the block is refused.
- `foliwake create --template <demo>` does not check that your engine image is new enough. When `foliwake dev` refuses
  the configuration, run `docker pull ghcr.io/foliwake/foliwake:main` and then
  `foliwake dev --image ghcr.io/foliwake/foliwake:main`.
- On a site domain with a port other than 80 or 443, the dashboard's links leave the port out. Set the public addresses
  in **Settings**. Commands inside the container print the container's own ports.

## Backups and restore {#backups}

- **An S3 or R2 bucket is not in a backup.** Back it up with your provider as well
  ([what a backup has](/guide/backup-and-restore#what-is-in-it)).
- **A backup on the server is not encrypted and holds its secrets.** The [copy in a
  bucket](/guide/backup-and-restore#a-copy-every-night-in-a-bucket) is encrypted.
- **When all private keys are lost, nobody can read a copy in a bucket.**
- **No nightly backup is made by itself, and nobody is told when one is missing.** Only `foliwake docker update` makes one
  before it changes the image. `foliwake docker backup-timer` prints a timer
  that you install; let your monitoring run `foliwake docker backup-status`. The printed timer and cron line were not tried
  on a running systemd or cron yet.
- **Foliwake never deletes a copy in the bucket**: the rules of the bucket must. The bucket must take conditional writes,
  which `backup-setup` checks. Tried with SeaweedFS only, and with small archives. Two instances need two names.
- **A state upgrade can be undone only with the backup from before it.**
- **A restore does not see a server that somebody started outside `foliwake docker`.** Stop it first. Finish a stopped
  restore with the image that began it, or a newer one.
- Data and settings are restored together only where nothing of the instance is. Into an instance that is here, only the
  data is restored.
- **A server state that is older than its bucket is reported (`docker compare`), not repaired.**
- **Stop every server of a site with a media catalog before you restore its storage**, and start them again after.
- Commands on one instance wait for nobody: a second one is refused. Another user, another computer that manages the same
  Docker, `docker stop` and Docker used by hand are not seen.
- On Windows itself the commands for a bucket refuse: use them in WSL. No timer is printed for a Docker engine that is
  reached with TLS settings.
- A backup needs room on the disk for a copy of every database, and room in Docker for the archive. It stops at a link that
  leaves the data, a socket or a pipe.
- After a command was killed, a backup may say that it still runs. Make sure that its process is gone. Then remove the
  lock where the server's engine runs, with `foliwake operation recover --break-lock`; it does not work with `--server`.
- The record of every operation is kept for good. After months the state database can reach hundreds of megabytes.
  `foliwake operation gc --site <id> --apply` [removes the long lists](/guide/configuration-storage#operation-details) of
  old operations, and once somebody has said yes to that, the server goes on by itself. The
  dashboard asks too, under History › Activity. The rest of the record stays, and the file does not shrink: the space is
  used again.
- The dashboard reads the old operations of two websites at a time, and a removal that was chosen there counts as one.
  While two run, the numbers of a third website come when one has ended. One that hangs keeps its turn for as long as
  the server runs: then restart the server.
- The server removes such lists by itself only after it has run for a week without a gap of more than 48 hours. A server
  that is on for a few hours now and then never gets there, nor does one whose state folder is a new copy after every
  start: the log says so after the third time. Use the command there. A clock that is wrong all the time is not
  noticed.
- While `foliwake operation gc --apply` runs, or a server removes such lists, do not run an older engine on the
  same state folder: it does not know that an operation can be without its lists.
  The command needs to write in the folder of the configuration file.
- A command line older than 0.32 does not know such a removal: when a retried `foliwake source sync` gets an old sync
  without its lists, it prints "0 page(s)". Update it: a newer one takes the numbers from the counts that the server
  keeps, and says since when the lists are gone. `--json` has the counts, in `removedCounts`.

## People and sign-in {#people-and-sign-in}

- **Whoever types a stranger's code approves a stranger's sign-in.** The approval page shows where and when it started.
  Approve only what you started yourself.
- **A sign-in that is used does not end by itself.** It lapses 90 days after its last use, 30 for an account with
  authority over the installation. Revoke old ones under **Signed-in computers**.
- **Without `FOLIWAKE_TRUST_PROXY=1` all people behind your proxy share one limit** for sign-in links and device codes,
  so one can lock out all. The command line sets it for a public address when the port is bound to 127.0.0.1; with
  `--bind 0.0.0.0` it stays off, since the header could be forged. Keep the proxy on the same computer.
- **Serve sites from another domain than the dashboard** where you can. On https, sign-in cookies are protected from
  sibling hosts; on plain http a site on a sibling host could plant one.
- **Whoever has a CI key can change the live site.** It cannot publish chosen pages alone. A deploy that goes live also
  puts the current text of the live pages live; a release made with `migration prepare` can add and remove pages too;
  `code release` and `code rollback` change the code alone. See [what a CI key may do](/guide/accounts#ci-keys). A
  key works for 365 days. Another time is set through the API (`expiresInDays`, at most 730), not by the command, and
  `account keys list` shows the end only with `--json`. A key from before keys had an end never lapses: [rotate
  it](/guide/docker-installation#ci-key-expiry-and-rotation). There is no rotate command, and no screen for CI keys.
- **A removed member can still open previews for up to 12 hours** in a browser that has them open already. Commands stop
  at once.
- Sign-in is by e-mail link only. Without mail on the server, an operator prints each link, also for a person who was
  just invited ([how](/guide/accounts#sign-in-links-and-mail)). It works for 15 minutes.
- A site belongs to one organisation for good. To have it in another one, create a site with another ID there, or delete
  this one first. The new site starts empty. Only the owner of the installation creates an organisation.
- A site whose creation failed stays in `site list` with `binding unreadable: STORE_MISSING`. Run the same command
  again to go on, with the same ID, organisation and repository, or delete the site to free the ID.
  A creation that failed on an older engine (up to commit `a2aebc55`) cannot go on (`SITE_STATE_CONFLICT`): run
  `foliwake site delete`, then create the site again.
- `foliwake site delete` leaves the bucket as it is. Do not empty it unless a new site must use that same bucket, by
  default one with the same ID in the same organisation: emptying destroys all versions and media of the old site.

## Dashboard {#dashboard}

- **The site screens are for accounts with authority over the whole installation only.** Admins and developers of an
  organisation work with the `foliwake` command. Authors cannot run `foliwake preview`; they use the author extension or
  Drupal ([what authors can use](/guide/accounts#what-authors-can-use)).
- **Add site** accepts a site ID that the server then refuses: at most 12 characters, a letter first, single hyphens
  ([#41](https://github.com/foliwake/foliwake/issues/41)). When you run the dashboard and the delivery service as
  separate processes, restart the delivery service after you add a site.
- **History › Activity** forgets the dashboard's jobs when the server restarts, and then nothing says that one stopped
  halfway. `foliwake operation list` has them all, and the next [**Finish it**](/guide/operate#interrupted) settles it.
- An operation can seem to have stopped when it is only slow, for example after the computer slept. **Finish it** leaves
  one alone that still holds the site.
- These have no screen: deleting a site, CI keys, comparing the whole preview with live
  (`foliwake release diff`), and [cancelling a storage move](#storage).
- One page at a time goes off live. For several in one step use `foliwake page unpublish a b c --expect <live sr_…>`
  ([#44](https://github.com/foliwake/foliwake/issues/44)).
- **Pages** shows a preview or publication made elsewhere within a few seconds. Waiting edits and running work of other
  people show there after up to a minute, or at **Check now**. Other screens show them when you open them again. Edits in
  a local folder that nobody sent are not known.
- **Undo** on **Pages** takes back a publication of pages only, one that changed no redirects. After a release of code,
  a page taken off live or a return to an earlier version, use [History](/guide/preview-publish#earlier-version).

## Writing pages and blocks {#content}

- **A block written wrongly can be published as plain text.** This happens when the lines `:::name` and `:::` have no
  blank line before and after them, and on a page without an `authoring` that has blocks, such as `blocks-v3`, in its
  front matter or as the default in `site.yaml`. The preview warns of it (`MARKDOWN_BLOCK_AS_TEXT`), but not of
  `::: name` with a space. Look at the page before you publish.
- A block takes no ordinary links, no tables, no numbered lists, no code blocks and no nested blocks. Put a link, such
  as the buttons of a hero, outside the block.
- A block of repeated groups, such as cards with several fields each, or with free Markdown inside does not exist yet:
  the field kinds `items`, `content` and `link` are refused (`Unknown field type`).
- Pictures beside a page are JPEG, PNG, WebP, GIF or AVIF. An SVG has to be in [Media](/guide/media#svg). Pictures at
  other addresses are refused.
- Foliwake keeps the input format. For a smaller file in a different format, convert the picture before uploading.
- Picture priority follows reading order, even in columns and galleries. A phone layout can put another picture first.
  Hidden pictures can win, CSS backgrounds are ignored and without sections a picture far down can load early.
  Check the preview at the screen sizes your readers use.
- On a full page, only a picture in the main content can get high priority. If your app assembles pages from
  `.plain.html` bodies, remove `fetchpriority="high"` from header and footer images when inserting them.
- A decorative picture can be marked in Markdown (`![ ](picture.jpg)`) and component YAML only. In a component table of
  a Google Doc a forgotten description counts as decorative, without a warning.
- `authoring: blocks-v3` in `site.yaml` applies to every source. A site with a Drupal or Google Docs source refuses it
  (`CODE_RELEASE_INVALID`): name it in the front matter of each page instead.
- An author can give an element any ID (`{#id}`), also one that your script looks for. Site code must not trust IDs.
- Foliwake renders plain JavaScript and CSS. It runs no React components on the server and no bundler.

### Blocks for members only {#closed-blocks}

[Closed blocks](/guide/closed-blocks) are for Foliwake's own server (`foliwake server`, the Docker image).

- **Pictures of closed blocks open for whoever has their address.** Only the text of a block is closed. Show nothing in
  such a picture that a guest must not see.
- **A member can read a closed block before opening it**, in the source of the page. It is no exam with hidden answers.
- **A copy of a page from before its first closed block can stay in a cache that Foliwake does not know**, such as a CDN
  in front of your server. Clear it yourself after the publication. In a cache that Foliwake clears, the copy is gone when
  the purge of the publication is done.
- **A rollback to a release from before the marks opens the old text again**, without a question.
- **A site with `readers` cannot show a mark in code**, not in a closed code fence either: `{access=…}` stops the page.
  Write `\{access=…}` outside code.
- **Not every mistake in a mark is found.** With unusual letters, brackets or signs, or formatting in both words, the
  page shows the mark and its block. Look at the preview with `?version=public` before you publish.
- Only blocks can be closed: no whole page, no section, and no page that is the header or footer of others.
- A site has one right. Two memberships with different content are not possible.
- They work on `blocks-v3` pages in Markdown. A Google Docs document, Drupal and components in YAML cannot have them: a
  mark typed there stops the page. The page review in Drupal refuses a page that does.
- A page with closed blocks cannot use files of the [media catalog](/guide/media), data files, collections or reference
  links (`ACCESS_UNSUPPORTED`). Take pictures from the content folder, or put the closed blocks on another page.
- `foliwake dev` on your own files, the author extension and website history show the public version only. Look at a
  preview with its password for the full one; `foliwake dev --remote preview` shows that too.
- The Cloudflare Worker and other listeners with a shared cache refuse code with `readers`. `foliwake serve` has no
  provider, so everybody gets the public version there.
- A provider cannot send a reader to a sign-in page or set a cookie: link to your own sign-in from an invitation. Changing
  the module needs a restart.
- An app that embeds your pages gets the public version, unless it sends the reader's own cookie on or asks with
  [a signed grant](/guide/closed-blocks#apps). Then it must not cache the answer. Foliwake cannot see a cache inside the
  app. Our packages do not sign grants yet: make them with a JOSE library.
- **Whoever gets hold of a grant can read its one page for up to 130 seconds**, as often as they ask. Keep grants out of
  the logs of your proxies.
- Changing the keys for grants needs a restart. They are not in the dashboard, and count for every closed page of their
  site.
- A grant is for the page that is live now. An app cannot ask for an older release, for a preview, or for an address on
  the Cloudflare Worker with it.
- Each request with a grant passes Varnish and costs the server one read of the storage. An app that opens thirty pages
  at once makes thirty reads: ask for a page when a reader opens it.
- Your provider is asked for each request of such a page. While it does not answer, the page waits up to 2 seconds. At
  most 500 requests of a site wait at once; any more get the public version, a member too.
- The right is checked for the last time when the body has been read. One that ends after that does not stop the answer.
- In a synced source, marks that come before the code with `readers`, or before code with another right, stop the sync of
  the whole source. Sync with the new code: [use another right](/guide/closed-blocks#change-right).
- `foliwake page check` does not notice a closed page that is a header or footer. The preview refuses it.
- A link to a place of the same page that only one version has gets a warning (`ACCESS_LINK_LOST`). A link from another
  page is not checked for the place it names.
- The names of a page's blocks are public, because the page loads their styles.

## Content sources {#sources}

- **Check a new address of a source before you save it.** The first request already sends the source's credential there;
  only then does Foliwake notice that the source is another one (`SOURCE_BINDING_CHANGED`) and stop.
- **A source that was never fetched blocks every preview of its site** (`SOURCE_NOT_SYNCED`). Repair it, or pause it
  ([#32](https://github.com/foliwake/foliwake/issues/32)).
- **The source files of old versions are kept for a limited time**, 30 days by default, also those of live pages. Live
  and rollback do not need them, but no command brings an old source file back. Keep sources in Git or the document, or
  set [`keepDays`](/guide/configuration-storage#snapshots). `SOURCE_SNAPSHOT_GONE` means: sync again, then update the
  preview.
- **A damaged source copy is not always repaired by a sync** (`SOURCE_SNAPSHOT_DAMAGED`). Restore the state folder from
  a backup.
- The pages of the project folder that `site create` links own every address of the site. Before you add another source,
  give it [a part of the addresses](/guide/sources#second-source).
- `foliwake preview` is the only way to send a project folder, and it always builds a preview too.
- There is no `foliwake source disable`. Pause a source in the dashboard, or set `sources.<n>.enabled` with
  `foliwake site set`. A local Markdown folder cannot be paused.
- To sync single pages, use the dashboard's **Update this page** or `foliwake source sync --input`; `source sync` has no
  flag for it. A page that is new in the source needs a sync of the whole source.
- `foliwake source pending` does not see a changed table or Sheet in Google Drive. Sync the source to be sure.

### Removing a source {#remove-a-source}

- **[Removing a source](/guide/sources#remove-a-source-for-good) cannot be undone**, and its pages cannot be handed to
  another source. It works for a paused source with a remote upstream, not for a local folder. Its files on the server
  can go from a week after the removal, even with `keepDays` set to `"forever"`: save what you need first.
- **Do not go back to an older engine or an older state folder afterwards.** Pages of the removed source can come back
  to live. If you must restore, take the newest backup of the state folder and of the settings, and release nothing
  before that. With a state folder from before the site had connected sources, nothing warns you, the removal cannot be
  repeated, and a release made meanwhile leaves a gap that no backup of the state closes.
- **When a source record in the bucket is lost or changed** (`SOURCE_PROVENANCE_MISSING`, `SOURCE_PROVENANCE_INVALID`),
  syncs, previews and publications stop. Only a backup of the bucket helps, or new storage, which a site with a media
  catalog cannot have.
- When previews are refused with `SOURCE_RETIREMENT_LOST`, run the removal again.
- In the dashboard the open page makes the steps, not the server. When you close it, the removal waits under **Removed
  sources** until somebody goes on with it.
- A site with more than 100,000 releases cannot write a lost removal back. Restore the newest backup of the state
  folder.
- Stop an editor integration before a removal, else it goes on with the old list of sources. Take the connection that
  names the source out of its file before you start it again.

### Google Drive and Google Docs {#google-docs}

- **A Drive folder cannot get another page identity later**, and moving pages to a new folder tree gives them new page
  IDs. There is no way to keep the old IDs with their history: [plan the
  move](/guide/connect-google-drive#move-a-whole-folder) as a second source.
- **Changing the heading of a slide changes its ID**, and nothing warns about links to the old one. Type `{#id}` where
  links matter. A heading only in a script such as Greek or Armenian always needs one.
- **Copying a slide or answer drops its hidden ID.** The copy gets one from its heading or place.
- Shortcuts in Drive are not followed.
- Google Docs documents in a folder are read only with `"docs": "read"` and `identity: file-id`. `source add` has no
  flag for it: use `foliwake site set` afterwards.
- A document is one page with one tab and one language. A second tab is an error, and so are a document and a Markdown
  file of the same name in one folder. Suggestions and comments are not published.
- Block tables take text, bold, italic, code and pictures: no links. Every Heading 2 starts a slide. Horizontal lines
  are dropped, and a paragraph indented for looks becomes a quote.
- A link to another lesson's document stays a link to Google Docs. Link the page's address on the site.
- After a change of the site's blocks, unchanged documents need a full sync: `foliwake source sync --full`.
- Pictures in a document must be stored at Google. One from another host is refused (`SOURCE_UNSUPPORTED`), and one that
  Google does not hand out needs the document shared with the source's account (`SOURCE_FORBIDDEN`).
- `foliwake drive check` checks one document alone. It does not see links to other pages, taken addresses or credentials
  in the text. The sync does.
- `foliwake drive to-docs` leaves pages with code blocks, HTML or aligned table columns in Markdown, asks for consent
  again after 50 minutes, and cannot replace the folder of an existing source.

### Git, with pictures from Drive {#git-drive-images}

- Git LFS is not supported. Commit data files, or put them [behind a pointer](#data-files).
- Pictures for Git pages from a [Drive folder](/guide/connect-git#images-from-a-google-drive-folder) were never
  downloaded from the real Google Drive in our checks. Try it on a copy of the site first.
- A change in that folder starts no sync. Run `foliwake source sync` or schedule it.
- `foliwake art pull` can overwrite a picture that you save in the same moment, and always copies the whole folder.
  Markdown editors do not show `art:` pictures.

### Drupal {#drupal}

- Only published articles are read. Unsaved moderation drafts have no preview, and Drupal can neither unpublish nor roll
  back: use the dashboard or the command line.
- The server reads the connections of the Drupal editor (`foliwake.connections.json`) when it starts. Restart it after a
  change.
- A Drupal on a private host is accepted only from the owner of the installation (`source add --allow-private-host`).

## Collections {#collections}

- **A field you make private stays in the published pages** until they are published again. A release of code only warns
  (`COLLECTION_CONFIG_CHANGED`).
- **The secret check of a table knows only the credentials your configuration names.** It cannot tell that a table is
  free of other private data.
- A renamed key is a removed entity and a new one. There are no aliases, and pages that name the old key must be
  changed.
- A sync does not check references to entities. `foliwake page check` and `foliwake dev` do.
- An entity is shown in text, as a term or as a picture that comes with the site's code. A picture beside the table
  (`ENTITY_FILE_UNSUPPORTED`), block fields and a reference inside a reference do not work.
- Tables are read, never written. They are CSV, JSON (an array of objects) and JSONL files of Git, folder and Drive
  sources, and Google Sheets. The `google-docs` connector reads Sheets only.
- **[Lookups](/guide/structured-content#lookups) are answered by Docker and your own server, not by the Cloudflare
  Worker.** It answers `404` with `X-Lookup-Unavailable: delivery`. `code prepare` does not say so: code does not know
  how it will be delivered.
- All of a lookup is open data: [access rules](/guide/deploy-cloudflare-worker) do not close it, and it has no CORS headers. Ask it from a
  server, or from a page on the same host.
- **Withdrawing a version of a lookup takes it from live and from the connected caches, not from elsewhere.** A browser, an
  app or a cache that Foliwake does not know may keep an answer for a day, and so may a connected cache whose clearing
  failed. An answer that was being made at that moment may still go out. The stored files stay in the storage. After a
  withdrawal of the current version, or its `--undo`, nothing is current until you publish the collection again.
- Versions are withdrawn, and a collection is published without pages, by command or API. The dashboard shows what waits
  and the command to run.
- New code never brings new data of a collection to live: it goes on with the data live has. Publish the collection for
  itself. When new code cannot read the data of live, a migration must name the collection (`collections` of
  `migration.prepare` and `migration.commit` in the API; the command line has no option for it yet).
- A lookup that was live keeps its address. For another address, make another collection.
- A lookup that was live keeps its address, also after it left the code: no index and no other lookup may have it. For
  another address, make another collection. After a rollback to code that names an older address, pages go on, and the
  collection is published again only when the code has the address that is live.
- The records that wait are counted as changed also when only a private field of them did.
- One answer with `?keys=` has at most 5 MiB.
- A lookup without records is refused, so an empty table never replaces a full one by accident.
- A lookup shows no field of type `ref` or `file`. For a picture of the media catalog write its name, `asset:dishes/soup`,
  in a `string` or `json` field; for one from elsewhere, its address in a `url` field.
- **The media catalog does not count the pictures that only a lookup shows.** `foliwake asset usage` and `unused`, and the
  dashboard, name such an item as unused. Look at your collections before you put one in the trash: live keeps its
  picture, but the next preview of the collection is refused until the item is restored.
- A lookup shows pictures of the catalog, not recordings, videos or other files. Their alt texts are not in it: give the
  text in a field of the collection.
- When only pictures were replaced, `collection status` and the dashboard say that the collection waits, and name no record.
- A name inside Markdown, such as `![](asset:dishes/soup)`, is not replaced in a lookup.
- A collection has at most 5,000 entities or 5 MiB. A Sheet has at most 200,001 rows and 256 columns, and 100,000 cells
  in the columns that are read: delete the empty ones. **The 5 MiB hold all languages and the private fields too**:
  some 5,000 entities with three texts of 300 Latin letters. Other scripts take two or three times as much.
- [Documents of a collection](/guide/structured-content#document-collections) come from Markdown folders, Git and Google
  Drive. A project folder that `foliwake preview` sends to a server cannot hold them: its sync is refused
  (`COLLECTION_DOCUMENTS_UNSUPPORTED`). Connect the repository instead.
- A source has at most 20,000 such documents, apart from its pages. A sync of single pages of such a source looks
  through the whole source and reads every page.
- A text in such a document cannot have a line that is nothing but the title of one of its sections, not in code either.
- New code cannot read documents from a folder that holds live pages, their pictures or a table of live code: the sync
  keeps those and warns. Put the documents into a folder of their own.
- **A collection cannot close a text for some readers**: a public field is public for everybody. On a site with
  `readers`, a mark (`{access=…}`) in a document, or in a public field of a table, refuses the collection
  (`ACCESS_UNSUPPORTED`). A table or an index that a page offers as a file is not searched: it is sent as it is.
- `foliwake dev` leaves out the documents of a folder that you declare while it runs, but says only at its next start
  that a folder is missing.
- A table of a project folder counts against the 500 KB that one `foliwake preview` may send.
- A Google Docs connection made with an OAuth token from before Sheets needs [a new
  consent](/guide/structured-content#google-sheets-consent).
- A sync of single pages reads no table and keeps the old one. Sync the whole source for new data.
- A table that a collection reads cannot be offered as a download too. `foliwake dev` does not say so; the sync, the
  preview and the publication refuse it.
- After a change of a model, sync with `--code` first when the table needs new columns ([changing a
  model](/guide/structured-content#changing-a-model)).

## Media {#media-catalog}

- **The storage of a site with a media catalog can be neither moved nor reset** (`STORAGE_MOVE_CATALOG`,
  `RESET_STORAGE_CATALOG`). The first file you add starts the catalog, and a start that was interrupted can count too,
  so choose the storage before. To start over, create a new site; do not empty the bucket by hand and use it again.
- <a id="image-originals"></a>**Nothing in Media is ever deleted, and no quota bounds it.** Every version stays in the
  storage and is paid for, and so does an upload that was never finished or named. Watch the size of the bucket.
- <a id="media-trash"></a>**The [trash](/guide/media#trash) is never emptied**, and the names in it stay
  taken. It refuses a file that a page of live or the preview shows, but not one that a page nobody previewed, or an
  earlier version, names. Such a page cannot be previewed until the file is restored. When a rollback brought one back
  to live, `code deploy` is refused too.
- <a id="media-unused"></a>**On no page does not mean of no use.** The filter **On no page** knows the pages of live and
  the preview. It does not look at pages never previewed, drafts, branch previews, earlier versions, collections, data
  fields, narration, the site's code or addresses written by hand. It names at most 5,000 files, and none when live or
  the preview cannot be read.
- **A published file that is no picture is public**: whoever has its address can download it, also when the page that
  links it is restricted. Only the originals of pictures are private.
- **A file that is only downloaded is not checked**: not for viruses, and its type is what its author called it.
- **Several servers may change one catalog only from the same state folder.** Otherwise their changes are not kept
  apart.
- **A server that was restarted cannot tell that the catalog's records in the bucket are older, replaced or lost.** It
  may begin a new catalog. Never restore or replace a part of the bucket alone.
- **After a damaged entry the catalog of a site is refused as a whole**, reading included. There is no repair: restore
  the bucket from a backup and restart every server.
- **A file that the storage lost can be stored again** by whoever still has it, in the dashboard or with `foliwake asset
  add … --update` ([how](/guide/media#messages)): the file of the current version only. Nothing in the dashboard lists
  the files that are gone. `asset send` and `asset import` do not notice it.
- <a id="asset-references"></a>When new code goes live through the preview (`code deploy`, `migration prepare`), its
  pages take the current version of every picture, not the one that is live. The preview names them, and an automatic
  release waits for a person. `code release` alone keeps the pages as they are.
- A page cannot name a version of a picture, or the library of another site. No focus point is used.
- There are no rights by folder, and no credit or licence for a file.
- Several files cannot be changed or put in the trash at once. The Media screen uploads at most 100 files at a time and
  needs https or localhost.
- A picture has at most 20 MB unless the site or installation says otherwise, never more than 64 MB, and at most 40
  million pixels. Animated GIF, WebP, AVIF and PNG files are refused: upload one frame.
- The Media screen adds files of every kind, and new versions of pictures only: use `foliwake asset add … --update` for
  any other file. It does not warn, as `asset add` does, of a video that some browsers do not play. To go on with a
  large file after the page was closed, choose the file again.
- <a id="media-downloads"></a>To add files with the command line, update it first: `asset add` takes downloads since
  `@foliwake/cli` 0.27.0, `asset fetch --item` keeps them for `foliwake dev` since 0.28.0, and an `.mp4` file is a
  video since 0.29.0. An older one adds it as a download. At most 16 are sent to signed-in people at once (8 of them
  to players); one more is asked to try again (`DOWNLOADS_BUSY`). A download that broke off starts again. The Media
  screen downloads up to 200 MB; use `foliwake asset fetch` for more. Files up to 5 GB are accepted, but one of that
  size was never tried on a real storage service.
- Whether the host can deliver a large file is checked only for a site whose `cache` names Cloudflare.
- <a id="media-models"></a>3D models are shown as `.glb` files up to 50 MB, at rest and without their own lights. Draco
  and KTX2 compression, very large models and parts in other files are refused with the reason. Foliwake has no block
  for a model.
- <a id="media-svg"></a>**[SVG pictures](/guide/media#svg)** have at most 5 MB and 100,000 parts, and no scripts,
  animations, links or files from elsewhere. Foliwake changes nothing in them, so what the drawing program left in the
  file, such as a name in its metadata, is public with it. Older engines cannot read a catalog that has one. An SVG
  added as a download never becomes a picture, and its name stays taken. The
  [command line from npm](/guide/media#svg-command-line) does not know SVG pictures yet: `asset add` makes a download of
  one, `asset export` and `import` stop at a catalog that has one, and its drafts cannot be sent. Use the dashboard.
- <a id="media-documents"></a>Drawings (`.svg`, up to 5 MB) are shown without scripts and linked files. Of a text only
  the first 64 KB are shown, of a CSV file 50 rows and columns, and a PDF (up to 50 MB) as the browser shows it. Save
  changed titles and tags before you follow a link in a PDF: it can leave the page.
- A change in Media waits for a running publication, sync or move of the site. After a minute it is refused
  (`STATE_LOCKED`): try again.

### Pictures and files while you work {#draft-pictures}

- **A publication from the dashboard or CI does not notice a [draft](/guide/media#draft-pictures) that was not
  sent.** It shows the picture that Media has. Run `foliwake asset drafts` before you publish.
- `foliwake page check` and `foliwake dev --remote` ignore drafts. Only pictures can be drafts, and a sent draft stays
  in its folder.
- `foliwake asset check`, `usage` and `unused` read the working files only with the engine on this computer. Without it
  they say that these were not read.
- A file may begin to be used between the question and the change of `asset add --update`. Look at the preview.
- `foliwake dev` in Docker does not know your sign-in: it shows placeholders for pictures of Media, and links to its
  files lead nowhere. Pictures also stay placeholders while the server cannot be reached.
- `foliwake dev` waits until a file is here in full and does not fetch one over 200 MB by itself: run
  `foliwake asset fetch --item <name>`. Its cache has no limit; you may delete it.
- Blocks have no field for a file: link it in a text or list field. Collections and indexed-file readers take no
  `asset:` names.

## Data files {#data-files}

- **A published data file is public as a whole**, also when its page is restricted, and a later release or rollback does
  not take it off the internet. Publish only what everybody may have.
- **Nothing bounds or cleans up the files in a site's storage.** Large files behind pointers do not count against
  `maxReleaseBytes`, and no longer used ones stay.
- **Set a rule on an S3 bucket that ends unfinished uploads after 8 days.** Parts of an upload that nobody finished may
  stay otherwise.
- <a id="asset-commands-races"></a>**Do not change a file while `foliwake asset add` or `push` sends it.** A change in
  the last moment is not noticed, and the pointer then names the old bytes. `page check` reports the difference. Do not
  run these commands in a folder that somebody else can change.
- A file that is missing in the storage after a publication is reported (`RELEASE_OBJECT_MISSING`), and live answers
  `503` for it until the same bytes are stored again.
- Data files come from project folders, Markdown folders and Git. On a page from Drive, Google Docs or Drupal they stop
  the sync (`SOURCE_MEDIA_INCOMPLETE`). In a Markdown file from Drive, link a file of [Media](#media-catalog) instead.
- The kinds are GeoJSON, MP3, text (CSV, JSON, plain text), indexed files and videos. Plugins cannot add one. Everything
  else goes through Media as a download.
- In running text, a link to a kind that the site does not allow is only a warning (`CONTENT_DATA_NOT_ALLOWED`): the
  page can be published, and the link leads nowhere. In a block it is an error. Allow the kind in `files.allow`; for a
  page from Drive, Google Docs or Drupal that does not help.
- A sync takes no file over 20 MB, whatever the site's limit. Send it with `foliwake asset add` and a pointer.
- When you lower a limit below a file that is live, the next publication is refused (`PUBLISH_DATA_LIMIT`). Replace the
  file or raise the limit. An installation's ceiling cannot go below a site's limit.
- `foliwake dev` cannot play a file of which it has only the pointer. `foliwake asset fetch --beside` brings the file.
- With a storage on the server's disk, an upload needs twice its size free (`FILE_SCRATCH_FULL`).
- Each part of an upload must arrive within 5 minutes, about 0.45 Mbit/s. A proxy that gives up earlier needs a longer
  timeout.
- Several server processes behind one address must send one upload always to the same process.

### Videos {#videos}

- **The first video in Media locks out every older engine of the site, for good.** Follow [the
  order](/guide/configuration-storage#videos): nothing checks that you did.
- Foliwake sends what you uploaded. It converts nothing and makes no poster picture, subtitles or smaller versions. Only
  `.mp4` files are videos.
- The check reads the structure, not the pictures: a video can pass and still not play in a browser. Look at it in Media
  first.
- A video over 64 MiB needs a pointer or Media, and an S3-compatible storage (`FILE_STORE_NO_MULTIPART` on a local
  folder). Nothing over 2 GiB was tried. A Worker sends at most 100 MiB unless its setting says more.
- No block for a video comes with Foliwake. A page has a link, and your site's code makes the player.

### Indexed files {#indexed-files}

- **Anybody can copy an indexed file piece by piece.** Foliwake does not count requests: limit them in your proxy or
  CDN. The build refuses column names that look personal until you name them in `acknowledgePersonal`, but it cannot see
  personal data in values. Outside a site's configuration it does not look for secrets.
- **Files over 64 MiB are for uploaders you trust.** One that fails the check stays in the storage, and nothing removes
  it.
- A file answers lookups by its key only: no filters, no search, no sorting by another column. Build a file for each way
  of looking up.
- The format is a draft. You may have to build files again before it is fixed.
- The writer is not on npm. `foliwake index build` reads CSV and JSONL, no Parquet. It uses one thread, and more memory
  than `--memory` says while it reads and merges.
- A file over 64 MiB needs an S3-compatible storage (`FILE_STORE_NO_MULTIPART` on a local folder) and
  `foliwake asset add`. The server checks it afterwards, which takes minutes for gigabytes. After
  `FILE_CHECK_WAIT_TIMEOUT` run the command again; nothing is sent twice.
- A smaller file is checked while the upload waits, for up to 3 minutes. A proxy with a shorter timeout ends the check
  too. On `FILE_CHECK_TIMEOUT` try again or split the file.
- <a id="indexed-files-in-parts"></a>A file over 8 MiB is [sent in parts
  only](/guide/writing-content#large-indexed-files), and cannot be downloaded in one go. Publish an export as a file of
  its own.
- Browsers and Varnish keep no parts, so such files stop working while the server is down. This was never tried on a
  deployed Worker.
- <a id="indexed-file-slices"></a>Slices that caches may keep (`FOLIWAKE_SLICES`) are off, and turning them on makes no
  page faster yet: Foliwake's own reader does not use them. **Wrong bytes that a cache once took stay there** after the
  storage is repaired, and no command removes them. They need a Varnish that you start yourself, new, with a storage of
  its own (`FOLIWAKE_CACHE_SLICE_STORAGE`).

## Checking and developing on your computer {#local}

- **Do not run `foliwake dev` on files that somebody else can change at the same time.** It trusts the working files.
- In a folder linked to a site, `foliwake page check` checks the copy on the server, not your files. Use `foliwake dev`,
  or a clone without the link.
- <a id="missing-source-folders"></a>`foliwake dev` looks for the folders of its sources only when it starts. When a
  folder comes or goes later, start it again.
- A content folder is read 100 folders deep. A deeper one stops the command; the error names `ENAMETOOLONG`.
- A link in the content folder is never followed. On Linux without `/proc`, and on a disk of macOS without `/.vol` (some
  network and FAT disks), this does not hold for one moment: when a folder is replaced by a link while it is copied.
- After a crash, a copy of the content folder can stay in the system's folder for temporary files
  (`content-snapshot-…`). Foliwake does not remove it later; the system does, or you do.
- Folders that an earlier version left in `tmp` of a site's state folder are not removed: `combined-…` and
  `content-snapshot-…` without a file `….owner` beside them. Remove them when no operation runs.
- `foliwake dev` from npm runs in Docker and sees the project folder only. A source outside of it is missing
  (`SOURCE_FOLDER_MISSING`): move it inside, or use the engine from a checkout.
- `foliwake dev` serves no query indexes: their address answers `404`. It does not check `query.yaml` either, and nor does
  `foliwake page check`. Use `npx @foliwake/site-check`, and look at the index on the preview host.
- `foliwake dev` sends no `X-Page-Id` or `Content-Language`, and `--remote` leaves out the page fields and icons in
  `<head>`. Test an app that needs them against the preview.

## Preview and publish {#publishing}

- **One page cannot be rolled back alone.** `foliwake release rollback` brings a whole earlier version back, code and
  pages. For one page, change its source and publish again.
- **`foliwake publish` does not name the live version you saw.** When other pages went live meanwhile, yours are
  published on top; only a change of the same page is refused.
- **Finishing an interrupted operation can bring it live now**, as it was confirmed then. The dashboard and
  `foliwake operation recover` name it and ask; a command line older than 0.32 does not ask. Everybody who may update
  the preview may finish, and in a script `--yes` is the answer.
- **After an interrupted publication was recovered, its notices are not repeated**, for example which pages got another
  picture ([#223](https://github.com/foliwake/foliwake/issues/223)), and missing files are not looked for again. Look at
  the live pages.
- A site has one preview, shared by everybody. While code from a push to `main` waits there, pages cannot be previewed
  on the live code, and pages you publish first are built on the live code, not as you saw them
  ([more](/guide/code-rollout#while-new-code-waits)).
- When `foliwake preview` sent new code of your last commit, pages cannot go live without it: `foliwake publish`
  releases the code for the whole site too, also when you name one file.
- `foliwake release diff` compares the current preview with live: not a branch, not two versions, and not the texts. The
  page drawer of the dashboard compares texts.
- Pictures from a source have no names in a release, so `release diff` says only whether the stored files differ. A
  picture shown twice and now once is not noticed.
- Cache work that was left while no cache is configured stays pending for good. There is no command to drop it.
- Page previews of one site wait for each other for 2 minutes, then are refused (`PREVIEW_BUSY`). Try again.
- A site has at most about 18,800 pages: a release record over 12 MiB is refused (`RELEASE_RECORD_TOO_LARGE`), without
  an early warning.
- **Large sites with project folders take seconds for each preview or publication, also of one page:** every
  operation copies the content of project folders and reads every page. With 5,000 pages and 10,000 pictures in
  project folders that is about 6 seconds on one laptop, and about 8 for the first preview and the first publication
  after a release of code. The time grows with the number of files.
- A synced source (Git, Drive, Docs, a sent project folder) is not copied: a preview or publication reads its snapshot
  where it is and opens only the pages it builds. The same 5,000 pages from snapshots take 1 to 1.5 seconds for one
  page on that laptop. It still grows with the site, slowly: the list of the snapshot's files is read whole, and one
  small cache file is opened for each page, two on a site with several sources. The first preview and the first
  publication after a release of code or an update of Foliwake read every page once: about 4 seconds there.
- `foliwake dev`, `page check` and `page changes` on a site with several sources still link every file of the synced
  ones for each run.
- A file of a synced source that somebody changes or removes by hand on the server is noticed only when its page is
  built: the page is then read as it is, and the log of the server names the file. No command repairs it. A sync with
  nothing new keeps the snapshot as it is. A removed file comes back with the next sync after any change in the
  source. A file that was written over stays damaged in every later snapshot, until that very page changes in the
  source. To repair it by hand, stop the server, remove `sources/<source>` and `objects` in the site's state folder,
  start it and sync the source: both, or the damaged bytes come back. Tried on a site with one source.
- The website history shows pictures, but no data files, videos or downloads.

## Releasing code {#code}

- **A push to `main` can put edits live that nobody published.** With `codeRelease: auto`, the default, a deployment
  builds every live page from its current source and releases it when the checks pass. Changed text does not stop it.
  Set [`codeRelease: manual`](/guide/code-rollout#automatic-or-by-hand) to look first.
- **A new site can be stuck when the server stops during its very first push** (`PUSH_BUSY`, `SITE_NOT_ADOPTED`). Run
  `code prepare` on the server and then `foliwake operation recover`. Without code on the server, make a new site.
- **A site without a repository has its code history only with its author.** Keep it in Git.
- Branch previews show the branch's code over the shared preview. The pages are not built again on that code.
- The server fetches code over HTTPS only, with a read token `<SITE>__CODE_TOKEN` for a private repository. No SSH keys,
  and no password or query in the address. `credential list` does not show the token.
- Only a commit on the allowed branch is released, named by its SHA (for `code deploy`, the full one) or as that branch.
  Tags are refused, and the repository must be reachable at each deploy.
- Only the owner of the installation can give a site its repository later (`foliwake site set code.repository <url>`).
- Work on a site's code takes turns. After 2 minutes, or 10 for `code deploy`, a request is refused (`CHECKOUT_BUSY`):
  run it again. Do not let two sites share a code folder.
- A damaged checkout is not repaired. Delete `sites/<site>/frontend` in the data folder and deploy again.
- A branch deleted from the repository leaves its commits on the server for weeks, with no fixed end. Do not rely on it
  to remove a secret: revoke the secret.

## Storage {#storage}

- <a id="storage-move-large-files"></a>**A site with a file over 256 MiB, or with a [media catalog](#media-catalog),
  cannot be moved to other storage.** It is refused before anything is copied (`STORAGE_MOVE_OBJECT_TOO_LARGE`). When
  such a file appears during the move, the move stops: keep the present storage and cancel it.
- **After the switch, look for `STORAGE_MOVE_LATE_LARGE_FILE`**: that file stayed in the old storage and must be added
  again.
- **A Cloudflare Worker goes on reading the old bucket** after a move, until you change its settings.
- **A cancelled move or a stopped reset waits up to a minute** for late deletes. A storage service that applies one even
  later could remove a new file ([#74](https://github.com/foliwake/foliwake/issues/74)).
- **`foliwake site reset-storage` empties the bucket** and leaves live without pages until you publish again. When it
  stops, run it again; until then the site refuses code (`SITE_RESET_UNFINISHED`).
- A move is started in **Settings › Storage** only. Cancelling it, moving back and removing the old copy have no control
  there and no command: they are API calls (`sites.cancelStorageMove`, `sites.removePreviousStorage`). Until the old
  copy is removed, the site cannot move elsewhere.
- Only sites that the server keeps in its database move. Every file is read back to check it, and AWS S3 bills that
  traffic.
- We test on SeaweedFS and the server's disk. AWS S3, R2 and MinIO are not verified for every upload path.

### Storage graph {#storage-graph}

What [the graph](/guide/configuration-storage#storage-graph) does not say:

- It draws what the records name, never what the bucket holds. Files that nothing names are not found, so it is no list
  for a clean-up.
- It checks presence and size. It verifies the directory of redirect parts, but damage inside a part
  can go unnoticed if the size stays the same. A redirect table with all 128 parts uses 129 of the
  graph's 300 presence checks, including one for the root, even when you select just one page.
- It does not show code releases, query indexes, sitemaps, lookups or the versions of collection entries, and draws no line from
  a picture of Media to its stored copies.
- It shows at most 5 pages, 300 checked files and 32 versions back, and stops after 10 seconds. It says what it left
  out. When the live version cannot be read, it shows nothing.
- It serves one request per site and two per server at a time. The next is told to wait.

## Delivery and caches {#delivery}

- **A preview that others can reach needs HTTPS and a token.** Storage, backups, HTTPS and access protection are the
  operator's part.
- **`FOLIWAKE_HOOKS_ALLOW_PRIVATE=1` opens your private network to the hooks of every site.** Leave it unset on a server
  that several organisations share.
- **Deploy the two Workers from the same commit, one right after the other**, and roll back both. While they differ,
  pages answer `503`.
- A picture or data file of a preview can be read by its hash through the Worker's read broker if the delivery Worker
  itself is taken over. Files that are only downloaded cannot. Public addresses answer `404` until a page is live.
- A Worker serves one site per deployment, no file over 100 MiB unless `MAX_ASSET_BYTES` says more, and needs you to
  build and operate it. No other CDN adapters exist.
- After a restart, the first request for a picture or file that only an old version has can be slow, and answer `503`
  once behind Varnish. Try again. A Worker looks through 100 versions a request and answers `503` until it has found the
  file; when it is restarted, or very many old files are asked for in turn, it may begin again and answer `503` many
  times ([#102](https://github.com/foliwake/foliwake/issues/102)). To be sure of an old file, publish a page that links
  it.
- **The memory of a server grows with the number of publications.** An origin remembers every file that some live
  version listed, and the website history every version it has shown. A restart empties both. Site releases are never
  deleted.
- **Large versions that are being read at the same moment have no common limit.** Only what a server keeps afterwards is
  limited. On a site of 20,000 pages each version takes about 52 MB of memory while it is read; ten requests at once,
  also for the same version in the website history, take about 520 MB, and the search for one old file reads up to
  eight at a time, about 420 MB. Give the server of a large site memory for that, or put a CDN in front of it.
- A page is cached once for each query string: `/a?x=1` and `/a?x=2` are two copies. Limit floods of invented addresses
  in your proxy.
- A CDN in front keeps a copy of a file for every prefix it is asked with. Let it pass only the [prefix of your
  site](/reference/site-settings#delivery-assetprefix).
- The [sitemap](/guide/sitemap) has no dates, pictures or languages, and always lists every open page: single pages
  are left out with `robots: noindex`.
- [`languages`](/reference/site-settings#languages) matches the languages of a page by their address (`/prices` and
  `/de/prices`), and each page needs its own `lang`. A translation with an address of its own (`/de/preise`) is not
  matched: no page field such as `translation_key` is read yet.
- The [other languages of a page](/guide/languages#switcher) are told to the site's code in the
  page's `<head>` only. The plain body (`.plain.html`) and `@foliwake/next` do not carry them, nor do website history,
  the author's view of one document and the Drupal review links. `foliwake dev --remote` passes on what the remote
  page says. The engine makes no language switcher; the guide has a block for one.
- A preview tells the site's code of every page of the preview, also one that the access rules close on live, and of
  pages that are not published yet: a link of the switcher that works on a preview can lead nowhere on live until its
  page is published. While code with `languages` waits to be released, the preview is composed with the live code
  and has none of this; `foliwake dev` and a branch preview show it.
- After an emergency deny, or when a purge fails, a kept copy of a page can name a counterpart that was closed for up
  to 5 minutes, longer in Varnish or a CDN while the origin is down. An operation that refreshes more
  than 100 addresses refreshes all HTML instead: a page in 100 languages does, together with one more page.
- The pages that `languages` leaves out are named by the dashboard, by `foliwake dev` and, from 0.33 on, by the
  `foliwake` command line after a preview, a publication, a code release and a rollback; their results have them in
  the field `leftOutLanguages`. `foliwake page check` does not warn of such pages.
- That field counts the pages of its operation, not of the site. A preview looks at every page, and so does an
  operation that brings other site code: a code release, a publication with new code, a rollback to a release with
  other code. Any other publication, unpublication or rollback looks at the pages it changes. So a rollback can name
  fewer pages than the publication of the same release did, while as many pages are left out on live. For the
  number of the whole site, build a preview.
- [`robots: noindex`](/guide/sitemap#noindex) is the only word of the field that does something: `nofollow` and the
  others are not sent, and a misspelt word is not reported. A Google Docs document and a Drupal article have no front
  matter that an author writes, so the field cannot be set in them: only a path mapping rule of the source can add it,
  which is not tried out for these two sources.
- Right after a server or Worker is updated, a cache can send its copy of a page that already had `robots: noindex`
  without the header for up to 5 minutes: a Worker's cache, a Varnish or a CDN in front. Whoever asks again after
  that gets the page with the header, also with a copy of their own.
- [`robots.txt`](/guide/sitemap#robots-txt) is served only when the site code has the file; Foliwake writes none by
  itself, also for a site with a sitemap. Each request for it reads the storage up to 4 times (7 on a Worker), and
  no cache keeps the answer. A redirect row from `/robots.txt` is passed over without a word while the code has the
  file. `foliwake dev` and the
  preview host do not serve it, `release diff` does not tell when a code release takes it away, and the dashboard
  does not show it.
- The sitemap knows only `access.yaml`. Pages that your app or proxy protects are listed unless they are closed there.
- While an emergency deny is in force on a Worker, the whole sitemap answers `403`.
- A code-only rollback needs the live release's settings to compare compilation policies. If those settings
  are damaged, roll back the whole version (`release rollback`). Only older releases read the captured
  `site.yaml` for that comparison. Full verification still checks every file of the target release.
- `foliwake docker install --cache varnish` listens on a port of its own. Your proxy must send the live hosts there.

### Redirects {#redirects}

- [Redirects](/guide/redirects) allow 100,000 rows per site across all languages and up to 32 tables.
  Up to 1,000 rows can be prefix rules. The combined compiled limit is 24 MiB. Input limits apply separately.
  [Split large sources](/guide/redirects#split-a-large-import) before syncing. Splitting cannot raise the site limit.
  The fixed source folder can be up to 40 segments deep. One star captures whole
  segments. Only a final `.html` or one literal last segment can follow it. Reordering segments, removing
  dates or converting numbers to names needs exact rows. Moves are manual and destinations stay on site.
- Prefix rules and large exact tables require readers that support parts. A cold redirect lookup reads
  the root and at most one of 128 parts. A part allows 8,192 sources and 2 MiB. An unusually uneven
  distribution can reach a part limit first. A missing or damaged part makes lookups in its group fail
  with 503. Other addresses can keep working. Republishing a page at the same address can miss the damage.
- If even one part is missing, the next publication that fully rechecks the existing table leaves out
  **all redirects**, including those in healthy parts. The pages can still go live. Check the warning.
  Sync the sources and preview redirects again. If review cannot read the live table, restore it from
  backup before comparing and publishing the new preview.
- On partitioned tables ordinary lookup misses use `no-store`. Content, code and table changes purge
  all mutable entries. A missing page target can affect any part. Removing a page or changing its path
  can require a full scan, as can review, inspection of lists and rollback. Storage latency matters.
  Coverage uses representative spellings and cannot enumerate every old address.
  List, check, review and rollback keep a result between its pages in one server process, four results and
  96 MiB at most. An eviction, a restart or a second process repeats the scan, and a larger result repeats it
  once for each part that fits. A following page of a check notices an edited working file by its size and
  times, not its bytes, and a changed credential only on a new first page.
  On a warm reader, two misses can cost different numbers of reads depending on which parts are cached.
- Simple folder moves share page counts. Inspection checks up to 32,000 individual candidates per table.
  When `pagesAtLeast` is true, `pages` means “at least” that many matches among `candidatesChecked` candidates.
  Changes beyond that sample can go unreported. Test important addresses individually.
- The dashboard shows the tables, problems and rows of a site and tries one address at a time. It cannot preview, publish
  or roll back a table, and its publication dialog and rollback plan do not mention redirects. Use the
  [`foliwake` command](/guide/redirects), from 0.32 on, or the server API for those steps and for lists of addresses.
  `foliwake preview --redirects` and `foliwake publish --redirects` need a folder that is linked to the site. Outside
  such a folder they say that the link is missing, also in the engine's own `foliwake`, as `foliwake docker exec` runs
  it; with `--config`, `--site` or `--content` the line is the engine's own command, which does not know the flag.
- With both releases present, Redirects opens with three list requests and a separate source check.
  The displayed list supplies one count. Refreshing with a search needs a fourth list request for the
  unfiltered count. Each request can scan the whole table. Search is case-sensitive.
- If the lists and source check disagree on releases, the screen retries twice. If they still disagree,
  it warns you and keeps any previous results for the same question. **Try an address** reads the releases
  separately. Press **Read again** after publication finishes.
- With access rules, rows at closed addresses stay hidden from every account. Older servers may omit the
  hidden counts. In that case zero visible changes cannot establish that the tables are identical.
  Folder rules without a fault are not listed among the notes.
- A normal sync reads tables declared by live code. If new code adds a table, the first release can keep the
  previous redirects, or none on a new site. A standalone `foliwake code release` can do this without returning
  `redirects.accepted: false`. Check the live rules after releasing code.
  - **Project CSV.** In a linked folder, run `foliwake preview` and `foliwake publish --redirects` once more after the
    setting is live. The npm CLI newer than 0.33.0 says so before you publish, when it can tell.
  - **Connected Google Sheet.** Project preview does not sync the sheet. Before releasing code, run
    `foliwake source sync --source news --code cd_…` with the source name and prepared code ID, then rebuild the
    preview. After a release that kept the old rules, sync the sheet against live code with
    `foliwake source sync --source news`, run `foliwake preview --redirects`, check and `foliwake publish --redirects`.
- Split address lists into requests of at most 1,000 addresses and 1,000,000 bytes. Stored tests cannot see
  listener restrictions. Verify the result on the site as well.
- Some older previews kept only examples of omitted rows. If the server cannot show them all, refresh the
  table in preview before confirming publication. A preview on different code needs a code release first.
- Older previews lack saved replacements for occupied rows. Refresh the table before taking a page off live
  with its redirect. The server keeps omitted line numbers and eligible replacement rules with their page IDs
  in private state indefinitely, each distinct set once.
- The server checks only its own listeners. List Workers and reserves in `FOLIWAKE_REDIRECT_ORIGINS`, and test the real
  address.

### Header, footer, icons and link previews {#head-and-chrome}

- **Taking a page off live does not warn that the navigation links to it.** The link answers `404` until you edit the
  navigation ([#20](https://github.com/foliwake/foliwake/issues/20)).
- **An emergency restriction on a header or footer page does not reach copies that caches already have.** Purge all
  HTML.
- A page that you review with a new navigation goes live with the old one, unless you publish the navigation too.
  Nothing says so yet. A `header` or `footer` that names a missing page gives no warning either
  ([#21](https://github.com/foliwake/foliwake/issues/21)).
- Link previews need the site's public address (`liveUrl`), and are left out in the preview. Pages from Google Docs and
  Drupal use the site's picture, or their first one with [`pageImage: first`](/reference/site-settings#page-image).
- **[`pageImage: first`](/reference/site-settings#page-image) takes the first picture, whatever it shows.** It does not
  look for a better or a larger one, and does not crop. Name another with `image:` on the page. A page cannot say that it
  wants no picture; mark its pictures as decorative, `![ ](…)`, where they are.
- **Nothing lists the chosen pictures but an index with `image.src` or `image.srcset`.** `foliwake release diff` says of
  a page with only another chosen picture that something else differs, and an automatic code release does not wait for a
  review of them.
- **`image.srcset` in an index is empty for pages published with an older version**, until they are published again.
  There is no command that adds only the sizes: publish the pages, or build them all with a
  [migration](/guide/code-rollout). An index does not give the width, height or description of a picture.
- A preview does not warn that `image.srcset` will be too long on live, which needs a CDN with a very long host name.
  The publication is refused then, and live stays as it was.

### Pages in an app {#embedding}

- An app gets pages without a `<head>`: it reads extra page fields from a query index.
- The new-project starters have no blocks module for apps. Name it in `components/components.json` or `site.yaml`.
- An app hook takes two commands, the setting `cache.providers` and its secret as a credential.

## Author view and extension {#author-view}

- Only Google Docs documents of a Drive source with `"docs": "read"` can be viewed (`VIEW_UNSUPPORTED` for others). A
  document that no sync has read is not found by the extension: sync its source.
- A view uses the live code, shows no header or footer, and does not check links to other pages, taken addresses or
  picture files. The preview does.
- When the source's Google account can only read a document, each reload reads it in full and is slower.
- The dashboard has no link to a view. Use the browser extension or [the
  address](/guide/preview-publish#see-a-document-as-a-page-author-view).
- When the server stops during a page preview, the operation says that nothing was started, although the source may have
  been read again. Run it again.
