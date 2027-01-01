# Preview and publish

## The idea {#from-an-edit-to-a-live-page}

An edit alone changes nothing for your visitors. First you make a **preview**: a copy of the site with all the edits,
which only people with access to it see. You look at it, choose the pages that are ready and **publish** them. What you
reviewed is what goes live, and every other edit waits.

<Diagram name="preview-publish-flow" alt="Six steps with two edited articles: edit A and B; sync and preview show both; review and select only A; publish A, the version you reviewed, refused if anything changed since; the new live version holds A's new text, B unchanged and the same code; A is cleared from the cache and visitors see it." />

If the preview changes after you looked at it, the publication is refused. You look again, and publish then.

::: warning Unfinished text on a page that is already live
A release of [new site code](/guide/code-rollout) builds the live pages again from their current text, so it can take an
edit live that nobody published. On many sites such a release starts by itself. Keep an unfinished edit of a live page
out of the source until it is ready.
:::

There are two ways to work, and both do the same: the [dashboard](#use-the-dashboard) and the
[command line](#commands). In Drupal [the editor](#publish-from-drupal) has buttons for it, and in Google Docs
the [author extension](/guide/author-extension).

<a id="see-a-document-as-a-page-author-view"></a>In Google Docs you can also
[see the document as a page](/guide/author-extension#author-view) before any preview.

## With the dashboard {#use-the-dashboard}

The dashboard is at the address of your server, `http://localhost:8080` for a server on your own computer. The screens
of a site are for the owner and for other accounts with authority over the installation. What everybody else uses is
in [who may do what](#who-may).

1. **Open Pages.** The strip at the top shows the way of an edit: **Sources**, **Preview**, **Live**. Under
   **Sources** you see how many pages are waiting: with an edit, or with data that is newer than in the preview, such as
   a picture that was replaced in Media.
2. **Press Update preview**, or **Build first preview** the first time. It fetches the new edits and builds the
   preview. Live does not change. Pages in a folder on your computer come only when you run `foliwake preview` there.
3. **Press Open preview** and look at the pages. In the list, the marks **New**, **Changed** and **Moved** show what
   differs from live. Open a page's details to see [both versions side by side](#see-what-differs).
   After a Foliwake update, the first preview can mark an unedited page **Changed** and tick it for publication
   if its picture sizes or loading hints differ from live.
4. **Choose the pages.** All pages that differ from live are ticked. Take the tick off a page that is not ready, or
   press **Select none** and tick the ones you want. The filter **To publish** hides the rest.
5. **Press Publish N pages…**, read the list and confirm. Only the pages in the list go live.

The result says **published**, with a link to the live page. To take it back, press
[**Undo…**](#undo-a-publication-take-a-page-off-live) under **Live**.

::: tip An open dashboard follows by itself
A preview or publication made in a terminal, in another tab or from CI shows up within a few seconds, while the tab is
visible. Once you have ticked, searched or opened something, **Pages** stays on the preview you look at and says
"A newer preview is ready. **Show it**". The older one can no longer be published. The new one comes with every page
ticked again. When somebody else changes live, an open question closes and the screen says so. Edits waiting in Git,
Google Drive or Drupal are looked up once a minute.
:::

## With the command line {#commands}

### From a project folder {#project-folder}

These commands need a folder that is linked to your site, as in the [quickstart](/guide/quickstart), and the role
`admin` or `developer`:

```bash
foliwake preview        # sends the pages of content/ and the code of the last commit
foliwake release diff   # shows how the preview differs from live
foliwake publish        # lists the pages that changed, and asks
```

`foliwake preview` prints the address of the preview. Your pages need no commit, but the code does: with changes in
`components/`, `scripts/` or `styles/` that are not committed, it stops and says so.

After a preview and after a publication the command also says what the server reports of the site: how many
addresses the [sitemap](/guide/sitemap#when-it-changes) has, rows of the [redirects](/guide/redirects) that were left
out, and pages that are [left out of the links between languages](/guide/languages#lang).

`foliwake publish` publishes the preview that your last `foliwake preview` made. To publish one that you reviewed
elsewhere, name it: `foliwake publish --expect <sr_…>`. In a script, add `--yes`: without a terminal it otherwise stops
with exit code 2 and publishes nothing.

**New site code goes live with the pages.** When your last commit has code that is not live yet, `publish` asks once
and releases it for the whole site, also when you named one file. In a script that needs `--yes --with-code`. The server
prepares the pages anew for it, with what Media has now. When it sees that pictures or files of your pages are not those of
the preview you looked at any more, it stops. It cannot always tell: it then names the pages, and it never sees a changed alt
text in Media. Redirects can go live with it: it
tells how many, and asks a second time when more of them turn up while the pages are prepared. See [roll out frontend code](/guide/code-rollout).

The preview's address goes on using the live code until then: it does not show a new style, and a page with a new
component may not open there. Look at new code with `foliwake dev` first, or
[put it into the preview](/guide/operate#review-new-code).

### From the connected sources of a server {#connected-sources}

Pages from Git, Google Drive or Drupal come to the server with a sync:

```bash
foliwake source sync --site mysite
```

Then update the preview in the dashboard, or on the computer that runs the server:

```bash
foliwake docker exec -- preview --site mysite
foliwake release diff --site mysite
foliwake docker exec -- publish home --site mysite --expect <sr_…> --wait
```

Here `publish` takes the `id` of each page, and `--expect` takes the release that `preview` printed. Only a site
whose sources are all folders on the server can do without it, and then nothing is held to a review. More about these
commands is in [operate a site](/guide/operate#server-commands).

## Publish only some pages {#some-pages}

In the dashboard, tick only these pages. In a project folder, name files or folders:

```bash
foliwake publish content/watering.md
foliwake publish content/garden/
foliwake publish --page /watering       # by its address or its id, also when the file is not here
```

The others stay in the preview. Four things to know:

- **Pages that belong together.** A list of articles is a page of its own. When you publish a new article, publish the
  list too, or nobody finds it.
- **Header and footer.** They are pages marked **Header — on every page** and **Footer — on every page**. Publishing
  one changes all live pages, and the confirmation says so.
- **New site code** comes with all live pages at once. If you name some pages and another live page has edits too,
  `publish` refuses.
- **Code that waits.** When code from a push to `main` [waits in the preview](/guide/code-rollout#while-new-code-waits),
  only your pages go live, on the current code. They can then differ from the preview, and the dashboard says so before
  you confirm. `foliwake publish --with-code` releases both.

<a id="keep-old-addresses"></a>If your site has a [table of redirects](/guide/redirects), the preview includes it.
Publishing some pages keeps the live rules that still have a destination and do not hide a page. To publish edits of the
table, alone or with the pages you name, run `foliwake publish --redirects`: it shows what changes and asks. The
dashboard has no control for it. A release of new code can put a changed table live too, when the preview shows no open
question about it and the person who releases may publish pages. Check the redirects before you release.

## See what differs before you publish {#see-what-differs}

In the dashboard, open the details of a page. **Live and prepared versions** shows the text of both, with the lines
that were added or removed marked. A changed look does not show there, so open the preview as well.

In a terminal:

```bash
foliwake release diff
foliwake release diff --page /watering   # shows only what is at this address, or has this id
```

It changes nothing. It prints, in this order:

1. **Warnings**: what the pages would lose, such as a picture or a file that is on live and not in the preview, and
   addresses that would go.
2. **The pages**, as changed, moved, new, or only on live, with the pictures and files that differ.
3. **Publishing**: the command that publishes exactly this preview, or the reason why there is none.

Read the warnings first: a picture that is gone is easy to miss on the page itself.

With `--page` the printed command publishes only what is shown: this page, or two when one of them moved to the address of
the other. With new site code every live page is still built again.

## Undo {#undo-a-publication-take-a-page-off-live}

Everything here changes live only. Your files and sources stay as they are, so the next publication can bring the same
edit again.

### Go back to an earlier version {#earlier-version}

Every publication makes a new version of the site, and the earlier ones stay in **History**.

- **In the dashboard**: **Undo…** under **Live** on **Pages** takes back the last publication, right away or days later.
  For any other version open **History**, choose it and press **Make live again…**. The confirmation lists each page
  that changes and says whether the code and the redirects change too.
- **In a terminal**: `foliwake release rollback`. It goes one step back, shows what changes, the
  [redirects](/guide/redirects#undo) too, and asks.

This brings back the whole site as it was, all pages and the code. One page cannot go back alone: undo the edit in its
file and publish the page.

The return is a new version too. So a second `release rollback` undoes the first one. In a script, add `--yes`; with
`--json` and without `--yes` it only prints the plan.

The first publication has no **Undo**: before it the site had no page. In **History** a version without pages has the
button **Take the site offline…** instead. Every address then answers "not found" until you publish again.

To go further back, name the version, and the live one that you saw. It asks first, but shows no plan. In a script it needs
`--yes`.

```bash
foliwake release rollback <sr_…> --expect <live sr_…>
```

`foliwake site status --json` prints these names. If live has changed since you looked, nothing happens, here and in
the dashboard.

### Take a page off live {#take-off-live}

- **In the dashboard**: open the page's details and press **Take off live…**. For the only live page the button is
  called **Take the site offline…**.
- **In a project folder**: `foliwake project unpublish content/old.md`. It asks first.
- **By the page's id**: `foliwake page unpublish old-page --expect <live sr_…>`. It asks first; add `--yes` in a script.

Visitors then get "not found" at its address. The page stays in the preview and in its source, so publishing it again
brings it back. To send visitors to another page, take it off live
[together with a redirect](/guide/redirects#take-a-page-off-live-and-redirect-its-address):
`foliwake page unpublish old-page --latest-live --redirects`.

Taking off a header or footer removes it from every live page. The dashboard asks you to tick that you understand.

### Remove a page from the preview {#remove-a-page-from-the-preview}

```bash
foliwake page unpreview --path /old-draft --latest-preview
```

Live does not change. A page that is not live leaves the preview. A live page with an edit shows its live version there
again. For a page without an edit the command is refused; [take it off live](#take-off-live) instead.

Delete the file in the source as well, or exclude it with an `ignore` mapping rule. Otherwise the next full preview
brings the page back. In place of `--latest-preview` you can name the preview you saw with `--expect <sr_…>`. The
command is refused when the preview is another one by then, and while new code waits in it.

## Who may do what {#who-may}

| | admin | developer | author |
| --- | --- | --- | --- |
| Sync sources, update the preview, `release diff` | yes | yes | yes |
| `foliwake preview` from a project folder | yes | yes | no, it brings site code |
| Publish pages, take a page off live | yes | with live access | yes |
| Go back to an earlier version | yes | with live access | no |
| Release new site code | yes | with live access | no |

A role alone does not open the site's screens in the dashboard: that needs authority over the installation. Without it
you have **Signed-in computers** there and, unless you are an author, the list of **Members**.

Admins and developers then work with the command line. An author previews and publishes with the
[author extension](/guide/author-extension) or from [Drupal](/guide/drupal-publishing); see
[what authors can use](/guide/accounts#what-authors-can-use). All roles are in
[accounts, roles and sign-in](/guide/accounts#roles).

## When something did not finish {#not-finished}

| You see | What it means | What to do |
| --- | --- | --- |
| **Preview not updated**, or `Reading the pages did not succeed` | Often a page has an error or a source could not be read; it can also have been cancelled, or the wait was over. Live is unchanged. | Read the reason. Correct the page and line it names ([usual errors](/guide/writing-content#check)), or the [source](/guide/sources#check-a-source), then preview again. |
| **Not published**, or `The preview changed since it was reviewed` | Most often the preview, a source or the site code changed after you looked. | Read the reason, make a new preview, look at it and publish. |
| **published — cache update pending** | The page is live. Some visitors may see the former version for a short time. | Nothing. |
| **Cache update not confirmed yet** | The page is live, but the cache was not told in time. | Press [**Finish it**](#finish-what-stopped-halfway), or run `foliwake operation recover --wait`. |
| An operation **seems to have stopped** | The server restarted, or the storage did not answer, in the middle of it. | Press [**Finish it**](#finish-what-stopped-halfway). |
| The connection broke, and you do not know what happened | The work may have finished on the server. | Look at **History** › **Activity**, or run `foliwake operation list` and `foliwake site status`. |

<a id="finish-what-stopped-halfway"></a>**Finish it** finds out how far an operation got, closes it, and sends the cache
updates that still wait. It is offered to everybody who may update the preview. **It can change live:** when a publication
stopped on its way, finishing may bring it live now, as it was confirmed then. The dashboard names what may go live and
asks first.

`foliwake operation recover --wait` does the same, and asks first in the same way. Without a terminal it stops with
exit code 2 and names what may go live, until the command line says `--yes`. When only cache work waits, it asks
nothing. Exit code 3 says that some of the cache work is still waiting; run it again later. Everything else about it,
and about the cache, is in [operate a site](/guide/operate#interrupted).

### Blocks the code does not know yet {#blocks-the-code-does-not-know-yet}

A page may use a block that the site's code does not have, or fill it in a way the block does not accept. This does not
stop the preview of the other pages. The page shows a box "Block :::name cannot be shown with this code" with the
reason, and the sync and the preview report it as a warning.

Such a page cannot be published, and new code cannot be released while the preview shows such a box (`migration commit`,
or **Release…** on the **Code** screen). Correct the block, or ask for the code that has it.

Mistakes in the Markdown itself, such as a missing `:::` or a block inside a block, are errors as everywhere.

## Publish from Drupal {#publish-from-drupal}

With the Drupal module, an editor has **Save and update preview**, a review page for that version and a form to confirm.
The link **Publish to live** in the preview's toolbar opens the form; it does not publish by itself. Related
pages, such as a list of articles, are not ticked in the form: tick those that should go live too.

See the [walkthrough for authors](/guide/drupal-publishing) and the [setup for developers](/guide/drupal-integration).
The dashboard works for these pages too.

## For the person who runs the server {#operate}

<a id="release-frontend-code"></a><a id="move-the-whole-site-to-new-code-or-a-new-default-dialect"></a><a id="a-source-file-deleted-and-uploaded-again"></a><a id="when-does-a-visitor-see-the-new-version"></a><a id="when-the-cache-configuration-changes"></a><a id="recovery-after-losing-or-restoring-state"></a>New site code, a
new default dialect, a file that was deleted and uploaded again in Google Drive, the refresh of caches and the recovery
of a lost state are on the page [operate a site](/guide/operate). <a id="media-on-no-page"></a>The files that no page
uses are listed [in Media](/guide/media#on-no-page).
