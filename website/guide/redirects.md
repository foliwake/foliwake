# Keep old addresses working

Suppose a story moved from `/news/bridge.html` to `/news/new-bridge`. Put the old address and the new page in a
table in a content source. Authors edit that table in the source. Foliwake keeps a reviewed copy with each release.

The `foliwake` command checks the table, puts it into the preview and publishes it. The dashboard
[shows the tables and rows](#in-the-dashboard) and does not publish them yet. A program can use
[the server's API](#api) for the same steps. If a Worker or reserve serves your site,
[include it in the checks](#delivery-setup).

## Choose the table

In `site.yaml`, list one or more tables. Here the first file is in the default source, `content`. The second is
a tab in a Google Sheet in a source called `news`. Use only the entries you need.

```yaml
version: 1
redirects:
  from:
    - path: moves.csv
    - source: news
      path: Publishing
      tab: Moves
```

Commit changes to this setting and release them as site code. After that, authors can edit the rows without a
code release. When adding a table for the first time, choose the steps for its source.

- **Project CSV.** Put `moves.csv` in `content/`. With the npm CLI newer than 0.33.0, run `foliwake preview` in
  the linked folder. It sends the CSV, syncs the project source against the new code and rebuilds the preview
  if the snapshot changes. If it cannot verify the table, retry before publishing. The preview still shows
  redirects from live code. Check the proposed redirects when `foliwake publish --with-code` asks for confirmation.
- **Connected Google Sheet.** The project preview does not sync `news`. To include the sheet in the code release,
  run `foliwake source sync --source news --code cd_…` with the prepared code ID, then rebuild the preview.
  If the setting is already live, run `foliwake source sync --source news`, then `foliwake preview --redirects`,
  check the changes and run `foliwake publish --redirects`.

A standalone `foliwake code release` can keep the previous redirects without reporting a refused table.
Check the live rules with `foliwake redirects list --channel live` after the release.

Give the first row the following headings. The same headings work in a Sheet.

```csv
Source,Destination,Status
/news/bridge.html,/news/new-bridge,301
/news/new-bridge/,/news/new-bridge,308
/news/today,/news/new-bridge#opening,302
/news/withdrawn,,410
```

- Use **301** for a permanent move. A blank status or a missing `Status` column also means 301.
  **308** is a permanent move that preserves the request method. **302** is temporary.
- Use **410** when the address is gone and has no replacement. Leave the destination empty.
- Give the source a path only. Case and `.html` matter. One row covers both slash spellings unless the other
  spelling has its own row. An existing page always wins. The second row above handles the slash spelling only.
- Give the destination a page on this site. A final slash in the destination is optional. Both `/news/story/`
  and `/news/story` lead to the page `/news/story`. An incoming query survives unless the destination supplies one.
  For example, `/news/today?lang=en` above leads to `/news/new-bridge?lang=en#opening`.
- Keep credentials and private data out of the table. Service tokens must allow both addresses. A reader without
  access to the destination gets the same answer as if the source had no row.

## Split a large import

A site can use up to 100,000 nonempty rows across all languages and up to 32 files or tabs. Up to 1,000
rows can be prefix rules. Keep the combined compiled table within 24 MiB. Splitting an input helps with
source limits. To reduce compiled size, shorten addresses or replace repeated moves with a folder rule.

- In a project folder, put `moves.csv` under the content source root. One CSV can hold 100,000 short moves.
  A file and its stored columns each have a 20 MiB limit. For a larger input, repeat the headings in
  `moves-1.csv`, `moves-2.csv` and so on and list each path under `redirects.from`.
- In a Google Sheet, a tab allows 100,000 cells in the columns read, including the header and unused grid
  rows. With three columns, keep at most 33,332 data rows per tab. For 100,000 moves use four tabs of
  25,000, delete unused grid rows and list each tab separately with the same source and path. Sync the
  source before preview. A folder push has its own small upload limit. Use a synced folder or Sheets
  if the files together exceed that limit.

Keep each source address unique across the whole import. To update a move, edit its destination in place.
Reordering the file changes the row numbers that the server saves for review.

## Move a section or add a language

Suppose you moved a library into `/guides`, renamed the German folder and retired a campaign.
Keep the exceptions in the same table as the folder moves.

```csv
Source,Destination,Status
/library,/guides,301
/library/index.html,/guides,301
/library/*,/guides/*,301
/library/*.html,/guides/*,301
/library/*/index.html,/guides/*,301
/library/map.html,/contact,302
/de-de/*,/de/*,308
/campaigns/*,/offers,301
/expired/*,,410
```

- Both `/library/Maps/City.html` and `/library/Maps/City/index.html` go to `/guides/maps/city` if that page
  is available to the reader. The folder and fixed ending are case sensitive. Only captured letters A to Z
  become lower case. The star needs at least one segment, so the first row handles the folder itself.
- Give `/library/index.html` its own row too. Without it, `/library/*.html` captures `index` and looks for
  `/guides/index`. If that page is missing, the reader gets a 404.
- `/library/map.html` goes to `/contact`. A missing destination on that exact row leaves the address
  unanswered, even when a folder rule could have taken it. A page still at an old address wins over any row.
- For a site moving under `/en`, use `/*` to `/en/*`. Give `/` its own row if needed. To drop a final
  `.html` across the site, use `/*.html` to `/*`. Target the final page directly. Rules never run in sequence
  on a request. For example, use `/*.html` to `/en/*` if you need both changes.
- The longest matching folder wins. Within it a fixed last segment wins over `.html`, then the bare star.
  A winning rule whose target is unavailable ends the search. It can start working when the page appears.
- `foliwake redirects check` and `foliwake redirects list` say for each folder rule how many public pages the
  sample old spellings reach, with examples, the pages staying in place, exact rows that win and omitted
  exceptions. “At least” means that the server stopped counting. With `--json` this is in `coverage` on the
  check notes and stored rows: up to five verified pairs, and when `pagesAtLeast` is true, read `pages` as “at
  least this many”. The server checked `candidatesChecked` possible pairs for this rule. An inspection checks up
  to 32,000 pairs individually across all rules. A partial count of zero can still leave working addresses.
- Test your own old addresses too, especially when changing case. Review the selection again
  when taking pages off live. A page removal can expose a rule or remove a destination in the same release.

## Review and publish

`foliwake preview --redirects` and `foliwake publish --redirects` run in a project folder, or in any folder that
`foliwake site link <site>` linked to the site. The other commands here also take `--site` and `--server`.

1. Bring the edit to the server. In a project folder, `foliwake preview` sends the pages and the table of
   `content/`. For a table in a connected source, such as a Sheet, run `foliwake source sync` and then
   `foliwake preview --redirects`. It reads the table again from the server's copy, sends no local file and keeps
   the pages of the preview. Add `--page <id>` to read pages from that copy too.
2. Read what the preview says of the table:

   ```text
   The preview left out 1 redirect row. Run `foliwake redirects check` for details.
   ```

   A duplicate, a circle or an unsafe address refuses the whole table. `preview --redirects` then exits 1. A plain
   `preview` warns, and the pages still proceed with the rules from before. A chain ends at the final page in one
   response. A missing target or an occupied source leaves out that row.
3. Run `foliwake redirects check` for each table, row, column and suggested fix:

   ```text
   3 rows, 0 errors, 1 left out, 1 note.
     omitted at content/moves.csv row 5, Destination (REDIRECT_TARGET_MISSING). Point directly to a published page.
     note at content/moves.csv row 3, Destination (REDIRECT_FRAGMENT_UNCHECKED). Check that the fragment exists on
     the page.
   ```

4. Run `foliwake redirects list --changes` to see which rows differ from live.
5. Try an old address against the preview with `foliwake redirects test /news/bridge.html`. Open the old URL on
   the preview host too and check both slash spellings.
6. Run `foliwake publish --redirects`. It shows [the review](#check-the-selected-pages) and asks. Alone it
   publishes just the table. Name files, or pages with `--page`, to publish them in the same release.
7. Wait for cache refresh. Request the old address on live and check that the destination itself answers 200.
   `foliwake redirects test /news/bridge.html --channel live` asks the live release.
8. To take it back, [roll back](#undo).

The redirect checks and `preview --redirects` use live code. After releasing a new setting, check the table again.

## In the dashboard

Open **Redirects** in the rail of a site. The screen reads and changes nothing. Rows are still edited in the table.

- The first lines say how many rows live and the preview have, how many differ, and which tables the site names.
  Closed addresses stay hidden. The screen counts visible rows and reports how many rows and changes
  the access rules hide when the server provides those counts.
- **Try an address** takes an old address or a pasted URL. It answers for live and for the preview: the page,
  the new address with its status, gone, or no answer, and the row or folder rule that gives the answer.
- **The table in the source** checks the table as it is now against the pages of the preview, or of live
  when there is no preview. A refused table and every row that is left out are listed with the table, the row,
  the column and what to do. Notes are folded away. The text of a cell is never shown.
- **Rows** lists the rows of the preview or of live, or the changes between them: added, replaced and removed.
  Search looks in both addresses and minds capitals. A folder rule opens to what it reaches. The list comes
  100 rows at a time.

When you open Redirects, the rows, counts and source check appear as they arrive. The comparison waits
until the releases agree. If one part fails, the others keep working. Changing the view or search clears
the previous rows while the new list loads.

Press **Read again** after editing a table or publishing elsewhere. The previous lists and source check
stay until their replacements agree on the releases. **Try an address** answers independently, so it can
show a newer release first. **Read again** repeats the last address you submitted and leaves your typing alone.
Publish and roll back with the command.

## Check the source and try addresses

```bash
foliwake redirects check
foliwake redirects list --channel live --find bridge
foliwake redirects list --changes
foliwake redirects test /news/bridge.html
foliwake redirects test --file crawl.csv --column URL --missing missing.csv
foliwake redirects test /news/bridge.html --url https://www.example.com
```

- The channel is the preview unless `--channel live` names the other one. `check` reads the current source
  against the pages and code of that release. If it lists skipped checks, fix the earlier errors and try again.
  `list` reads the rules stored with the release, and `--find` searches either end of a rule.
- Text shows up to 15 rows. `--all` shows every row, and `--json` has the complete list.
- `test` takes a path or a full URL and drops the host, the query and the fragment. It names the answer and the
  row that gave it:

  ```text
  301 /news/bridge.html → /news/new-bridge (content/moves.csv row 2)
  ```

- With `--file`, `test` reads a text file with one address per line, or a CSV file whose column is headed `URL`,
  `Address`, `Path` or `Source`; `--column` names another heading. One command can test 100,000 addresses. It
  counts pages, redirects, 410 and 404 answers and groups the missing paths by folder. `--missing` writes them
  to a new CSV with empty `Destination` and `Status` cells for you to fill in.
- A test against a release cannot see rules outside the release, nor emergency restrictions on a running
  listener. `--url` asks that origin itself with HEAD requests, for the first 100 addresses.
- Exit 1 means a refused table, a failed check or an incomplete test. With `--exit-code`, exit 2 means that a
  check left rows out, that `list --changes` found changes, or that a test got a 404.

## Check the selected pages

A rule might work in preview only because its target is a new page. If you publish the table without that
page, the rule will be left out. `foliwake publish --redirects` shows this before it asks, for the table alone or
with the pages you name:

```text
Redirects from preview sr_… for live sr_…
1 added, 0 replaced, 0 removed, 1 left out.
  Left out content/moves.csv row 7 (the destination is not a page in this release)
  added 301 /old-start → /news/new-bridge (content/moves.csv row 6)
```

- Check the rows that are left out by file or tab and row number, then the additions, replacements and removals.
  `--all` shows every row. A restricted change has its addresses withheld.
- Some live rules disappear even if the table is refused and only the pages go live. For example, a new page can
  take over an old redirect's address. The review lists them.
- The server uses the saved preview even if somebody has since edited the source. Your yes covers this review,
  both releases and the chosen pages. If any of them changes, check again.
- In a terminal the question says how many rows will be left out. Without a terminal, or with `--json`, the
  command needs `--yes`, and `--accept-omissions` too when rows are left out. Otherwise it exits 2 and changes
  nothing. So `foliwake publish --redirects --json` lets a script read the review, in `review`.
- After publishing, read the result. If the pages went live and the table did not, the command warns and exits 1.
  With `--json`, check `operation.result.accepted.pages` and `operation.result.accepted.redirects`, and
  `redirects.message` there before trying again.

## Take a page off live and redirect its address

Suppose the page with ID `bridge` still answers at `/bridge` and its replacement is live at `/later`.
Keep the page file in the source. Add `/bridge,/later,301` to the table and refresh the preview.
The page still answers in preview, so the preview lists the row as occupied.

1. Run `foliwake page unpublish bridge --latest-live --redirects --all`. Check that `/bridge` now appears as an
   addition pointing to `/later`:

   ```text
   1 added, 0 replaced, 0 removed, 0 left out.
     added 301 /bridge → /later (content/moves.csv row 5)
   ```

   A row in the same table pointing to `/bridge` will go straight to `/later` too. If you take both pages off
   live without a further replacement, the review lists the affected rows as missing their target.
2. Answer the question, or add `--yes` in a script. Only rows still left out in this review need
   `--accept-omissions`.
3. Read the result and try the old address on live. After a successful removal, delete or exclude the retired
   page file before the next full preview so the page stays out. A file that is still in the source brings the
   page back into that preview, and the next table you publish drops its redirect.

Only removing the page that owns the address on live can activate its saved row. Removing a draft from preview
or publishing the table alone leaves that row out. For a page that moves, preview its new path and publish the
page and table together: `foliwake publish content/bridge.md --redirects`. Keep just one row per source address.

An older server can leave the row out of this review because the page occupies the address. Then unpublish the
page first, delete its file, and run `foliwake preview` and `foliwake publish --redirects`. The address can
answer 404 between the two releases.

## Undo {#undo}

`foliwake release rollback` goes one step back and compares the redirects too, also when every page and the code
stay the same:

```text
The redirect table changes.
  removed 301 /bridge → /later (content/moves.csv row 5)
```

It shows this and asks. `--all` shows every row, and `foliwake release rollback --json` prints the plan without
changing anything. A rollback restores the whole earlier release: its pages and code come back with its table.
The command can say that the table changes without being able to list the rows. You can still compare pages and
code.

## For a program: the API {#api}

The commands above use these calls of the server's core API.

- **Preview.** Use `channels.preview` with `pages: null` to rebuild the pages and table. For an existing
  preview, use `pages: []` and `includeRedirects: true` to refresh just the table. Selecting pages alone keeps
  the prior table. The `redirects` field of the operation result gives counts and examples with file or tab and
  row numbers.
- **Check and list.** `redirects.check` takes `{ "site": "paper", "channel": "preview", "limit": 50 }`. Read
  `problems` and `skipped`; `tables` names the configured inputs. For this call and `redirects.list`, repeat the request with the returned `cursor`
  until it is null. Start over if the server reports a stale cursor. `redirects.list` takes `channel: "preview"`
  or `"live"` for one stored table, `"changes"` for the rows that differ from live, and `find: "bridge"` to
  search either end of a rule. Save the `live` and `preview` release IDs in the answer. `withheld` counts
  the rows or changes that the access rules keep out of it.
- **Test.** `redirects.test` takes `{ "site": "paper", "channel": "live", "address": "/news/today?lang=en" }`.
  For a list, send JSON by POST to `/api/rpc/redirects.testBatch` with `addresses`. Keep each request within
  1,000 addresses and 1,000,000 bytes, including the JSON around the paths. The server does not save or log the
  list. `answers` follows the input order. With the example table, the answer is 302, its `match.at` names row
  4 and its `destination` is `/news/new-bridge?lang=en#opening`. A prefix match names its rule in
  `match.pattern`. Check the `release` ID before combining batches.
- **Review.** Send the planned page IDs and both release IDs by POST to `/api/rpc/redirects.review`. Use
  `pages: []` for just the table, and `unpublish: true` for pages that are taken off live.

  ```json
  {
    "site": "paper",
    "expect": { "live": "sr_…", "preview": "sr_…" },
    "pages": ["bridge"]
  }
  ```

  Read all pages of `rows` using the returned `cursor`. Look for `removedIfPagesOnly: true`: these live rules
  disappear even if only the pages go live. A restricted change is marked `withheld`.
- **Publish and unpublish.** Call `channels.publish` or `channels.unpublish` with the input of the review,
  `includeRedirects: true` and the returned `redirectReview`. If you agree to leave out the listed rows, add
  `acceptRedirectOmissions: true`. If `accepted.pages` is true and `accepted.redirects` is false in the result,
  the pages went live and the requested table did not.
- **Rollback.** Use `channels.rollbackChanges` with `before` set to the publication's release ID. A true
  `redirects.changes` means a full rollback can restore a different table even if pages and code match. If
  `redirects.complete` is false, the rows are unavailable.

## Change or remove rules

To delete a row, remove it upstream and publish the new table. To clear every rule, publish a table containing
just the headings or remove `redirects` from `site.yaml`. The preview shows the removals. Removing a page can
also remove rules pointing at it. Preview the table again after restoring that page.

A code release takes the reviewed changes when the caller can publish content and has confirmed any omissions.
Otherwise it keeps the live table and checks its targets again. A code-only key can leave the changes in preview
for an author to publish. Check `redirects.message` and the operation warnings. If the reviewed table is damaged,
publishing pages keeps the live rules that still apply. Preview the table again. If the live table is damaged,
an unpublish or code release can leave the rules out. Restore the damaged object and publish the table again.

## Delivery setup

`foliwake server` checks its own live and preview hosts automatically. Commands run with `foliwake docker exec`
can reach the same listener over loopback using the container's default configuration and `FOLIWAKE_PORT`.
If you override the port at startup or use a different configuration, use the running server's core API.

For a Worker or reserve, add its direct URL to `FOLIWAKE_REDIRECT_ORIGINS` on the publisher.
For example, this adds a live Worker for the site `paper`.

```json
{ "paper": { "live": ["https://www.example.com"] } }
```

Use `{"url":"http://reserve.example.com","host":"paper.example.com"}` for a shared listener. Use the
`preview` list for preview reserves. Allow HEAD requests to `/.well-known/foliwake-redirects`.

The server checks readers separately for preview and live when a table needs a newer format or adds or changes
an answer. A stopped reserve does not block publishing pages with the same rules or taking a page off live,
even if some rows lose their target. A full rollback can restore earlier answers within the active format.

### Upgrades and recovery

Update the broker, delivery Worker and every origin before publishing prefixes or an exact table above
20,000 active rows or 4 MiB compiled. Update the server and finish pending publications with compatible
readers. Keep all replicas on compatible versions. An older reader can
return 503 on an eligible uncached redirect lookup while ordinary pages still work. A failed check can leave
the previous table in place even when the pages publish. Check both acceptance flags.

Before downgrading, clear the table or publish only exact rows within both older thresholds.
Refresh preview to the same compatible format and resolve all pending operations, including migrations
and recovery. Keep prefixes and oversized tables out of the older server's inputs.
Avoid rolling back to a partitioned table on the old installation. If interrupted,
restore compatible readers and the newer server first, run recovery, then check both channels before retrying.
An older publisher can mistake an unsupported table for damage and omit it during a page change.
