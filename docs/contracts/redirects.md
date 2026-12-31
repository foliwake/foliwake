# Redirects in site releases

## Input and validation

The optional `redirects.from` in `site.yaml` names 1 to 32 source tables. Each entry gives a source ID
(default `content`) and a relative CSV path or a Sheet path and tab. A sync reserves CSV inputs and uses the
selected snapshots for remote sources. When a collection uses the same input, its live projection is kept first.
The union of columns must fit the remaining budget and agree with the first read. Failure to add redirect
columns leaves the live projection usable. Both the live and the pending code can name inputs. If the code
being checked has no redirect sources, snapshot sync uses the release heads already read for the page ledger
to find a table on the other channel. A site without tables needs no extra store reads.

`Source` and `Destination` are required headings. `Status` is optional. Empty rows are ignored. A row has
a local source path and a local page destination, optionally with a query and fragment. Blank status means 301.
The other moves are 302 and 308. A 410 requires an empty destination.

Paths are case sensitive. Segments are decoded once, normalized to NFC and escaped again. Unsafe separators,
dot segments, controls, malformed escapes, wildcards, absolute URLs and reserved routes are refused. Encoded
spellings of ordinary page names still meet the origin's early refusal. A row can answer both slash spellings.
An explicit sibling wins, even if its destination is missing. A page at the requested address always wins.

The compiler follows chains once, preserving the first move's status and taking the last supplied query and
fragment. A chain ending in a 410 becomes a 410. A cycle, duplicate, unreadable input or invalid row rejects
the table. Missing destinations, fragments used as pages and occupied sources are omitted with a diagnostic.
A final slash on a page destination is removed before chain resolution. Queries and fragments survive.
A failed source read never means deletion. A valid header-only table explicitly clears the rules. Removing
`redirects` from the site configuration reviews a removal and publishes it without a manifest.

## Object and activation

The optional `redirects` in a site release contains `format` (`foliwake-redirects/1`), `digest` (SHA-256),
`rows` and `bytes`. An absent field means no rules. The private object is stored create-only under
`redirects/sha256/<hex>` or `preview/redirects/sha256/<hex>`. It contains canonical JSON with `schema`,
`tables` and `rows`. Each row is an array in this order.

1. Normalized source, in ascending order and unique.
2. Final destination, or null for a 410.
3. Numeric status.
4. Whether this row answers only its exact spelling.
5. Zero-based index in the table dictionary of source, path and tab.
6. Physical CSV line or Sheet row, starting at 2.

The limits are 20,000 input rows and 4 MiB of compiled bytes. The reader verifies the length, digest, schema,
row count, order, addresses and terminal destinations before lookup. Missing or damaged objects fail with 503 on
a lookup. Ordinary page hits never need the object. A cached parsed table is charged to the release record budget.

The one-port server registers the address it bound for the lifetime of the listener. The publisher probes the
site's configured live hosts or preview host on that address. Checks in the same process wait for the server
to finish starting. A separate command in the server image can probe the configured port over loopback when
the site uses the image's default configuration in its data directory. `FOLIWAKE_REDIRECT_ORIGINS` adds listeners, keyed
by site ID and channel, as an array of origin URLs or objects with `url` and `host`. Include Workers and reserve
origins. A Cloudflare cache needs a live Worker with a compatible broker.

Only a newly selected table with new or changed answers requires a probe on its channel. Unchanged tables,
removals, unpublishing and full rollback skip it. A failed check leaves the previous rules in place for
a preview, page publication or migration. The result reports `accepted: false` and explains why. A publication
of redirects alone may fail with `PUBLISH_REDIRECTS_UNSUPPORTED`. Before resending an interrupted activation,
recovery checks delivery again. If the old conditional write can be fenced, recovery can commit a replacement
release with the same prepared pages and code and the previous rules rechecked against them.

A HEAD to `/.well-known/foliwake-redirects` carries `X-Foliwake-Probe` with 32 random hexadecimal characters.
`X-Foliwake-Redirects` returns format, site ID, channel, nonce and kind (`origin` or `worker`) separated by
spaces. A direct listener needs bounded reads. The Worker also checks the broker contract, site and emergency
rules. A ready listener answers 204 or keeps the protected preview's 401. No credentials or redirects are used.
Inventory completeness and upgrades of individual replicas remain the operator's responsibility.

## Delivery

Malformed escapes and alternate encodings of page names return 404 before a store read. For a valid escaped
legacy address the origin pins the channel reference and checks the site release before authorization.
Without rules it returns the same 404 with no content, code, access file or table read.

On GET or HEAD, after route and source access checks and a page miss, look up the rule for the pinned release.
A move requires a page that the shell can display. Never look up another rule for its destination. Append the
request query before any fragment only if the destination has no query and the incoming query is safe. Use a
root-relative `Location`. A 410 sends no location. All these responses have an empty body, `no-store` and
`X-Site-Generation`. Preview keeps its private caching, authentication, indexing and branch compatibility rules.

Service-token grants are checked separately for the source, its applicable aliases and the final page. Emergency
rules still win. When a rule cannot be shown the normal answer for the same path without a rule applies, including
status, body and cache headers. The broker independently pins live and checks both ends. Its lookup returns at
most one authorized rule with no provenance. Delivery cannot request the table as an object or a stream.

Changed old addresses and slash spellings join the durable invalidation before activation. More than 100 changed
paths, or a spelling unsafe for a literal BAN, cause a purge of all mutable entries. This removes cached misses,
including query variants. A token can retry an anonymous negative cache entry on a site with a redirect table.
Cache probes accept 301, 302, 308 and 410 with a current generation and never follow the response.

## Inspecting redirects through core

The `redirects` procedures require the site's preview permission. They read stored releases and selected source
inputs without starting an operation, syncing a source, writing a release or changing a reference. The two POST
reads use the mutation wire format so long inputs stay out of URLs. Send each alone. Neither starts a mutation
trace. A stored release test applies its explicit access rules without a service token. The listener can also
have deployment restrictions and emergency rules that core cannot see.

### Testing one or more paths

- `redirects.test({ site, channel, address })` remains a query. The channel is `live` or `preview`.
- POST `redirects.testBatch({ site, channel, addresses })` takes 1 to 1,000 paths starting with `/`, each at most
  8,192 characters. The entire serialized request must fit in 1,000,000 bytes. The server reads one release
  and loads its table at most once, on demand. It neither saves nor logs the list. The result has `release`
  and `answers`, one per input in order, including duplicates.
- Each answer gives `release`, `status`, `reason` (page, redirect, gone or absent), `source` and `destination`.
  The last two are null when inapplicable. A matching rule adds `match` with the explicit source and its `at`
  location. The effective destination includes any inherited query. A chain points to its final page while
  `match` identifies its first row. An unavailable table gives affected batch entries 503 and `unavailable`.
  A page hit costs no table read.
- The requested spelling, normalized path, slash alias without its final slash, actual source and destination
  page must all be open. A closed path answers like an absent rule, with no match or destination.

### Paging

Give an optional `limit` from 1 to 100 (default 100). Repeat the request with the returned `cursor` until it
is null. `total` counts the whole list. A cursor holds a fingerprint and position. A changed release, input
or filter gives `CURSOR_STALE`. Start over. A malformed position is invalid.

- `redirects.check({ site, channel, limit?, cursor? })` checks the selected inputs against that release's code
  and pages. It keeps `configured`, `release`, `accepted`, counts and up to 20 examples per category. The paged
  `problems` cover every diagnostic produced, ordered by kind (error, omitted, note), table identity, physical
  row and code. Each gives `kind`, `code`, `at`, `column`, `fix` and sometimes `related`. No cell text is returned.
  The `fingerprint` covers snapshot selections, bytes read from working folders and diagnostics. Continuations
  recheck those inputs and the release. `skipped` names each unrun stage and its reason. The stages are input,
  duplicates and occupied sources, chains, targets and object validation. Independent cycles are reported
  together. A read or syntax error can prevent later checks. Fix it and check again.
- `redirects.list({ site, channel, find?, limit?, cursor? })` returns both release IDs (`live`, `preview`,
  null for a missing head) and `rows` in normalized source order. Both IDs pin all three views. The channel
  selects `live`, `preview` or `changes` from live to preview. An optional case-sensitive substring matches
  a visible source or destination on either side. A missing head contributes no rows.
- A stored row has `source`, `destination`, `status`, `exactOnly` and `at`. A location gives source ID, path,
  tab (null for CSV) and physical row. The optional `pattern` field is reserved and absent for exact rules.
  A change gives `change` (added, replaced or removed) and the applicable `before` and `after` rows.
  Destination, status and slash policy decide replacements. A line number alone does not.
- Lists exclude restricted rows before search and paging. Comparisons check both releases. Publication and
  rollback retain a `withheld: true` marker for a restricted change and omit both halves of the row.

## Publication and rollback

POST `redirects.review({ site, expect: { live, preview }, pages, unpublish?, limit?, cursor? })` reads the
accepted preview on the current live code. Give explicit page IDs, or an empty list for the table alone.
With `unpublish: true`, name at least one live page to remove. The answer names both releases and gives
`redirectReview`, `omitted`, `total`, `rows` and `cursor`. It lists omissions first (`change: "omitted"`, code
and location), then changes from live in source order. Even a header-only table shows all removals.
For a combined publication, `removedIfPagesOnly: true` marks a live rule that the pages alone would remove
if the requested table were refused. This includes a replacement whose old destination would disappear.
The same access checks apply to these rows.

An occupied source stays out of the preview object. For an otherwise valid row, the preview explains that
taking the page off live with the table can activate it. The state database keeps omitted row numbers by table
and reason. Separately it keeps the normalized replacement rules and the page ID occupying each address.
Each set is stored once by digest. Page-only previews carry the evidence forward and can add newly occupied
rows. Neither rejected tables nor rows omitted for missing targets supply replacements. Refresh older previews
to record replacements. An incomplete omission record requires a fresh preview. The server never substitutes
a new source read for the preview. A changed head refuses the read with `REDIRECT_REVIEW_STALE`.

With `unpublish: true`, the server retries a saved row only when the same page ID owns that path on live and
this operation removes it. The address must be free in the result. Removing a draft from preview, publishing
just the table or taking another page off live does not qualify. Moving a page with its table still uses the
ordinary preview rule at the old path. Two rows for the same normalized source reject the table even when a
page occupies it.

The server checks the resulting pages and shared parts. It resolves chains through the restored rows in the
selected table, preserving the first status and the usual query and fragment rules. It never follows a newly
exposed slash alias. A missing final page leaves out every affected row as `REDIRECT_TARGET_MISSING`, once each.
A circle or an invalid compiled object refuses the table. Pages can still be taken off live. The review and
the operation count only the omissions that remain. Live rules retained without a replacement table keep their
stored final destinations and lose any row whose target disappeared.

Pass the same `expect`, page IDs and `redirectReview` to `channels.publish` or `channels.unpublish`, with
`includeRedirects: true`. Confirm omissions explicitly with `acceptRedirectOmissions: true`. The server checks
the fingerprint against the site, releases, table, action, page set and omissions. For unpublication it also
covers the saved replacements and the digest of the table rebuilt with them. A pinned live release prevents
rebasing. An unpinned publisher repeats the selection and target checks against each new live base. Recovery
verifies the prepared replacement object before resending a write. An unmatched confirmation refuses the table.
A combined request can still apply its pages. Earlier callers can confirm omissions already in their preview,
but new omissions from the selected pages need a matching confirmation.

When redirects were requested, the operation result's `accepted.pages` and `accepted.redirects` report each
part separately. A requested part already satisfied counts as accepted. An empty page selection counts as false.
A rejected table can leave a successful page operation. Check the operation state and both flags.

- A full `channels.preview` refreshes rules. A selected preview preserves the previous table unless
  `includeRedirects` is true. `channels.publish` accepts the same flag and requires the reviewed preview.
  An empty page list with the flag selects only redirects. `channels.unpublish` with the flag needs both
  `expect.live` and `expect.preview`. A code-only grant cannot publish redirect edits through a migration.
- Read the operation's optional `redirects` report. A rejected table leaves page work independent. Set
  `acceptRedirectOmissions` to confirm omitted rows for a reviewed publication or migration commit. A publication
  of only redirects refuses unconfirmed omissions. A combined publication can proceed with pages alone.
  A migration takes a changed, reviewed table only with permission to publish content and any necessary
  confirmation. Otherwise it rechecks the live rules. An unchanged digest needs no new confirmation.
  If the reviewed object is missing or damaged, a combined publication rechecks the live rules against the
  resulting pages. A damaged live table can be left out to release code or remove a page. The operation reports this in
  `redirects.message` and `warnings`. A full rollback still verifies the object it restores.
- A full rollback restores the matching table. Page or code changes recheck retained rules. Removing a target
  removes the rule from the resulting release. Rebuilding the table can restore it after the page returns.
