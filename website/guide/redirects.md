# Keep old addresses working

Suppose a story moved from `/news/bridge.html` to `/news/new-bridge`. Put the old address and the new page in a
table in a content source. Authors edit that table in the source. Foliwake keeps a reviewed copy with each release.

The server supports this workflow through its core API. The dashboard [shows the tables and rows](#in-the-dashboard)
and does not publish them yet. The npm CLI does not yet offer the redirect controls. If a Worker or reserve serves
your site, [include it in the checks](#delivery-setup).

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

Release changes to this setting as site code. Once the table is configured, authors can change addresses without
a code release. Give the first row the following headings. The same headings work in a Sheet.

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
- Look at `coverage` on the check notes and stored rows. It shows how many public pages the sample old
  spellings reach, up to five verified pairs, pages staying in place, exact rows that win and omitted
  exceptions. When `pagesAtLeast` is true, read `pages` as “at least this many”. The server checked
  `candidatesChecked` possible pairs for this rule. An inspection checks up to 32,000 pairs individually
  across all rules. A partial count of zero can still leave working addresses.
- Test your own old addresses too, especially when changing case. Review the selection again
  when taking pages off live. A page removal can expose a rule or remove a destination in the same release.

## Review and publish

1. Sync the edited source if it uses snapshots. For a working folder, save the file.
2. Use `channels.preview` with `pages: null` to rebuild the pages and table. For an existing preview, use
   `pages: []` and `includeRedirects: true` to refresh just the table. Selecting pages alone keeps the prior table.
3. Read the operation result. Its `redirects` field gives counts and examples with file or tab and row numbers.
   A duplicate, a circle or an unsafe address rejects the table. Pages can still proceed with the previous rules.
   A chain ends at the final page in one response. A missing target or occupied source leaves out that row.
4. Call `redirects.list` with `channel: "changes"` to see which rows differ from live. Save the `live` and
   `preview` release IDs in the answer. Try the old URL on the preview host and check both slash spellings.
5. [Check the selected pages](#check-the-selected-pages) before sending the table live. Read the operation
   result after publishing. If `accepted.pages` is true and `accepted.redirects` is false, the pages went live
   and the requested table did not. Check `redirects.message` before trying again.
6. Wait for cache refresh. Request the old address on live and check that the destination itself answers 200.
   To undo the change, use `channels.rollbackChanges` with `before` set to the publication's release ID.
   A true `redirects.changes` means a full rollback can restore a different table even if pages and code match.
   Check the rows it would bring back. If `redirects.complete` is false, the rows are unavailable. You can
   still compare pages and code. A full rollback also restores that release's pages and code.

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
Publish and roll back through the API as described below.

## Check the source and try addresses

`redirects.check` checks the current source against the pages and code of the named channel. For example,
start with this query.

```json
{ "site": "paper", "channel": "preview", "limit": 50 }
```

The answer names the configured inputs in `tables`. Read `problems` for each table, row, column and suggested
fix. If `skipped` lists any checks, fix the earlier errors and try again. For this call and `redirects.list`,
repeat the request with the returned `cursor` until it is null. Start over if the server reports a stale cursor.
Use `channel: "preview"` or `"live"` to list one stored table. Add `find: "bridge"` to search either end of a
rule. `withheld` counts the rows or changes that the access rules keep out of the answer.

`redirects.test` uses a stored release. This query tests a single path.

```json
{ "site": "paper", "channel": "live", "address": "/news/today?lang=en" }
```

For a list, send JSON by POST to `/api/rpc/redirects.testBatch`. Keep each request within 1,000 addresses
and 1,000,000 bytes, including the JSON around the paths. The server does not save or log the list.

```json
{ "site": "paper", "channel": "preview", "addresses": ["/news/today?lang=en", "/news/withdrawn"] }
```

`answers` follows the input order. With the example table, the first answer is 302. Its `match.at` names
row 4 and its `destination` is `/news/new-bridge?lang=en#opening`. The second is 410. Check the `release`
ID before combining batches. A prefix match names its rule in `match.pattern`. Use the list or check for
coverage. Address tests cannot see emergency restrictions on a running listener.

## Check the selected pages

A rule might work in preview only because its target is a new page. If you publish the table without that
page, the rule will be left out. Send the planned page IDs and both release IDs by POST to
`/api/rpc/redirects.review`. Use `pages: []` for just the table. For example, to send one page with the table,
replace the sample IDs below with your own.

```json
{
  "site": "paper",
  "expect": { "live": "sr_…", "preview": "sr_…" },
  "pages": ["bridge"]
}
```

Read all pages of `rows` using the returned `cursor`. Check the omitted rows by file or tab and row number,
then the additions, replacements and removals. Look for `removedIfPagesOnly: true`. These live rules will
disappear even if the table is refused and only the pages go live. For example, a new page can take over
an old redirect's address. The server uses the saved preview even if somebody has since edited the source.
A restricted change is marked `withheld` and its addresses stay hidden.

To publish, call `channels.publish` with the same input, `includeRedirects: true` and the returned
`redirectReview`. If you agree to leave out the listed rows, add `acceptRedirectOmissions: true`.
If you change the selection or either release moves, check again before confirming.

## Take a page off live and redirect its address

Suppose the page with ID `bridge` still answers at `/bridge` and its replacement is live at `/later`.
Keep the page file in the source. Add `/bridge,/later,301` to the table and refresh the preview.
The page still answers in preview, so the preview lists the row as occupied.

1. Call `redirects.review` with both release IDs, `pages: ["bridge"]` and `unpublish: true`. Check that
   `/bridge` now appears as an addition pointing to `/later`. A row in the same table pointing to `/bridge`
   will go straight to `/later` too. If you take both pages off live without a further replacement, the
   review lists the affected rows as missing their target.
2. Call `channels.unpublish` with the same site, release IDs and pages, `includeRedirects: true` and the
   returned `redirectReview`. Only rows still omitted in this review need `acceptRedirectOmissions: true`.
3. Check both acceptance flags and try the old address on live. After a successful removal, delete or exclude
   the retired page file before the next full preview so the page stays out. A file that is still in the source
   brings the page back into that preview, and the next table you publish drops its redirect.

Only removing the page that owns the address on live can activate its saved row. Removing a draft from preview
or publishing the table alone leaves that row out. For a page that moves, preview its new path and publish the
page and table together with `channels.publish`. Keep just one row per source address.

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
