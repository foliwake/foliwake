# Operate a site

This page is for the person who runs the server or looks after a site: new code, the cache, and what to do after an
interruption. If you write pages, [preview and publish](/guide/preview-publish) is enough.

## The screens of the dashboard {#dashboard}

A site has six screens in the rail on the left. The site switcher at the top changes the site and remembers the last
one. **Sites** and **Members** are under **Installation** at the foot of the rail. The account menu at the top right
holds the theme, your signed-in computers, **Sign out** and [which engine runs](#engine-version). On a phone the rail
opens from the menu button.

- **Pages**: each page in the sources, the preview and live. See
  [with the dashboard](/guide/preview-publish#use-the-dashboard).
- **Media**: the pictures, recordings, videos and other files of the site, with every version, and where each one is
  used. See [Media](/guide/media).
- **Sources**: add and check content sources. See [content sources](/guide/sources).
- **Code**: the live frontend code, new code waiting under **Next release**, the release policy, and **Make previous
  code live…**. See [roll out frontend code](/guide/code-rollout).
- **History** › **Versions**: every published version, numbered. **Browse version N** shows the whole site as it was,
  and **Make live again…** makes it live again, its pages and its code, as a new version. **History** › **Activity**:
  what runs and ran on the site (syncs, previews, publications, code deploys and releases).
- **Settings**: the preview token, storage and more.

Only accounts with authority over the installation see these screens. See
[accounts, roles and sign-in](/guide/accounts#the-dashboard).

## Which engine runs {#engine-version}

The last line of the account menu names the engine that runs at that moment, and **Copy** takes it for a bug report.
The first line of the server's log says the same, and so does `foliwake --version` inside the container:

- `unreleased (27abf9a)`: an official image made before the first release, and its commit;
- `development build 1a2b3c4d5e6f`: a checkout, or an image you built. The number names its sources;
- `unknown version (build …)`: the file in the image that says it is damaged. Everything else works.

Only people who have signed in see this. `GET /api/version` answers everybody with `0.0.0` and the hash of the build.

An official image also has the labels `dev.foliwake.engine.commit` and `dev.foliwake.engine.position`. The position
counts the commits on `main` up to the image: of two official images, the one with the higher number is newer.

The version and the labels are what the builder of the image wrote, not a proof. Anybody can build an image with the
same ones. Trust an image for where you pulled it from: `ghcr.io/foliwake/foliwake`, and its digest.

How the server learns of a newer engine, what it asks for that, and how to turn it off:
[versions and updates](/guide/versions-and-updates).

## Commands on the server {#server-commands}

`foliwake docker exec -- <command>` runs a command inside the server's container, on the computer that runs the
server. If you run the engine from a checkout, write `pnpm foliwake` for `foliwake docker exec --`.

There, `preview` and `publish` take page IDs and read the connected sources of the site:

```bash
foliwake docker exec -- preview --site mysite
foliwake docker exec -- publish home --site mysite --expect <sr_… from preview> --wait
```

`preview` saves valid drafts to the preview channel. `publish home` selects only the page with `id: home`; other edited pages remain drafts. `--expect` binds publication to the preview release you reviewed and the code you saw it with; copy the release ID printed by `preview`, which means the page as the plain preview host shows it. A branch host shows other code, so its pages answer `X-Publish-Expect: sr_…@cd_…` instead: pass that value, and publication is refused unless that code is the code going live. A preview made with `preview --code` is refused too, until that code is live and the preview is prepared again. Snapshot-based sources require this check. `--wait` waits for cache invalidation within a bounded timeout. A confirmed publication can succeed while cache refresh remains pending; visitors may still see the earlier version. Preview is protected when exposed beyond loopback; use HTTPS and a configured preview token. Keep `dev` local as well.

## Release frontend code

Code comes from a clean commit of the configured frontend Git repository. It goes live through the preview, together with every page rebuilt against it:

```bash
foliwake code prepare --rev <sha>                    # prints cd_…; live and preview unchanged
foliwake migration prepare cd_… --rev <sha>          # every live page rebuilt in preview; live unchanged
foliwake migration commit --expect sr_…@cd_…         # code and pages live as one release
```

On a site that has nothing live yet, `code prepare` makes release 1: the code goes live, without pages.

See [roll out frontend code](/guide/code-rollout) for the whole flow and [branch previews](/guide/branch-previews) for branches. Review the preview between the last two steps; the dashboard's **Code** screen shows the waiting code, its commit, the pages whose text changed since live (they go live with the release) and a **Release…** button. Once it is turned on, the workflow of a frontend repository does this on every push to `main`. **By default it also releases**: when the automatic checks pass, the new code goes live at once, with the current text of every live page, also edits nobody published. Set `codeRelease` to `manual` to release by hand ([automatic or by hand](/guide/code-rollout#automatic-or-by-hand)). `code release <cd_id> --latest-live` still switches code alone while keeping live content, for emergencies. `foliwake code rollback <previous_cd_id> --latest-live` restores earlier code without changing content. `foliwake branch bootstrap` and `foliwake branch update <branch> --rev <branch> --latest-selection` create code-specific branch previews; the branch's preview still uses the current saved draft content.

### Look at new code before it goes live {#review-new-code}

When your last commit has new code, `foliwake preview` prints its code release `cd_…`, but the preview's address still
shows the pages with the live code, unless new code waits there already. A page with a component that only the new code has answers `409` there. To see the pages with the
new code, run `foliwake migration prepare cd_…` and open the preview again. Then release these pages and this code
with the `migration commit` command it prints; look at the [redirects](/guide/redirects) apart, if the site has any. Pages that are not live yet join with `--add <page id>`. A
[branch preview](/guide/branch-previews) shows new code as well.

## Move the whole site to new code or a new default dialect

Most changes are page by page, but changing `authoring` or [`pageImage`](/reference/site-settings#page-image) in `site.yaml` on a site with live pages is not: promoting such code is refused (`AUTHORING_DEFAULT_CHANGED`, `PAGE_IMAGE_SETTING_CHANGED`) and names this procedure. The same procedure rebuilds every page against any new code before it goes live.

Update the site code first. Then:

```bash
foliwake code prepare                          # prints cd_…
foliwake migration prepare cd_…                # prints sr_…; live does not change
# review the whole site at its preview address
foliwake migration commit --expect sr_…@cd_…   # prints the release to roll back to
```

On a site with connected sources, if a sync rejects content that is valid only under the new code, run `foliwake source sync --code cd_…` between the first two steps. It checks that sync against that code and, on a site with collections, also reads the tables that code names ([adopt collections](/guide/structured-content#adopt)). Until the commit, a plain `source sync` checks against live code and can refuse the same content. `preview` uses live code only until `migration prepare` has made its preview; after that it keeps building on the new code.

When you return to code that was prepared before from another commit, add `--rev <sha>` to `migration prepare`: the full commit to record with the release.

`migration prepare` rebuilds every live page. A missing or invalid source stops it, so fix the page or name it with `--remove page-a,page-b`. Pages that are not live stay out unless named with `--add page-c`. If the preview changes before the commit, or live gets page content or code that the preview does not hold, the commit is refused: prepare and review again. Redirects that changed on live meanwhile do not stop it; live keeps them.

To go back, run `foliwake release rollback` right after the commit (one step back, asked first), or `foliwake release rollback <sr_id> --expect <live sr_id>` with the release before it. It restores the old content and code together. `code rollback` across a change of `authoring` or `pageImage` is refused.

## After an engine upgrade {#after-an-upgrade}

A change of how Foliwake renders a page reaches a published page when it is published again. Pages published with
`![ ](…)` by an earlier engine keep `alt=" "` until then, and `foliwake page changes` shows them as `unchanged`, as
with [data links after an upgrade](/guide/write-a-block#after-an-upgrade).

## A source file deleted and uploaded again

With file-ID identity (Google Drive), a file deleted and uploaded again is a new file. When it lands at the same place and the old file is gone, the sync keeps the page: the new file feeds the same page ID, address and live version (warning `SOURCE_PAGE_REPLACED`), and you preview and publish it as an ordinary change. When the sync cannot tell (the file went into another folder, or the old one is still there), let the new file feed the published page yourself:

```bash
foliwake page replace --path /lessons/signs/ru --with <Drive file id>
```

It shows the plan (the page, the file that feeds it now, the new file and the path it reads as) and asks before it changes anything (`--yes` in scripts). Then sync the source; live changes only when you publish. Every replacement, automatic or by the command, is recorded in the state database (`page_replacements`).

## When an operation was interrupted {#interrupted}

An operation can stop before its end: the server restarted, a command was killed, the storage did not answer while
live was being written, the cache refused its update. Wherever the dashboard says that one seems to have stopped
(**Pages**, **Code**, **History** and its **Activity**, and a removal on **Sources**), it offers **Finish it** to
everybody who may update the preview:

- It finds out how far the operation got, closes it, and sends the cache updates that still wait. No operation is
  started again. One that did not go through is closed as failed, with the reason.
- **It can change live.** When a publication, a rollback, an unpublish or a release stopped on its way to live, nobody
  knows yet whether it arrived. If it did not, finishing may bring it live now, as it was confirmed then. The
  dashboard asks first and names each of them: the pages, the version, the commit of the site code, and whether
  redirects change with it.
- Your yes covers exactly that list. When another one stops meanwhile, nothing is done, and you are asked again with
  the new list. When the list cannot be read, the dashboard offers no button and says why.
- It covers the whole site: everything else of the site that stopped is closed too. An operation that still holds the
  site is left alone, also when it looks stopped.
- It goes on when you close the page. If another operation holds the site from the start, nothing is changed: wait
  until that one ends, and try again. If something gets in the way later, part of the work may be done; the dashboard
  reads again what is recorded and tells you that.

`foliwake operation recover --wait` does the same for the same site. When something may go live, it names it and
asks first too:

```text
This stopped on its way to live, and whether it arrived is not known:
  - Taking off live 1 page: old-page (started 2027-01-01 08:49 UTC)
…
To agree to it:
  foliwake operation recover --site mysite --allow-live op_… --yes
```

- **When nothing may go live**, for example when only cache updates wait, it asks nothing. A timer or a deploy job
  that runs it for the cache goes on as before.
- **Without a terminal, or with `--json`**, nobody can be asked. The command then settles nothing, prints the list and
  the full command to agree, and exits with code 2. With `--json` the list is in `mayGoLive` and the command in
  `command`.
- **`--allow-live <op_…,op_…>`** names the changes that may go live, as the command listed them. When another one
  may go live by the time it runs, nothing is settled and the new list is printed. It is no yes by itself: in a
  script it goes with `--yes`.
- **`--yes` alone** agrees to whatever stopped on its way. Write `operation recover --wait --yes` only in a script
  where an interrupted change should go live without anybody looking at it.
- A yes is for the list that was shown. When another change stops while the command runs, a terminal asks again,
  and a script stops with exit code 2.
- A server that is older than this question cannot tell what may go live. The command says so and goes on without a
  yes; with `--allow-live` it refuses.

Three cases need the command, because the dashboard cannot decide them safely:

- What may go live cannot be read. A yes then covers whatever stopped on its way.
- The site stays in use although nothing runs: its lock is held by a process on another host name, for example in a
  container that was replaced. Make sure that process is gone, then run `operation recover --break-lock --wait`.
- A preview or publication of this server is past its deadline and does not end. The server itself still holds the
  site for it: restart the server, then run the command.

See [troubleshooting](/reference/troubleshooting) for state and storage failures.

`operation recover --wait` has a bounded wait; exit code 3 means cache work remains pending for a later attempt. You
can set `--wait-timeout <seconds>`.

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
