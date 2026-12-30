# Preview and publish

## From an edit to a live page

Preview is a rehearsal. Publishing selects which reviewed pages become live; other edits stay out of the live release. The diagram shows a valid review path, not automatic approval merely because someone opened a URL.

<Diagram name="preview-publish-flow" alt="Six steps with two edited articles: edit A and B; sync and preview show both; review and select only A; publish A, the version you reviewed, refused if anything changed since; the new live version holds A's new text, B unchanged and the same code; A is cleared from the cache and visitors see it." />

Content publication keeps the current live code selection. If that code no longer matches the reviewed pair, publication must pass its version checks rather than silently substituting code. Releasing new frontend code is a separate operation; see [roll out frontend code](/guide/code-rollout).

## Commands

The `foliwake` command comes from npm (`npm install -g foliwake`). Run these in the project folder that is linked to your
site, as in the [quickstart](/guide/quickstart):

```bash
foliwake preview                    # sends content/ and the code of the last commit; prints the preview's address
foliwake release diff               # how the preview differs from live; changes nothing
foliwake publish content/index.md   # that page; without a path, every page the preview changed
foliwake site status
```

`publish` lists the pages and asks first. It publishes the preview that your last `foliwake preview` made, and is refused
when the preview changed since; `--expect <sr_…>` names a preview you reviewed elsewhere.

**New code goes live with the pages.** When your last commit has site code that is not live yet, `publish` asks once and
releases that code for the whole site, also when you named one file. It refuses if another live page has edits that you did
not choose. When code from a push to `main` [waits in the preview](/guide/code-rollout#while-new-code-waits), only the pages
go live, on the current live code, so they can differ from the preview; `--with-code` releases both.

`foliwake preview` needs the role `admin` or `developer`, because it sends code. Authors have other ways: see
[what authors can use](/guide/accounts#what-authors-can-use).

**Pages from Git, Google Drive, Google Docs or Drupal** come with a sync. After it, use the
[dashboard](#use-the-dashboard), or the command line inside the server's container, which takes page IDs:

```bash
foliwake source sync --site mysite
foliwake docker exec -- preview --site mysite
foliwake docker exec -- publish home --site mysite --expect <sr_… from preview> --wait
```

`foliwake docker exec` works on the computer that runs the server. If you run the engine from a checkout, write
`pnpm foliwake` for `foliwake docker exec --`.

`preview` saves valid drafts to the preview channel. `publish home` selects only the page with `id: home`; other edited pages remain drafts. `--expect` binds publication to the preview release you reviewed and the code you saw it with; copy the release ID printed by `preview`, which means the page as the plain preview host shows it. A branch host shows other code, so its pages answer `X-Publish-Expect: sr_…@cd_…` instead: pass that value, and publication is refused unless that code is the code going live. A preview made with `preview --code` is refused too, until that code is live and the preview is prepared again. Snapshot-based sources require this check. `--wait` waits for cache invalidation within a bounded timeout. A confirmed publication can succeed while cache refresh remains pending; visitors may still see the earlier version. Preview is protected when exposed beyond loopback; use HTTPS and a configured preview token. Keep `dev` local as well.

To remove a live page or restore an earlier full release:

```bash
foliwake page unpublish home --expect <live sr_id>
foliwake release rollback                                 # one step back: shows what changes, then asks
foliwake release rollback <sr_id> --expect <live sr_id>   # or a release you name
```

Without a release, `release rollback` undoes the latest change to live, like **Undo** in the dashboard: the release that was live before the current one becomes live again, as a new release. It lists the pages that come back, are taken off live, change or move, and whether the code changes, then asks; `--yes` acts without asking (required in scripts) and `--json` without `--yes` only prints that plan. Because it undoes the latest change, running it again after a rollback undoes the rollback. It expects the live release it showed, so it is refused if live changes while it asks (`@foliwake/cli` 0.14.0 or newer). With a release, name the earlier one (`site status --json` and **History** show them); `--expect` is the live release you saw, so a rollback never drops a release nobody looked at. A full rollback restores that release's content **and** code; it does not edit working source files.

## Keep old addresses

A full preview includes the [redirect table](/guide/redirects) when the site has one. Publishing selected pages
keeps live rules that still have a destination and do not hide a page. To publish table edits alone, use the server's API: the dashboard and the command line have no control for it. A release of new code can put a changed table live too, when the preview shows no open question about it and the person may publish pages; check the redirects before you release.

## Remove a page from the preview

`page unpreview` takes one page out of the preview by its path; live is never touched:

```bash
foliwake page unpreview --path /old-draft --expect <preview sr_id>   # or --latest-preview
```

A page that is not live leaves the preview. A live page with an unpublished edit shows its live version in the preview again (the preview follows live wherever it has no edit of its own). A page the preview already shows as it is live is refused: `page unpublish` takes it off both. When a content source still has a file for the page, the result warns that the next full preview brings it back: delete the file in the source, or exclude it with an `ignore` mapping rule. Refused while new code waits in the preview, and when the preview is not the one you expected — also when another preview is saved before this one commits (it is never applied to the newer preview: look again and run it again).

It is a separate command rather than `page unpublish --preview`: unpublish names pages by ID and expects the live release, unpreview names a path and expects the preview release.

## A source file deleted and uploaded again

With file-ID identity (Google Drive), a file deleted and uploaded again is a new file. When it lands at the same place and the old file is gone, the sync keeps the page: the new file feeds the same page ID, address and live version (warning `SOURCE_PAGE_REPLACED`), and you preview and publish it as an ordinary change. When the sync cannot tell (the file went into another folder, or the old one is still there), let the new file feed the published page yourself:

```bash
foliwake page replace --path /lessons/signs/ru --with <Drive file id>
```

It shows the plan (the page, the file that feeds it now, the new file and the path it reads as) and asks before it changes anything (`--yes` in scripts). Then sync the source; live changes only when you publish. Every replacement, automatic or by the command, is recorded in the state database (`page_replacements`).

## Blocks the code does not know yet

A page that uses a site block the code does not define (or content its definition does not accept) does not stop a sync or a preview of the other pages. In the preview the page shows a box "Block :::name cannot be shown with this code" with the reason, and the sync and preview report it as a warning on that page. Publishing that page is refused with the error, and a release of new code (`migration commit`, the dashboard's **Release**) refuses a preview that still shows such a box. Markdown mistakes (an unclosed `:::`, a nested block) are errors as before.

## See a document as a page (author view)

An author who edits a Google Docs document can see it as a page **now**, before any sync or preview:

```text
https://<site>.<preview domain>/_foliwake/view/<document id>
```

`<document id>` is the ID in the document's address (`docs.google.com/document/d/<document id>/edit`). The browser
extension opens this address with its **View** button; it can also be opened by hand. The page is compiled with the
site's live code and shown in its page shell, with a banner of the page's problems (each with the line of the
generated Markdown and the element of the document where it is). Images load from the document as the browser asks
for them. Add `?fresh` to read the document again even when it has not changed; `?tab=<tab id>` picks a tab of a
document with several tabs.

Nothing is saved: no sync, no snapshot, no preview release. A view cannot be published; **Preview** and **Publish**
work as before. A view checks the page alone: links to other pages, page paths taken by other pages and image files
are checked by preview.

Who may open a view: an account with access to the site (any role), signed in through the preview hand-over (the
browser is sent to the dashboard's sign-in once and comes back) or with a sign-in key (`Authorization: Bearer
fwk_…`, as the browser extension and the CLI have). The site's shared preview password does not open a view, since it
does not say who looks. Over core the same view is `authors.view` (and its images `authors.viewMedia`).

The document must be in the folder of one of the site's sources (a `google-drive-markdown` source with
`"docs": "read"`); any other document is "not found". The first view of a document takes about half a second to a
second and a half (Google's answers), a second view of an unchanged document a few tenths of a second.

## Use the dashboard

The dashboard is part of the server: with the Docker package it is at the server's address (`http://localhost:8080`
by default; `foliwake docker link` prints a sign-in link). See [accounts, roles and sign-in](/guide/accounts).

**Who sees what.** The screens below manage the whole installation, so only the owner, or another account with authority
over the installation, sees them. Every other account, also an `admin` of an organisation, has **Signed-in computers**
and, except authors, **Members**. Admins and developers work with the `foliwake` command, as their
[role](/guide/accounts#roles) allows; for authors see [what authors can use](/guide/accounts#what-authors-can-use).

A site has six screens in the rail on the left: Pages, Media, Sources, Code, History and Settings. The site switcher at
the top changes the site and remembers the last one; **All sites** and **Members** are under **Installation** at the
foot of the rail. The account menu at the top right holds the theme, your signed-in computers and **Sign out**. On a
phone the rail opens from the menu button.

- **Pages**: each page in the project, the preview and live. **Update preview** builds the preview, **Select
  changed** picks the pages that differ from live, **Publish N pages…** confirms and publishes them. A newer preview
  clears your selection; a stale confirmation is rejected rather than publishing an unseen version.
  Step 1 counts the pages waiting: edits in the sources, pages already fetched (`foliwake source sync`, a push)
  that the preview does not have yet, and pages marked **Data updated**, which show an older version of a file in
  Media or older data of a collection. A marked page that an update would not change is not counted: one that is in no
  source any more (the preview shows it as live has it), or one that keeps the collection data of live while new code
  waits. When it cannot be told which pages have newer data, step 1 says so and the update stays possible. The result of **Update preview** counts the pages it changed against the
  previous preview (against live when there was none); Pages shows one result at a time, the newest.
- **Header and footer pages** (site chrome: `chrome` in `site.yaml`) are marked «Header — on every page» or «Footer
  — on every page». They have no address of their own, so their links open a page that shows them, and the
  confirmation says that publishing one changes the header or footer of all live pages. The page drawer marks the
  lines that differ between live and the preview.
- **History** › **Versions**: every published version, numbered (version 1, 2, …); **Open website** shows the whole
  site as it was. **Make this version live** makes an earlier version live again, its pages and its frontend code,
  as a new version. **History** › **Activity**: what runs and ran on the site (syncs, previews, publications, code
  deploys and releases). One that seems to have stopped has [**Finish it**](#finish-what-stopped-halfway).
- **Code**: the live frontend code, new code waiting under **Next release**, the release policy, and **Make previous
  code live…**.
- **Media**: the site's pictures, recordings, videos and other files by name, with folders, tags and every version.
  **Upload pictures** takes pictures only; add other files with `foliwake asset add`. It tells you about
  copies of pictures you already have before anything is sent. **Replace…** adds a version, **Restore** shows an earlier
  one again as a new version, and **Rename or move…** keeps the old path working. Originals of
  pictures are private; any other file is public once a page that links it is published: whoever has its address can
  download it, even if the page is restricted.
  - The list is ordered **By name** or **Newest first**: by the time each picture was added,
    replaced or restored. **No alt text** shows the pictures nobody described yet; those marked as decoration are not
    among them. Only the box **Only decoration** marks one: clearing the text leaves the picture without a description.
    **Every kind** narrows the list to pictures, recordings, videos or another kind of file.
  - <a id="media-on-no-page"></a>**On no page** shows the files that no page of the live site and no page of the preview
    shows or links, the largest first. Those with a current version of the last seven days stand apart: their page may
    not be previewed yet. It goes together with a folder, a kind and a tag, and is kept in the address; the search,
    **No alt text** and the trash do not go with it. The line above the list says how many pages were looked at, and
    **What was not looked at** names the places where such a file may still be in use: collections, data fields,
    narration, the code of the site, branch previews, drafts, former releases, addresses written by hand. To
    stand on no page does not mean to be of no use. When the live site or the preview cannot be read, there is no list.
    The filter needs the right to read the pages of the site ([limits](/reference/limitations#media-unused)).
  - **Move to trash…** takes a picture out of the lists, as long as no page of the live site or the preview shows it; else
    those pages are named. Below the folders, **Trash** shows what is there, and **Restore from the trash…** brings a
    picture back with its names and versions ([more](/guide/writing-content#media-trash)).
  - A file dropped on the open details of a picture is offered as its next version: you see both before you save. A file
    dropped on the list is a new picture.
  - **Look closely**: a click on the picture opens it over the whole window. Zoom with the buttons, the keys `+` and `-`,
    a pinch or the wheel with `Ctrl`; drag it to move. The left and right arrows go to the next picture of the list, up
    and down change the version in the same place, and **Compare versions** puts two side by side, as
    large as each other on the screen, each with its own zoom. A picture larger than 1600 pixels is shown reduced, and
    the window says so.
  - **Where it stands**: the pages of the live site and of the preview that show the picture, and which version each
    shows. A new version is in the catalog at once; the pages that use the picture have to be previewed and published
    to show it. A page that is no longer in its source is marked: a new preview does not change it. A page that was
    never previewed is not listed.
  - The arrow beside each version downloads the original file as it was uploaded.

  A page shows a picture by its reference, `asset:<path>`, which the details of the picture let you copy
  ([limits](/reference/limitations#media-catalog)). The first upload starts the site's media
  catalog; after that the site's storage can be neither reset nor moved for now.
- **Sources**: add and check content sources. **Settings**: the preview token, storage and more.

### Undo a publication, take a page off live

- **Undo**: the result of a publication on Pages offers **Undo (make version N-1 live)**: the version before
  this publication becomes live again.
- **Make this version live** on History does the same for any earlier version.
- **Take off live…** in a page's details removes that page from live; the preview and its source are not
  changed, so publishing it again brings it back.

Each one asks for a confirmation first. A rollback's confirmation lists every page that comes back, is taken off
live, changes or moves, and says whether the frontend code changes too; it names the live host. Each one expects
the live version the screen showed: if live changed in the meantime (another publication, another person), the
server refuses it and nothing changes, exactly like `--expect` of `foliwake release rollback` and
`foliwake page unpublish`. Every change is a new version in History, with who asked for it.

A header or footer page (shared by every page) can be taken off live too, but its confirmation says that it
removes the header or footer from every live page and asks you to tick that you understand before the button
works.

Accounts that do not see these screens use the command line. Making an earlier version live needs an admin, or a
developer with live access; taking a page off live needs a role that may publish:

```bash
foliwake release rollback                              # the Undo: one step back, asked first
foliwake release rollback <sr_…> --expect <live sr_…>  # Make this version live
foliwake page unpublish <page> --expect <live sr_…>
```

## Publish from Drupal

The Drupal editor integration adds **Save and update preview**, a version-specific review page and a confirmation form in Drupal. The preview toolbar's **Publish to live** link opens that form; it does not publish on click. Related article lists are selected explicitly.

See the [author walkthrough](/guide/drupal-publishing) and [developer setup](/guide/drupal-integration). The existing dashboard workflow above remains available without the Drupal module.

## Release frontend code

Code comes from a clean commit of the configured frontend Git repository. It goes live through the preview, together with every page rebuilt against it:

```bash
foliwake code prepare --rev <sha>                    # prints cd_…; live and preview unchanged
foliwake migration prepare cd_… --rev <sha>          # every live page rebuilt in preview; live unchanged
foliwake migration commit --expect sr_…@cd_…         # code and pages live as one release
```

See [roll out frontend code](/guide/code-rollout) for the whole flow and [branch previews](/guide/branch-previews) for branches. Review the preview between the last two steps; the dashboard's **Code** screen shows the waiting code, its commit, the pages whose text changed since live (they go live with the release) and a **Release** button. Once it is turned on, the workflow of a frontend repository does this on every push to `main`. **By default it also releases**: when the automatic checks pass, the new code goes live at once, with the current text of every live page, also edits nobody published. Set `codeRelease` to `manual` to release by hand ([automatic or by hand](/guide/code-rollout#automatic-or-by-hand)). `code release <cd_id> --latest-live` still switches code alone while keeping live content, for emergencies. `foliwake code rollback <previous_cd_id> --latest-live` restores earlier code without changing content. `foliwake branch bootstrap` and `foliwake branch update <branch> --rev <branch> --latest-selection` create code-specific branch previews; the branch's preview still uses the current saved draft content.

`operation recover --wait` has a bounded wait too; exit code 3 means cache work remains pending for a later attempt. You can set `--wait-timeout <seconds>`.

### Finish what stopped halfway

An operation can stop before its end: the server restarted, a command was killed, the storage did not answer while
live was being written, the cache refused its update. Wherever the dashboard says that one seems to have stopped
(**Pages**, **Code**, **History** and its **Activity**, and a removal on **Sources**), it offers **Finish it** to
everybody who may update the preview:

- It finds out how far the operation got, closes it, and sends the cache updates that still wait. No operation is
  started again. One that did not go through is closed as failed, with the reason.
- **It can change live.** When a publication, a rollback, an unpublish or a release stopped on its way to live, nobody
  knows yet whether it arrived. If it did not, finishing may bring it live now, as it was confirmed then. The
  dashboard asks first and names each of them: the pages, the version, the commit of the site code, and whether redirects change with it.
- Your yes covers exactly that list. When another one stops meanwhile, nothing is done, and you are asked again with
  the new list. When the list cannot be read, the dashboard offers no button and says why.
- It covers the whole site: everything else of the site that stopped is closed too. An operation that still holds the
  site is left alone, also when it looks stopped.
- It goes on when you close the page. If another operation holds the site from the start, nothing is changed: wait
  until that one ends, and try again. If something gets in the way later, part of the work may be done; the dashboard
  reads again what is recorded and tells you that.

`foliwake operation recover --wait` does the same for the same site, but it does not ask: whatever stopped on its way to live may go live. Three cases need it, because the dashboard cannot decide them
safely:

- What may go live cannot be read.
- The site stays in use although nothing runs: its lock is held by a process on another host name, for example in a
  container that was replaced. Make sure that process is gone, then run `operation recover --break-lock --wait`.
- A preview or publication of this server is past its deadline and does not end. The server itself still holds the
  site for it: restart the server, then run the command.

See [troubleshooting](/reference/troubleshooting) for state and storage failures.

## Move the whole site to new code or a new default dialect

Most changes are page by page, but changing `authoring` in `site.yaml` on a site with live pages is not: promoting such code is refused (`AUTHORING_DEFAULT_CHANGED`) and names this procedure. The same procedure rebuilds every page against any new code before it goes live.

Update the site code first. Then:

```bash
foliwake code prepare                          # prints cd_…
foliwake migration prepare cd_…                # prints sr_…; live does not change
# review the whole site at its preview address
foliwake migration commit --expect sr_…@cd_…   # prints the release to roll back to
```

On a site with connected sources, if a sync rejects content that is valid only under the new code, run `foliwake source sync --code cd_…` between the first two steps. It checks that sync against that code and, on a site with collections, also reads the tables that code names ([adopt collections](/guide/structured-content#adopt)). Until the commit, a plain `source sync` checks against live code and can refuse the same content. `preview` uses live code only until `migration prepare` has made its preview; after that it keeps building on the new code.

`migration prepare` rebuilds every live page. A missing or invalid source stops it, so fix the page or name it with `--remove page-a,page-b`. Pages that are not live stay out unless named with `--add page-c`. If live or the preview changes before the commit, the commit is refused: prepare and review again.

To go back, run `foliwake release rollback` right after the commit (one step back, asked first), or `foliwake release rollback <sr_id> --expect <live sr_id>` with the release before it. It restores the old content and code together. `code rollback` across a default change is refused.

## When does a visitor see the new version?

The storage commit and cache refresh are separate events. A failed purge leaves publication committed and retry work pending; it does not restore the old release. The normal selected-page flow targets affected URLs. Code changes and other pending operations may require broader invalidation.

<Diagram name="publication-cache-flow" alt="Publishing saves version 2, then makes it live. For a while the delivery service answers version 2 while the cache may still show version 1. If clearing the cache succeeds, only the changed pages are cleared and the next request gets version 2. If it fails, version 2 stays live and recovery tries the clearing again; a Cloudflare Worker cache is at most 5 minutes old anyway. Code and pictures never change, so they are never cleared." />

Refresh has immediate and delayed final phases. The diagram simplifies those phases into one refresh step. It does not imply every browser or CDN location changes at the same instant.

## When the cache configuration changes

Publication and cache refresh are separate responsibilities. Foliwake remembers whether a publication needed a cache refresh **before** changing the live pointer. Restarting with different settings does not rewrite that decision.

| Situation | What happens |
|---|---|
| No cache is configured when publishing | The publication completes without queuing a refresh. Adding a cache later does not create work for that publication, including after crash recovery. |
| A cache is configured, but purge fails | The release is live at the delivery service. Refresh work stays pending; cached visitors may still see the earlier response. |
| The cache configuration is removed while refresh work remains | The work stays pending. It is neither discarded nor reported as successfully purged. |
| A cache is configured again | Use **Finish it** in the dashboard or run `operation recover --wait` to retry the retained work against the site's currently configured cache, even if its endpoint changed. |
| Old records do not say whether a cache existed | Keep them pending without a cache; with a cache, process their recorded invalidations. Foliwake does not guess from timestamps. |

A configured cache with a missing purge credential is a failure to refresh, not evidence that no cache exists. Restore its credential and retry.

While no cache is configured, `operation recover --wait` reports retained work promptly and exits with **code 3**. The jobs can remain stored indefinitely, but the command does not wait indefinitely for an operator to configure a cache. There is currently no command to explicitly retire these jobs. Do not delete the state database to clear the warning.

## Recovery after losing or restoring state

The published releases live in object storage, but pending refresh jobs live in the local state database. A new database or an older backup may not know about releases already committed to storage.

Recovery creates one all-HTML refresh operation for the unexplained history. It cannot infer whether those releases needed a cache refresh from today's configuration. With a cache configured, the refresh is recorded for that cache, or for each of several. Both refresh phases remain pending if no cache is configured.

<Diagram name="state-recovery-flow" alt="Recovery compares Foliwake's records with the bucket and records one refresh of every page, now and once more a little later. While no cache is configured the work stays pending and repeating recovery adds nothing; once a cache is configured, recovery sends both refreshes, and afterwards nothing is left to send. Starting over on purpose (Reset storage) is different: it archives the state." />

Repeating recovery against the same history does not create duplicate jobs. Once a cache is configured, recovery performs the immediate and delayed final phases. After successful completion, another recovery sends nothing for that operation. New publications or additional unexplained history can require new work.

An ordinary publication whose intact state explicitly records “no cache” does not need this conservative refresh. Losing that state loses the evidence, so an extra purge may be necessary. For backup and upgrade steps, see [troubleshooting](/reference/troubleshooting#cache-work-after-a-state-restore).
