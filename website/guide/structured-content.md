# Structured content

Some facts appear on many pages: a list of events, the names of places, the signs of a road code. Write them once,
in a table, and let pages refer to them. Foliwake calls one row of such a table an **entity**.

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
- A **collection** is a named set of entities of one model, read from one table.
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

- `from` names the source and the table file in it, or a [Google Sheet and its tab](#google-sheets).
- `rows` says which rows are public: all of them, as here, or only those where a field has a value:
  `"rows": { "when": { "field": "ready", "equals": true } }`. A row whose `ready` is `false` (or another value) is
  left out and not checked. A row that has values but no value in `ready` fails the sync, in CSV, JSON and Sheets
  alike: an empty CSV cell, a JSON member that is missing or `null`, a missing checkbox value. A wholly empty row is
  skipped.
- `fields` maps a model field to a column with another name, when the table's columns differ:
  `"fields": { "title": "Title (en)" }`.

`models/` and `collections/` hold only these files. Both folders travel with each code release and are never served.

## The table {#table}

The table is a file in the content source (CSV, JSON or JSONL, in Git or in a Markdown folder), or a
[Google Sheet](#google-sheets) in a Drive folder. This is `content/data/events.json`:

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
  - A **synced source** (Git, a synced folder) keeps its tables with each snapshot. Every full sync reads the table
    again. A sync of named pages only reads no table and keeps the tables of the last snapshot, unless the sync
    falls back to a full read.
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

[Writing content](/guide/writing-content#entity-references) has the details of both forms.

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

A publication without `--expect` takes the values the table has for the site now, as a preview does.

When new code waits in the preview, a page is published on the live code. It is refused when the live code reads the
table under other rules or maps other columns, or when it would show other entities: preview it again on the code
that goes live.

## Data updated {#data-updated}

After a sync, a page whose entities changed is **data updated**: a value it shows changed, or an entity it shows was
removed. Nothing goes live by itself. Preview the page, review it, and publish it.

A removed entity is an error only for the page you preview next. Other live pages keep their values and stay live
until someone fixes them; a publication of another page does not wait for them.

The status view of data updated pages comes later. Until then, preview a page to see its current values.

## Rollback {#rollback}

`foliwake release rollback` brings back pages with the values they had. Nothing is read again. The versions of the
table that a page showed are kept as long as a release that can come back names them.

## Changing a model {#changing-a-model}

Changing a mapping (`from`, `fields`) is safe: pages keep their values when they show the same.

Changing what a model or a collection allows (a field, a type, the row rule, the key) is refused while live pages show
that collection (`PUBLISH_COLLECTION_RULES_CHANGED`). The same holds for removing a collection. Support for such
changes comes later. See [current limitations](/reference/limitations#collections).

## More {#more}

- The contract: [structured-content.md](https://github.com/foliwake/foliwake/blob/main/docs/contracts/structured-content.md).
- Limits: 50 collections per site, 5 000 entities per collection that pages reference, 64 fields per model.
  [Current limitations](/reference/limitations#collections) lists what is not done yet.
