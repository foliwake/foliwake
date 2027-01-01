# Redirects in site releases

## Input and validation

The optional `redirects.from` in `site.yaml` names 1 to 32 source tables. A site has one allowance across all
tables and languages of 100,000 nonempty input rows, including up to 1,000 prefix rules. A compiled table
can occupy up to 24 MiB in total. Exceeding a limit rejects the table with a diagnostic. Each entry gives a source ID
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
dot segments, controls, malformed escapes, absolute URLs and reserved routes are refused. Encoded
spellings of ordinary page names still meet the origin's early refusal. A row can answer both slash spellings.
An explicit sibling wins, even if its destination is missing. A page at the requested address always wins.

The compiler follows chains once, preserving the first move's status and taking the last supplied query and
fragment. A chain ending in a 410 becomes a 410. A cycle, duplicate, unreadable input or invalid row rejects
the table. Missing destinations, fragments used as pages and occupied sources are omitted with a diagnostic.
A final slash on a page destination is removed before chain resolution. Queries and fragments survive.
A failed source read never means deletion. A valid header-only table explicitly clears the rules. Removing
`redirects` from the site configuration reviews a removal and publishes it without a manifest.

### Prefix rows

A fixed folder of zero to 40 segments can end in `/*`, `/*.html` or `/*/<literal>`. One star captures one or more
nonempty segments. Fixed text is case sensitive. A trailing slash on a pattern is redundant. Duplicate normalized
patterns reject the table. The limit is 1,000 patterns within the row and byte limits. A destination can use one
terminal `/*` after a local page folder, with an optional query and fragment. Equal source and target patterns
are invalid. A fixed page follows normal validation and chain resolution. A 410 has no destination.

After routing, an eligible normalized miss checks the exact spelling, then its eligible slash sibling. An omitted
explicit row still blocks fallback. Search the matching folders longest first, including the root. At each depth
try the literal final segment, then the HTML ending, then the bare star. The folder itself needs a separate row.
The winning rule ends the search. Only when filling the destination star, fold ASCII capitals in the capture to
lower case. The result must be a valid, displayable page of the pinned release under its actual shell. No match
continues through another prefix or exact row. A missing, invalid, shared or inaccessible target gives the normal
miss. Adding the page later can activate that address without recompiling the pattern.

## Object and activation

The optional `redirects` in a site release contains `format` (`foliwake-redirects/1` or `foliwake-redirects/2`),
`digest` (SHA-256), `rows` and `bytes`. An absent field means no rules. The private object is stored create-only under
`redirects/sha256/<hex>` or `preview/redirects/sha256/<hex>`. It contains canonical JSON with `schema`,
`tables` and `rows`. Each row is an array in this order.

1. Normalized source, in ascending order and unique.
2. Final destination, or null for a 410.
3. Numeric status.
4. Whether this row answers only its exact spelling.
5. Zero-based index in the table dictionary of source, path and tab.
6. Physical CSV line or Sheet row, starting at 2.

### Choosing the format

With no active prefix, at most 20,000 active rows and at most 4 MiB in the original representation, write
`/1`. These are format thresholds. The tuple order, dictionary in first-use order, absence of a suppression
list, canonical bytes and digest stay unchanged, including for an empty table. Otherwise write `/2`.
Both formats use the same manifest. Its `rows` counts active rules across the whole table. Its `digest`
and `bytes` describe the root alone.

### Parts in `/2`

The root holds the prefix tuples, a sorted unique `suppressed` array of omitted patterns and a `parts`
array. A prefix uses normalized patterns in the address fields and false for exact-only. The root can
occupy up to 5 MiB. Each nonempty part has one descriptor in ascending `slot` order, containing the slot,
SHA-256 `digest`, `bytes`, active `rows` count and `omitted` count. Slots are unique integers from 0 to 127.
Use the first byte of SHA-256 of the normalized UTF-8 source without its final slash, modulo 128.
Both slash spellings and any omissions therefore share a slot. An absent slot has no rules.

Each part uses `schema: "foliwake-redirects/2"`, its own `tables`, exact `rows` and a sorted unique
`suppressed` array of omitted exact sources. A part has no directory. Each dictionary follows first use
within that object, so changing one file location cannot renumber tables in unrelated parts. A part
can occupy up to 2 MiB with at most 8,192 active and suppressed sources together. All objects count
toward the 24 MiB total. Suppressions count toward the row and pattern limits. Rechecks preserve them
and restoring a saved replacement removes its suppression.

Each channel stores parts under the same private digest key scheme as its root. Verify existing parts
and create missing ones before writing the root, then write the release. Changing one exact answer in
place writes one part and the root. A source move, line renumbering, chain changes or a change of format
can affect more objects. A prefix-only edit can change just the root. Storage moves and local data backups
include both namespaces. Back up external buckets separately. The storage graph reads the directory,
checks sizes and tracks retention by site release even when content is shared. It exposes no addresses.

Readers verify length, digest, schema, ordering, addresses and counts for every object read, including
slot membership and the directory totals. Full readers also check terminal destinations across parts.
A cold lookup reads the root and, if any parts exist, one part even for slash fallback or an empty slot.
For an empty slot the reader chooses the directory entry at the slot number modulo the number of parts,
counting from zero. It ignores that part's answer and any failure to read it. On a warm reader the root
and individual parts can be cached independently. Storage read counts and latency can differ between misses.
It checks the actual target page independently. A missing or invalid required object gives an uncached
503 before prefix fallback. Page hits need neither object. Parsed rules share the record cache budget.

### Activation

The one-port server registers the address it bound for the lifetime of the listener. The publisher probes the
site's configured live hosts or preview host on that address. Checks in the same process wait for the server
to finish starting. A separate command in the server image can probe the configured port over loopback when
the site uses the image's default configuration in its data directory. `FOLIWAKE_REDIRECT_ORIGINS` adds listeners, keyed
by site ID and channel, as an array of origin URLs or objects with `url` and `host`. Include Workers and reserve
origins. A Cloudflare cache needs a live Worker with a compatible broker.

The server compares a proposed table with the active table on the same channel. A nonempty table needs a
reader check when it raises the format, adds a source or changes a remaining row’s destination or status.
Moving rows, dropping a row or losing a target needs no check. A full rollback restores previously
accepted answers and needs a check only for a higher format. Preview, publication, unpublish, migration,
code changes and retries use the same comparison. Known listener problems can still produce a warning.

A failed check refuses the full rollback. Other operations can retain the previous rules and proceed with
their pages. The result reports `accepted: false` for the refused table and explains why. A publication of
redirects alone may fail with `PUBLISH_REDIRECTS_UNSUPPORTED`. Before resending an interrupted activation,
recovery verifies the prepared object and compares it with the parent release on that channel.
If the old conditional write can be fenced, recovery can commit a replacement release
with the same prepared pages and code and the previous rules rechecked against them.

A HEAD to `/.well-known/foliwake-redirects` carries `X-Foliwake-Probe` with 32 random hexadecimal characters.
`X-Foliwake-Redirects` returns format, site ID, channel, nonce and kind (`origin` or `worker`) separated by
spaces. A direct listener needs bounded reads. The Worker also checks the broker contract, site and emergency
rules. A ready listener answers 204 or keeps the protected preview's 401. No credentials or redirects are used.
The legacy response always names `/1`. A publisher sending `X-Foliwake-Redirect-Formats: max` gets the highest
version read by both delivery and its broker. A boolean readiness result proves only `/1`. Readers support
all versions up to their maximum. An unknown newer format is unsupported, distinct from a damaged object.
Inventory completeness and upgrades of individual replicas remain the operator's responsibility.

The same response independently reports `X-Foliwake-Settings` with the highest supported settings reader
level (a positive decimal integer), site ID, channel, nonce and kind, separated by spaces. The Worker reports
the level of its delivery bundle. The broker passes through code records.

Before changing code on live, preview or a preview branch, the publisher checks its own reader. For
[`min_reader`](releases-delivery.md) above 1 it also requires a matching answer at that level or higher
from every listener of the target channel, including before an identical resend. A missing listener or
unusable answer blocks activation. Settings cannot be omitted. Legacy releases, level 1 and unchanged
code require no settings probe.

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

On any `/2` release, ordinary page misses that reach lookup use `no-store` regardless of the rule,
target or grant. Both the broker and delivery check the resolved addresses and exclude shell fragments.
Changing the partitioned table, its code or its content release purges all mutable entries, including on rollback.

For `/1` tables, changed old addresses and slash spellings join the durable invalidation before activation.
More than 100 changed paths or a spelling unsafe for a literal BAN cause a purge of all mutable entries.
This removes cached misses, including query variants. On a site with redirects, a token can retry
an anonymous negative cache entry.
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
  and loads the root and each needed part at most once, on demand. It neither saves nor logs the list.
  The result has `release` and `answers`, one per input in order, including duplicates.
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

List, check, publication review and rollback comparison compute a result on the first page and can keep its
visible rows and summary in memory for the following pages. A first page always computes, or waits for the
same computation already running. Each request checks permissions and reads the release references, site
releases and, for a review, the preview's saved evidence again. A continuation takes a kept result only for
the same procedure, site, storage, grant, private values, release IDs with their code, content and redirect
table, and the same selection: the list channel and filter, the review pages and action with the evidence
digests, the rollback target and whether the caller may see the rows, the check's sources, snapshot
selections and working files. Anything else computes again. A kept result is not reopened in storage, so
damage that appears between pages shows on the next first page. A failed computation is not kept.
A process keeps at most four results and 96 MiB. A larger result is kept in parts, from the requested
position on, and computes once for each part instead of each page. After eviction, on another process or
after a restart a continuation computes again and answers from the same position, or gives `CURSOR_STALE`
if the result differs.

- `redirects.check({ site, channel, limit?, cursor? })` checks the selected inputs against that release's code
  and pages. It keeps `configured`, `release`, `accepted`, counts and up to 20 examples per category. `tables`
  lists the inputs that this code names, in order, each with `source`, `path` and `tab` (null for CSV). The paged
  `problems` cover every diagnostic produced, ordered by kind (error, omitted, note), table identity, physical
  row and code, with routine prefix summaries last. Each gives `kind`, `code`, `at`, `column`, `fix` and sometimes
  `related`. Diagnostic messages exclude cell text.
  The `fingerprint` covers snapshot selections, bytes read from working folders and diagnostics. Working files
  and credential values are read when a result is computed. A following page compares the file number, size
  and times of each working file with those of the first page, without reading its rows. If one differs, the
  check computes again and an edit gives `CURSOR_STALE`. An edit that keeps all of them, and a credential
  changed meanwhile, show on the next first page. Answers with the same `fingerprint` describe one reading.
  `skipped` names each unrun stage and its reason. The stages are input, duplicates and occupied sources,
  chains, targets and object validation. Independent cycles are reported together. A read or syntax error
  can prevent later checks. Fix it and check again.
- `redirects.list({ site, channel, find?, limit?, cursor? })` returns both release IDs (`live`, `preview`,
  null for a missing head) and `rows` in normalized source order. Both IDs pin all three views. The channel
  selects `live`, `preview` or `changes` from live to preview. An optional case-sensitive substring matches
  a visible source or destination on either side. A missing head contributes no rows.
- A stored row has `source`, `destination`, `status`, `exactOnly` and `at`. A location gives source ID, path,
  tab (null for CSV) and physical row. The optional `pattern` field identifies a prefix and is absent for exact rules.
  A change gives `change` (added, replaced or removed) and the applicable `before` and `after` rows.
  Destination, status and slash policy decide replacements. A line number alone does not.
- Lists exclude restricted rows before search and paging. `withheld` counts the rows, or for `changes` the
  changes, that the access rules keep out of the answer, whatever the search. It names no address.
  Clients reading an older response without `withheld` must treat the hidden count as unknown.
  Comparisons check both releases. Publication and rollback retain a `withheld: true` marker for a
  restricted change and omit both halves of the row.

### Prefix coverage

Visible prefix rows and the corresponding paged check notes include `coverage`. Single and batch address tests
return the concrete source and matching pattern without coverage. For a dynamic target, `pages` counts public
pages whose canonical lower-case capture resolves back to that page. `examples` contains up to five verified
source and destination pairs. A fixed or gone rule tests a representative capture and gives one or zero pages.
`pagesStaying` counts public source pages, `exactWins` counts visible explicit exceptions and `omitted` counts
suppressed exact spellings. The `staying`, `exceptions` and `suppressed` lists give up to five public source
paths in each category. Each is attributed to the prefix that would otherwise win. Counts describe this
sample convention, not every possible old spelling. List changes, review and rollback also compare coverage
on their respective page sets. The publication review uses the pages left after the proposed operation.

An inspection indexes the public pages once per side. Straight folder moves without competing rows, occupied
sources or access rules can use the destination count directly. To check individual pairs, each visible pattern
gets up to 32,000 divided by the number of visible patterns, rounded down. Candidates follow page path order.
If that leaves unchecked pages, `pagesAtLeast: true` means **at least** `pages` matches were verified among
`candidatesChecked` candidates. Check reports `REDIRECT_PREFIX_PARTIAL` instead of declaring an empty folder.
The other counts remain exact. Changes outside the sample may leave the displayed coverage unchanged.
Paged requests reuse summaries by content or composed selection, rules, suppressed paths, shell, access policies
and private values. Every request still checks the inputs and permissions.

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
- A full rollback verifies and restores the matching table and its parts. On unchanged code a page-only
  edit can reuse a retained `/2` root if all previously displayable paths remain displayable. Check each
  added path in its own part for an occupied explicit source. If none is occupied, retain the same digest
  without loading unrelated parts. This does not check the health of every part. Losing a path, hiding a
  target, displacing a rule or changing code causes a full recheck. Removing a target removes the rule
  from the resulting release. Rebuilding the table can restore it after the page returns.
