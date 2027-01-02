# Structured content

Some facts appear on many pages. Write them once in a table or a folder of documents, and let pages refer to them.
Foliwake calls one structured record an **entity**.

This page uses one example throughout: the history of how the map of Australia was divided into colonies. Its table
of events has one row per event, with a key, a year and a title.

## Four things {#four-things}

Foliwake content has four things. [Architecture and concepts](/guide/concepts#page-block-file-entity) explains them.

| Thing | What it is | Who owns it | How content names it |
| --- | --- | --- | --- |
| Page | A document: text and blocks | the author | a path |
| Block | A piece of a page with fields and code | the developer | `:::name` |
| File | Bytes used whole: a picture, a sound, a map | author or developer | a path |
| Entity | A record with named fields that a page can read | the author, in a table | `<collection>:<key>` |

Three words go with entities:

- A **model** says which fields an entity has, and their types. The developer writes it.
- A **collection** is a named set of entities of one model, read from one input.
- A **reference** like `events:queensland-1859` points at one entity from the text of a page.

## Turn it on {#turn-it-on}

A site reads tables only when its entry in the configuration has the setting `collections`:

```json
{ "id": "australia", "collections": {}, "sources": [ … ] }
```

Without it, syncs read no tables and pages show no entities. See
[configuration and storage](/guide/configuration-storage#collections).

## The model {#model}

A model is a JSON file in the site's code, `models/<name>.json`. This is `models/event.json`:

```json
{
  "schema": "foliwake-model/1",
  "label": { "en": "Historical event" },
  "key": "id",
  "fields": [
    { "name": "id", "type": "string", "public": true, "pattern": "^[a-z][a-z0-9-]*-[0-9]{4}$" },
    { "name": "year", "type": "int", "required": true, "public": true },
    { "name": "title", "type": "string", "required": true, "public": true },
    { "name": "source", "type": "string", "required": true, "public": true }
  ],
  "display": { "label": "title", "title": "year" }
}
```

- `key` names the field that identifies a row. The author types its value in the table. The key field must be
  public: a reference shows it in the page's HTML.
- A field is private unless it says `"public": true`. A private field never reaches a page.
- `display` says what a reference in text shows: the `label`, a `title` on hover, and an `href` if the entity is a
  link.

## The collection {#collection}

A collection is a JSON file in the site's code, `collections/<name>.json`. Its name is the prefix of references. This is
`collections/events.json`:

```json
{
  "schema": "foliwake-collection/1",
  "model": "event",
  "from": { "source": "content", "path": "data/events.json" },
  "rows": { "acknowledge": "every row of events is public" }
}
```

- `from` names the source and a [table file](#table) in it, a [Google Sheet and its tab](#google-sheets), or a
  [folder of documents](#document-collections).
- `rows` says which rows are public: all of them, as here, or only those where a field has a value:
  `"rows": { "when": { "field": "ready", "equals": true } }`. A row whose `ready` is `false` (or another value) is
  left out and not checked. A row that has values but no value in `ready` fails the sync, in CSV, JSON and Sheets
  alike: an empty CSV cell, a JSON member that is missing or `null`, a missing checkbox value. A wholly empty row is
  skipped.
- `fields` maps a model field to a column with another name, when the table's columns differ:
  `"fields": { "title": "Title (en)" }`.

`models/` and `collections/` hold only these files. Both folders travel with each code release and are never served.

## Documents instead of a table {#document-collections}

Long texts are hard to write in a table. A collection can read a folder of Markdown documents instead: a folder for
each entity, and in it one document for each language. Everything else stays: the model, the rules about public rows,
and the references on pages.

The example has a model of places with the key `id`, a localized text `name`, a number `elevation` and a private
`open`.

```json
{
  "schema": "foliwake-collection/1",
  "model": "place",
  "from": {
    "source": "content",
    "path": "place-records",
    "documents": {
      "primaryLanguage": "en",
      "languages": ["en", "fr"],
      "metadata": { "elevation": "meters" },
      "sections": { "name": { "en": "Name", "fr": "Nom" } },
      "defaults": { "open": true }
    }
  },
  "rows": { "when": { "field": "open", "equals": true } }
}
```

The document `content/place-records/stone-bridge/en.md` belongs to the place `stone-bridge`:

```markdown
---
meters: 304
---

# Name

Stone Bridge
```

Its neighbour `fr.md` has the French name below `# Nom`, and no front matter.

- **Every language has its document.** Front matter stands only in the one of the `primaryLanguage`, since its values
  are the same in every language. `defaults` gives a value to entities that do not name one.
- **A heading names a localized field.** The text up to the next heading is its value. Where a title occurs on several
  levels, write `{ "heading": "Name", "depth": 1 }`. With `"headingStyle": "atx"` only `#` headings count, so a line of
  dashes below a text makes no heading.
- **Mistakes stop the sync, with the file and line:** an unknown heading or front matter name, a heading twice and a
  missing required text. Name headings that only structure the document in `ignoreHeadings`, by language. With
  `{ "heading": "Sources", "depth": 2, "allowContent": true }` their text is left out too.
- **A line that says only the title of a section must be its heading.** With `**Notes**` or `#Notes` instead of `# Notes`
  the private notes would be a part of the public text above. Such a line is refused, also in a list, a quote or code,
  and so is a code fence that is never closed. The word inside a sentence is fine.
- **A required text is required in every language.** A missing translation stops the sync, so no page shows another
  language in its place. Leave `required` out for texts that may be missing. (In a table, one language is enough.)
- Front matter can hold lists and nested objects for a `json` field. Lists keep their order.
- Entities are in the order of their folders' names.

**No closed texts.** A collection has no text for members only. On a site with [closed blocks](/guide/closed-blocks), a
document with a mark such as `{access=club.read}` stops the sync, and the message names the file, the line and the field.
In a table a mark in a public field is an error on each page that shows the collection.

**The folder is private.** No document in it becomes a page, also one with the front matter of a page. Foliwake refuses
previews, publications and code releases when the site does not have the setting [`collections`](#turn-it-on)
(`COLLECTION_DOCUMENTS_OFF`), and when the folder is not there, spelled exactly as in `path`, or holds no entity
(`COLLECTION_DOCUMENTS_MISSING`). Use the folder for these documents only: a picture in it is refused.

- **Check `path` yourself when several folders hold documents.** Foliwake cannot know that `path` names the wrong one:
  the documents in the other folder are ordinary content then, and pages where their front matter makes them.
- **Move the documents out of the content before you take the collection out of the code.** Without the collection their
  folder is ordinary content again. A release of such code is refused while a working folder still holds them
  (`COLLECTION_DOCUMENTS_LEFT`). Git and Drive are not checked: the next sync reads what is there.

Documents are read from Markdown folders, Git and Google Drive. In a Drive folder whose source has `"docs": "read"`, a
Google Docs document named `en` can take the place of `en.md`. Use heading styles for the headings and a
[`page` table](/guide/connect-google-drive) for the front matter.

With a connected source, [sync against the new code](#adopt) before you preview it. Later syncs read only the documents
that changed, and `foliwake source pending` names them.

## The table {#table}

The table is a file in the content source (CSV, JSON or JSONL), or a [Google Sheet](#google-sheets) in a Drive
folder. The file can be in Git, in a Markdown folder, in a project folder sent to a server with `foliwake preview`,
or in a Drive folder read by the [Drive folder connector](/guide/connect-google-drive). This is
`content/data/events.json`:

```json
[
  { "id": "van-diemens-land-1825", "year": 1825, "title": "Van Diemen's Land becomes a colony of its own",
    "source": "Order in Council, 14 June 1825" },
  { "id": "queensland-1859", "year": 1859, "title": "Queensland becomes a colony",
    "source": "Letters Patent, 6 June 1859" }
]
```

- The table is private. It is never served, and a page cannot link it as a file.
- Where the table is read depends on the source:
  - A **working folder** (a local Markdown folder that is not synced) has no snapshots. Previews and publications
    read the table from the folder when they run.
  - A **synced source** (Git, a synced folder, a project folder sent with `foliwake preview`, a Drive folder) keeps
    its tables with each snapshot. Every full sync reads the table again. A sync of named pages only reads no table
    and keeps the tables of the last snapshot, unless the sync falls back to a full read.
- In a **project folder**, put the file under `content/` (`content/data/events.json` is `data/events.json`). Each
  `foliwake preview` sends it with the pages, whatever the site's `files` setting says, and the server never serves
  it. It counts against the size of one push, and goes whole, never as a pointer to an uploaded file, also when it
  is larger than the files that `foliwake preview` uploads apart. The CLI must be one that sends table files (see
  [limitations](/reference/limitations#collections)).
- In a **Drive folder**, name the file by its path in the folder, with its extension (`data/events.csv`). Upload it
  as a file; do not convert it to a Google Sheet. A shortcut is not followed, and two files of one name in one folder
  are refused. The Google Docs connector (`google-docs`) reads no table files: use a Sheet there.
- Nothing on a page changes by itself when a table changes.
- A bad row (a missing title, a key twice, a year that is not a number) fails the sync. The message names the file,
  the row and the column, never the value.

Check the files and the table before you commit them:

```bash
foliwake collection check
foliwake collection show events
```

Neither prints a value of a row. See the [CLI reference](/reference/cli#foliwake-collection-check).

## Google Sheets in Drive {#google-sheets}

A table can be a Google Sheet in the Drive folder of a source: one tab is one table, row 1 holds the column names, and
each further row is one entity. Name the Sheet by its path in the folder, without an extension, and the tab:

```json
{
  "schema": "foliwake-collection/1",
  "model": "event",
  "from": { "source": "lessons", "path": "Data/Events", "tab": "Events" },
  "rows": { "when": { "field": "ready", "equals": true } }
}
```

Without `tab`, the first tab is read. A checkbox column with `rows.when` keeps half-typed rows out: a row that is
unchecked (`false`) is not checked and is in no version, so nobody sees it. Its cells in the mapped columns are still
fetched at each sync and kept privately with the snapshot, as every read cell is. A row with values and a missing
checkbox value (the cell is empty, not an unchecked box) fails the sync, as the [collection](#collection) rule says:
insert a checkbox there, checked or unchecked.

### Setup {#google-sheets-setup}

1. Put the Sheet in the folder the source reads (the
   [Drive folder connector](/guide/connect-google-drive) reads its subfolders too; the Google Docs connector reads
   Sheets of its folder only, not of subfolders). A shortcut to a Sheet is not followed.
2. Share it with the service account (Viewer), as the folder is. A Sheet inside a shared folder is shared already.
3. Turn on the **Google Sheets API** in the Google Cloud project of the connection, next to the Drive API.
4. Sync the source. The sync reads the tab, checks every row and keeps the table with the snapshot.

### The consent {#google-sheets-consent}

- The **Drive folder connector** (`google-drive-markdown`) needs nothing new: its read-only access to Drive
  (`drive.readonly`) covers Sheets.
- The **Google Docs connector** (`google-docs`) asks for one more read-only permission to read Sheets:
  `spreadsheets.readonly` ("See all your Google Sheets spreadsheets"). Its documents are read as before. A connection
  made with an OAuth refresh token before Sheets were read must be **renewed once**: grant a new refresh token with
  that permission and put it in the source's variable. A service account needs no new grant.
- Without the permission, or with the Sheets API switched off, the sync says `SOURCE_SCOPE_MISSING` and how to fix it.
  When the live code reads the Sheet, that sync fails and the last snapshot stays selected, its pages included: fix
  the connection and sync again. When only code waiting in preview reads the Sheet, the sync is selected with a
  warning.

### Cells {#google-sheets-cells}

The model decides the type of each column, never the Sheet. Foliwake reads the value a cell holds, not the text the
spreadsheet's language shows, so the same rows give the same version from a Sheet and from a JSON file.

| Field type | What the cell may be |
| --- | --- |
| `int` | a whole number, or text of digits such as `1859` |
| `decimal` | a number, or text with a dot: `12.50`. `12,50` is an error, not a guess |
| `bool` | a checkbox, or the text `true` or `false` |
| `date` | a cell formatted as a date, or text such as `1859-06-06` |
| `datetime` | a cell formatted as a date and time, read in the spreadsheet's time zone; or text with an offset |
| `string` and the key | text; a number only when it shows its own digits (`007` from 7 is an error) |

- A date and time gets the offset of the spreadsheet's time zone (**File › Settings**) at that moment. A time that a
  clock change skips or repeats is an error. A zone Google shows as `GMT-07:00` is that fixed offset. Text needs an
  offset: `2024-07-01T10:00:00Z`.
- Format a key or text column that holds digits as **Plain text**, so `007` stays `007`.
- A formula's result is read. A formula error such as `#REF!` is an error of its row.
- An empty cell has no value; `required` refuses it. A row whose read cells are all empty is skipped.
- A row with values but no key is an error.
- Hidden rows and filtered rows are read: a filter hides nothing from Foliwake.
- Merged cells hold their value in the first cell.
- A column name that is missing gives the column letter of the nearest name as a hint; the same name in two columns
  names both letters.
- The names in row 1 of every column are read; the cells of columns no collection maps are never read.
- A number keeps the text it shows: a key shown as blank or as `007` is an error, not its digits.

Errors name the Sheet, the tab, the row and the column, never a value.

### Limits {#google-sheets-limits}

- The tab's grid (its rows and columns, also the empty ones) may have at most 200 001 rows and 256 columns, and its
  rows times the columns read at most 100 000 cells. A larger tab is refused before any data is read: delete the
  unused rows or columns.
- Every full sync reads the tab again, also when nobody edited it, because a formula can change by itself. An equal
  table changes nothing.
- A Sheet edited while it is read is read again, at most twice. A Sheet that keeps changing fails with
  `SOURCE_CHANGED`: sync again later.
- A page and a Sheet are read at different moments. The preview shows the table as the last sync kept it, and
  publication uses exactly the values you previewed.

## References in text {#references}

Write a reference as inline code or as a link:

```markdown
In 1825 `events:van-diemens-land-1825`. See [how Queensland began](events:queensland-1859).
```

- `` `events:van-diemens-land-1825` `` shows the label of the entity, here its title, with the year on hover.
- `[how Queensland began](events:queensland-1859)` keeps your text.
- An unknown key is an error. The page is left out of the preview, and the message repeats your reference.

[References in text](/guide/references-in-text#entity-references) has the details of both forms.

## Pictures, links between collections and languages {#fields}

A model's fields have a type: `string`, `int`, `decimal`, `bool`, `date`, `datetime`, `json`, `markdown`, and three
more for structured content.

### A picture {#picture}

A `file` field with `"from": "code"` names a picture shipped with the site's code, in the folder
`collections/<collection>/`. A display with an `image` shows it as a picture instead of a word:

```json
{
  "schema": "foliwake-model/1",
  "key": "code",
  "fields": [
    { "name": "code", "type": "string", "public": true },
    { "name": "image", "type": "file", "kinds": ["image"], "from": "code", "public": true },
    { "name": "name", "type": "string", "localized": true, "public": true },
    { "name": "width", "type": "int", "public": true },
    { "name": "height", "type": "int", "public": true }
  ],
  "display": { "image": "image", "alt": "name", "width": "width", "height": "height" }
}
```

- A row of the collection `marks` with `"image": "set/1.1.svg"` shows `collections/marks/set/1.1.svg` of the code.
- `` `marks:1.1` `` gives `<img class="ref ref-marks" data-ref="marks:1.1" src="/media/…svg" alt="…" title="1.1">`, with
  `width` and `height` when the row has them (whole numbers from 1 to 10 000). `[the round mark](marks:1.1)` uses your
  text as the alt text.
- A row whose picture field is empty cannot be shown as a picture: a reference to it is an error on the page.
- The picture is copied to the site's media when the page is published, and served with the restrictive headers of
  code pictures. A picture the code does not hold is an error on the page.
- The picture travels with the code release, so a new picture needs a code release. Commit it under
  `collections/<collection>/`; a folder there without a collection of its name refuses the code release.
- An SVG picture must come with the code. An SVG named by a field without `"from": "code"` fails the sync.
- A picture beside the table, in the content source, is not shown yet.

### A link to another collection {#ref}

A `ref` field holds the key of an entity of another collection:

```json
{ "name": "place", "type": "ref", "collection": "places", "public": true }
```

- A display may show a `ref` as its `label`, `title` or `alt`: `"display": { "label": "title", "title": "place" }`
  shows the place's label on hover.
- The other collection must have a key and a display, and that display may not show a `ref` of its own.
- A `ref` to a key the other collection does not have is an error on each page that shows it. The message names your
  reference and the field, never the missing key.
- The page binds both collections. A change of the place that the page shows marks the page "data updated"; so does
  pointing the event at another place, even one with the same name.

### A link {#url}

A `url` field holds a site path (`/history/queensland`) or an `https:` address. A display shows it as `href`: the
reference becomes a link. Anything else, `//host/…` and control characters included, fails the sync.

### Languages {#localized}

A `string` or `markdown` field with `"localized": true` holds one value per language. In a CSV file or a Sheet each
language is a column, `name.en`, `name.de`; in JSON the value is an object, `"name": { "en": "…", "de": "…" }`.
A page shows the value of its `lang`, else of the language without its region (`en` for `en-AU`), else of the site's
default language.

### Sets of rows per page {#scope}

`scope` in the collection lets several sets of rows share keys, picked by a page field:

```json
"scope": { "field": "region", "page": "region" }
```

- A row's `region` says which set it is in. A page with `region: xa` in its front matter sees the rows of `xa`.
- Two sets may hold the same key: they are two entities.
- A page that references a scoped collection without the page field gets an error, also when the collection is the
  target of a `ref` the reference shows.

## On your computer {#locally}

`foliwake page check` and `foliwake dev` show references as a preview does: with the tables of working folders as
they are now (other sources: as the last sync kept them), the same displays and pictures, and the same page errors.
With `--content <folder>`, both read the tables from that folder too. `foliwake dev --watch` reloads open pages after
you save a table, a model, a collection or a picture under `collections/`; it checks those files about once a second.

## Preview {#preview}

A preview shows each page with the values of the table: as the last sync kept it, or as the working folder has it
now. The page remembers the version of each
table it showed. An edit of a row the page does not show does not change the page.

## Publish {#publish}

Publish a page as you reviewed it, with `--expect` and the preview release you saw:

```bash
foliwake publish australia-index --expect sr_0123456789abcdef0123456789abcdef
```

`--expect` is required on a site whose sources are synced into snapshots; on a working folder it is optional, but only
a publication with it is held to what you reviewed.

With `--expect`, the page goes live with exactly the values of the preview. It is built from the versions of the tables
it was previewed with, which are kept in the site's store, never from the newest:

- A table edit after the preview changes nothing.
- A sync after the preview that changed only tables changes nothing either. A sync that changed the page, its
  pictures or the source's settings refuses the publication: preview again.
- The page itself is still read from where its source keeps it: the snapshot it was previewed from, or the working
  folder. So a publication works with the upstream offline, as long as that snapshot or folder is there.

In a linked project folder `foliwake publish` names your last preview by itself. Only the engine's own command, on a site
whose sources are all working folders, publishes without `--expect`: it takes the values the table has now.

When new code waits in the preview, a page is published on the live code. It is refused when the live code reads the
table under rules its version cannot answer ([Changing a model](#changing-a-model)) or maps other columns, or when it
would show other entities: preview it again on the code that goes live.

## Data updated {#data-updated}

After a sync, a page whose entities changed is **data updated**: a value it shows changed, or an entity it shows was
removed. Nothing goes live by itself. Preview the page, review it, and publish it.

A removed entity is an error only for the page you preview next. Other live pages keep their values and stay live
until someone fixes them; a publication of another page does not wait for them.

Only what a page shows counts. An edit of a field no page shows, or of a row no page names, marks nothing.

### See which pages {#data-updated-status}

In the admin, the Pages screen shows the mark **Data updated** on such a page, when the page has no other mark (new,
changed, moved or edited). The admin has no filter for these pages yet; the Pages API has one (`dataUpdated`), and it
counts them per folder. On the command line:

```bash
foliwake collection status
```

```text
preview sr_0123…, code cd_4567…
Collections:
  events: now cv_9f2c…, 3 rows
    2 pages bound to cv_11ab…
Data updated: 1 page (2 bound pages, 1 compared; usage index stored; 12 ms)
  /history: events:#3f9a1c0b27de changed
```

It names each page by its path, and each reference by its collection and a short hash of its key: the key of a row is
private, like its values. `--channel live` shows the live pages. `--json` gives the same as one JSON document (`{ "status": null }` when the
channel has no release yet).

To see what changed in a table, compare the versions the pages show with the version now:

```bash
foliwake collection diff events
```

It counts the entities added, removed and changed, and names each by a short hash of its key, with how many pages
show it. It never prints a key or a value: the table is private. When the usage of some pages is unknown (a record is
missing from the store), the page counts are lower bounds and the diff says so.

### Preview them {#data-updated-preview}

```bash
foliwake collection status --preview
```

previews the marked pages. More than 200 at once need `--yes`: a large preview is a choice, not a side effect. This is
the only command that picks the marked pages for you; a preview of pages you name, or a full `foliwake preview`, is not
limited.

## Rollback {#rollback}

`foliwake release rollback` brings back pages with the values they had. Nothing is read again. The versions of the
table that a page showed are kept as long as a release that can come back names them.

## Records for an app {#lookups}

An app, such as a quiz or a shop, needs the records themselves. Give the collection a **lookup**, and the site answers
them as JSON at its own address:

```json
"outputs": [{
  "format": "lookup", "target": "/data/recipes",
  "fields": ["title", "minutes", "tags"],
  "languages": ["en", "de"], "defaultLanguage": "en"
}]
```

Only the listed fields are there, and they must be `"public": true`. A list or an object is one `json` field. After the
code release, preview the site, look at the records, and publish the collection:

```bash
foliwake preview
foliwake collection status
foliwake publish --collection recipes --expect sr_…
```

`foliwake preview --collection recipes` renews one collection alone.

| Address | Answer |
|---|---|
| `/data/recipes.json` | the current version, its languages, fields and scopes |
| `/data/recipes/<version>/en.json` | every record in one language |
| `/data/recipes/<version>/en.json?keys=soup,bread` | up to 100 records, in this order; `null` for one that is not there |
| `/data/recipes/<version>/en/soup.json` | one record |

With a `scope`, it comes after the language: `/data/recipes/<version>/en/home.json`.

- **Keep the version.** Ask for the current one when something begins, such as an order or a test, store it, and use it
  until the end. What a version says never changes, and earlier versions stay answered after later publications and
  rollbacks.
- **No text of another language is put in.** A missing or empty text is `null`. A field that the model calls `required`
  must have a text in every language of the lookup, or the lookup is not built; the message names the record. A preview
  of the whole site then goes on, and says which lookup stays as it is on live; `foliwake preview --collection` is
  refused.
- **Pictures of the media catalog.** Write the name of an item, `asset:dishes/soup`, in a `string` field or anywhere in a
  `json` field. The record then has `{"src","srcset","type","width","height"}`: addresses on the site's own host, which
  stay for good. A picture that you replace in the catalog shows after the next preview and publication; earlier versions
  keep theirs. A name that leads nowhere refuses the lookup, and the message says in which record.
- **Errors** are `{"error":{"code":"…","message":"…"}}`. Decide by the status and the code. `503` is temporary.
- A server may keep a file in memory. Ask for it again with `If-None-Match` after an hour at the latest; on `410` the
  version was withdrawn, so delete the copy.

### Withdraw a version {#withdraw-a-lookup-version}

A published text is wrong and must not be read any more, also not by an app that kept its version. Publish the
correction first, then withdraw the old version:

```bash
foliwake collection withdraw recipes                       # lists the versions, their dates and records
foliwake collection withdraw recipes --version cp_5d0c…    # shows it again, asks, and withdraws it
foliwake collection withdraw recipes --field hint          # every version that has the field `hint`
```

From then on the site answers `410` for it, in every language and for every record. An answer that was under way at that
moment may still arrive. Connected caches are cleared at once, and again after 15 seconds; if that fails, the command
says so, and a cache may answer the text for up to a day. What a browser or an app holds already ends within a day.

A rollback of the site does not bring the version back, and the same content cannot be published again. `--undo` takes
a mistake back. If you withdraw the current version, nothing is current until the next publication.

## Changing a model {#changing-a-model}

Models and collections are site code. Pages that are already live keep what they show until you publish them again,
so a change to a model asks one question: can the table versions those pages are bound to still answer under the new
rules?

**Free changes.** These keep the pages' versions. A preview of such a page keeps its binding when it shows the same,
and a migration rebuilds it from the same version:

- the mapping: `from` and `fields`;
- a field removed, or made private;
- a new field that is not `required` (it reads as empty until the page is read again);
- labels, the `display` among public fields, `acknowledgePersonal`;
- a wider check: a longer `maxLength`, more `enum` values, a lower `min` or a higher `max`, a `pattern` removed,
  more file `kinds`, fewer `paths` of a `json` field.

**Changes that read the table again.** These need values the old version may not hold, or hold values it may not
show:

- a field made public;
- `rows`, `scope`, the key field, the collection a `ref` links to, a type, `localized`, `required`;
- a tighter or changed check, a new `pattern`, new `paths`;
- a new `required` field.

A preview on the new code binds a version read from the table under the new rules. A migration does the same for every
page it rebuilds and lists the pages whose data it read again (`COLLECTION_NEEDS_SYNC`), also a page that now shows
another collection through a `ref`: their data may have changed, so review them before you commit the migration. An
automatic code release waits for that review: the new code stays in the preview, and you release it by hand. When the
table has no column the new code maps, sync the source first. The commit brings live exactly what the migration preview
showed.

**Promotion and code rollback.** `foliwake code release` and `foliwake code rollback` keep every live page as it is:
nothing is rendered or read again. When live pages are bound to a collection whose rules the new code changes or
removes, or reads from other columns, the command warns (`COLLECTION_CONFIG_CHANGED`) and names the pages. A field the
new code makes private stays in those pages until you publish them again. After a collection is removed, a page that
still references it fails when previewed (`COLLECTION_REMOVED`): remove the reference, or bring the collection back.

A full `foliwake release rollback` brings back pages and code that were live together. It asks first.

## Adopt collections on a live site {#adopt}

A site that already has live pages turns collections on with a migration, so every page is reviewed with the new code
before it goes live. This also holds for a collection that live code does not have yet.

1. Turn the setting on: `foliwake site set collections '{}'`. Nothing changes until code has collections.
2. Add the models, the collections and their tables, and prepare the code: `foliwake code prepare` prints `cd_…`.
3. Sync against that code: `foliwake source sync --code cd_…`. A sync reads the tables of live code and of the code
   waiting in preview; with `--code` it also reads the tables the prepared code names. The sync first checks that
   code: a code release that is missing or invalid stops it. A table that live code reads must still be readable, or
   the sync fails as always. A problem with a table that only the prepared code needs is a warning and does not stop
   the sync, so read its warnings: a table the sync could not read is missing in the next step.
4. `foliwake migration prepare cd_…` rebuilds every page with the new code and binds the references; live does not
   change. Review the preview.
5. `foliwake migration commit --expect sr_…@cd_…` makes exactly the reviewed pages and code live.

You do not need `foliwake code release` first. If the tables change after step 3, sync with `--code` again before
step 4. A plain `source sync` keeps the tables the prepared code names once the migration waits in preview: that
code is then the code waiting in preview.

## More {#more}

- The contract: [structured-content.md](https://github.com/foliwake/foliwake/blob/main/docs/contracts/structured-content.md).
- Limits: 50 collections per site, 5 000 entities per collection that pages reference, 64 fields per model.
  [Current limitations](/reference/limitations#collections) lists what is not done yet.
