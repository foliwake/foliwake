# Closed blocks and reader access contract

A page of a site with the setting `readers` can hold blocks for the holders of one right. It is published with two
bodies from one source, and the origin chooses between them for each request. Guide:
[Blocks for members only](../../website/guide/closed-blocks.md).

## 1. The setting

`site.yaml`: `readers: { right: <name> }`. A name is lower-case words joined by dots (`[a-z][a-z0-9-]*`), at most 64
characters. The engine gives it no meaning: it compares names.

Code with the setting is written with `site_settings.min_reader: 2` ([releases-delivery.md](releases-delivery.md) §3.2).
Code without it keeps level 1, and its record keeps its bytes. A record that has `readers` and a lower level is invalid.

A listener with a shared response cache has reader level 1, because it gives one stored answer to every reader. It
reports that level to a publisher, so the release is refused before it goes live (`CODE_SETTINGS_UNSUPPORTED`), and it
answers `503` for such code. The Cloudflare Worker is one of these.

## 2. The mark

`:::name [word] {access=<right>}` closes a block for everybody without the right; `{access=!<right>}` is the inverse. The
mark is the last word of the opening line. It is read on `blocks-v3` pages only, for blocks of the site.

| Code | When |
|---|---|
| `ACCESS_MARK_INVALID` | The mark cannot be read |
| `ACCESS_MARK_UNREAD` | The line opens no block where it stands, or the mark is not on an opening line |
| `ACCESS_RIGHT_UNKNOWN` | It names another right than the code |
| `ACCESS_NOT_CONFIGURED` | The code has no `readers` |
| `ACCESS_ONLY_INVERSE` | Every mark of the page is an inverse one, so nothing is closed |
| `ACCESS_UNSUPPORTED` | Another dialect, a page made of a document, a section, an `access` key, the header or footer of other pages, or a page that also uses the media catalog, data files, collections or reference links |
| `ACCESS_MARK_AS_TEXT` (warning) | What looks like a mark with a mistake in it stands in code, so the page shows it |
| `ACCESS_LINK_LOST` (warning) | A link of the page names an anchor or a section of it that one version does not have |

All but the last two are errors, in a preview and a sync too.

**On a site with `readers`** the source is searched as its author reads it: after Unicode normalisation, without
invisible and combining characters, with look-alike letters, character references and backslashes resolved.

- **A mark** is a brace, the word `access` or a spelling one letter away from it, and `=` or `:`. Wherever it stands it
  is read on the opening line of a block, or it is an error: in a sentence, in any code, in the front matter. Code is no
  excuse, because a fence that its author forgot to close cannot be told from one that was meant. Only a backslash
  outside code, `\{access=…}`, shows it as text.
- **A mark with a mistake in it** has no such form: on a line that begins with `:::`, a brace with `access`, `access=`,
  `access:` or the name of the right; anywhere, the right behind a brace, behind `access=`, or behind `access` in round
  or square brackets. It is an error outside code, and in code the warning `ACCESS_MARK_AS_TEXT`. Another key in braces,
  `{user: club.read}`, an anchor and the query of an address are none.

A line that begins with `\:::` opens no block. A `component` fence is not code. What stands in neither form is text,
such as other brackets with letters or signs that the search does not know.

**On a site without the setting** a last word that begins with `{access`, or a mark glued to the block's name, is an error
on an opening line; every other word keeps its meaning. Code and a line that begins with `\:::` show a mark as text.

**A page that a source made of a document** takes no mark. It is one whose location map is not `identity`
([content-source-plugins.md](content-source-plugins.md)): Google Docs, Drupal, and other plugins that write Markdown
themselves. Each paragraph, heading, cell and code of it, and its front matter, is searched by its text, without the
backslashes and the emphasis that the source wrote, with the same rule, and every mark is `ACCESS_UNSUPPORTED`. On a
site without `readers` that is so for a mark on an opening line only. The engine does it, in a sync, an author's view, a
preview and a publication; a plugin has no rule of its own.

**A collection** takes no mark either, on a site with `readers`: its documents are searched like such a page, and of a
table the public texts ([structured-content.md](structured-content.md) §5.3, §5.7). The collection is then
`ACCESS_UNSUPPORTED`, and so is each page that references it.

## 3. Two bodies

Both versions are compiled from one reading of the file. The page cache may read the file once more, to know its digest.
Heading anchors, sections and their errors are those of the page as it is written. Each version is then compiled from a
copy that never held the other blocks. A section whose only content was taken out is not in that version, and neither are
its ID and its properties.

The facts of the page are those of the public version: title, description, page image, fields, and so the indexes and the
sitemap. What the page depends on is of both: pictures, stored files, blocks, checked links and the source digest. An
error in either version stops the page.

## 4. The record

A content entry of such a page has one more field beside `body`:

```json
"full": { "right": "club.read", "body": "sha256:…" }
```

`body` is always the public one. `full` is part of the entry digest, and its body is one of the entry's stored objects,
so a preview, a publication, a migration, a rollback and a storage move take both. An entry without `full` keeps its
bytes and its digest. When the last closed block is gone, so is the field.

**An entry goes out only with code that declares its right** and does not use the page as a header or footer. The rule
sees every entry of a release and holds for a preview, a publication and its rebase, a code release, a code rollback and
both steps of a migration.

## 5. The choice

One function chooses the body for the page and its `.plain.html`, GET and HEAD. An entry without `full` is not looked at
further: no read, no question to a provider.

| Channel | Body |
|---|---|
| Live, the provider confirms the right | `full.body` |
| Live, anything else | `body` |
| Preview or branch host with a password | `full.body`; with `?version=public` the public one |
| Preview or branch host without a password | `body` |
| Preview or branch host whose code does not declare the right | `409`, at both addresses |

The right is compared with the clock again when the body has been read; one that ended meanwhile gives the public version.
Live code that does not declare the right opens nothing; publication refuses the pair, and the log names it. A missing or
damaged full body is `503` for its reader, never the public body. On live no query parameter is looked at.

**Live headers** of a page with `full`, for every reader: `Cache-Control: private, no-store`, without `ETag`, `Cache-Tag`
and `CDN-Cache-Control`. Conditional requests get `200`. Previews keep `no-store, private` and an ETag that names the
version, for the page and its `.plain.html`, also when both versions have the same bytes. `<page>.md` of such a page is
served by a preview with a password only; else `404` with `X-Markdown-Unavailable: closed-blocks`.

Varnish stores none of these answers. Its rules keep for 120 seconds that a `200` with exactly `private, no-store` is not
stored, so that readers of one address do not wait for each other; a cacheable answer takes that place at once.

A service token opens a path and names no reader: whoever asks with one gets what the provider says of the same request.
The read broker serves `body` only.

## 6. The provider

```ts
interface ReaderRequest {
  site: string;
  method: string;
  url: string; // under the site's live address, else under the Host of the request
  headers: Readonly<IncomingHttpHeaders>;
  signal: AbortSignal; // aborted after 2 seconds
}
type ReaderResult =
  | { kind: 'session'; state: 'guest' | 'signed-in'; rights: readonly string[]; validUntil: number | null }
  | { kind: 'unavailable' };
interface ReaderProvider {
  read(request: ReaderRequest): Promise<ReaderResult>;
}
```

It is a yes only when `kind` is `session`, `state` is `signed-in`, `rights` holds the right of the entry, and
`validUntil` (milliseconds since 1970) is a finite moment still to come. A guest, a missing right and a moment that has
passed are ordinary answers. `unavailable`, an error, another shape, a right without a moment and no answer in time are
logged in one line with the path and the reason; what the provider threw is not. At most 500 requests of a site wait at
once. Any more get the public version without a question, and one line says so until half of them have gone. What a listener
of `signal` throws is dropped: it ends neither the answer nor the process.

`foliwake server` loads the providers from `FOLIWAKE_READERS`, the absolute path of a module whose default export is
`(siteId) => ReaderProvider | null`. It is asked once for each site, and the provider is kept until a restart. A module
that cannot be used stops the start; for a site that is added later, the served list stays as it was. A provider is for
the live listener only, and never beside a response cache. A listener of one site with a provider on a preview, or beside
such a cache, is not created. A listener of several sites is not created with a provider beside such a cache either; for
previews it leaves the provider of a site out, so a preview never asks one.
