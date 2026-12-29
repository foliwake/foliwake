# Keep old addresses working

Suppose a story moved from `/news/bridge.html` to `/news/new-bridge`. Put the old address and the new page in a
table in a content source. Authors edit that table in the source. Foliwake keeps a reviewed copy with each release.

The server supports this workflow through its core API. The npm CLI and dashboard do not yet offer the redirect
controls. Ask the operator to [check the delivery setup](#delivery-setup) before the first preview.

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
- Give the destination a page on this site. An incoming query survives unless the destination supplies one.
  For example, `/news/today?lang=en` above leads to `/news/new-bridge?lang=en#opening`.
- Keep credentials and private data out of the table. Service tokens must allow both addresses. A reader without
  access to the destination gets the same answer as if the source had no row.

## Review and publish

1. Sync the edited source if it uses snapshots. For a working folder, save the file.
2. Use `channels.preview` with `pages: null` to rebuild the pages and table. For an existing preview, use
   `pages: []` and `includeRedirects: true` to refresh just the table. Selecting pages alone keeps the prior table.
3. Read the operation result. Its `redirects` field gives counts and examples with file or tab and row numbers.
   A duplicate, a circle or an unsafe address rejects the table. Pages can still proceed with the previous rules.
   A chain ends at the final page in one response. A missing target or occupied source leaves out that row.
4. Compare the preview with live using `channels.changes` with `detail: true`. Try the old URL on the preview
   host. Check the response status and `Location` before following it. Test both slash spellings.
5. Call `channels.publish` with the reviewed `expect.preview`, `includeRedirects: true` and the page IDs to
   publish together. Give `pages: []` for the table alone. Only set `acceptRedirectOmissions: true` after
   reviewing the omitted rows. Without confirmation a combined publication can publish the pages alone.
6. Wait for cache refresh and request the old address on live. Check that the destination itself answers 200.
   To undo the change, restore the previous site release with a full rollback. This also restores its pages and code.

`redirects.check` checks the current source against the pages and code of the named channel. `redirects.test`
looks up the published or previewed copy. For example, these are query inputs for the two calls, respectively.

```json
{ "site": "paper", "channel": "preview" }
```

```json
{ "site": "paper", "channel": "live", "address": "/news/today?lang=en" }
```

To delete a row, remove it upstream and publish the new table. To clear every rule, publish a table containing
just the headings. Removing a page can also remove rules pointing at it. Preview the table again after restoring
that page.

## Delivery setup

Upgrade the publisher, every origin, and both Workers together. Set `FOLIWAKE_REDIRECT_ORIGINS` in the publisher
environment to a JSON object. List every listener that can answer each channel, including reserves. Use an address
that reaches each instance directly. A load balancer can answer for only one instance at a time.

```json
{
  "paper": {
    "preview": [{ "url": "http://127.0.0.1:8080", "host": "paper.preview.localhost" }],
    "live": [{ "url": "http://127.0.0.1:8080", "host": "paper.live.localhost" }, "https://www.example.com"]
  }
}
```

This example uses the single-port server and a public Worker. Replace the site ID and hosts and remove any
listener you do not use. The URL is an origin without a path. Use `host` to select a site on a shared listener.
Allow HEAD requests to `/.well-known/foliwake-redirects` with the `X-Foliwake-Probe` header. The probe never
sends a preview password. If activation reports `PUBLISH_REDIRECTS_UNSUPPORTED`, check the list, routing,
origin versions and Worker binding. Both Workers need the same site and emergency restrictions.
