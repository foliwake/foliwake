# Structured content: models, collections and entity bindings

Status: **draft.** The file formats, `project`, `derive`, the records and their digests are implemented by
`@foliwake/tabular-core` ([packages/tabular-core](../../packages/tabular-core)), with golden vectors (§9). The engine
captures `models/` and `collections/` in code releases and, on a site with the setting `collections`, reads the
table files they name at sync and derives their versions (§5.4, §5.5). On such a site **a page renders references
to entities in text**, binds the versions it was rendered from (§6), and **goes live built from the versions it was
reviewed with** (§6.7); a rollback restores pages with their bindings. Code that changes a model or a collection
keeps live pages as they are and warns; a migration preview rebuilds them from their own versions when the new rules
can read those, and reads their tables again when not (§6.8). A site without these folders or without the setting
sees no change. Table files are read from Git, Markdown folders, pushed project folders and Drive folders
(§5.4); Google Sheets tabs are read by the Drive plugins (§5.6). A collection can also read a folder of Markdown
documents, one per language in each record's folder (§5.7). A reference shows a term or a picture shipped with
site code, a `ref` it shows is a use of its own, and scoped and localized values follow the page (§6.0). Pages whose
shown values changed are found through a usage index, without reading page bodies, and shown as "data updated" on the
Pages answers and by `foliwake collection status` (§6.9). Pictures beside a table, block fields, outputs and row pages
come with later changes, each of which amends this
document.
The output `lookup` gives apps the public part of a collection as JSON (§5.8).

Foliwake content has four things:

| Thing | What it is | Who owns it | How content names it |
|---|---|---|---|
| **Page** | a document: text and blocks | the author | a path |
| **Block** | a piece of a page with fields and code | the developer, in site code | `:::name` or a Docs table |
| **File** | bytes used whole: a picture, a sound, a map, an indexed file | author or developer | `asset:<name>` or a path |
| **Entity** | a record with named fields that a page can read | the author, in a Sheet or a table file | `<collection>:<key>` |

A file is consumed as bytes; an entity is consumed through its declared fields. The table a collection is read
from is neither: it is a private input and is never served.

One rule says how entities reach visitors: **values written into a page travel with the page**. They are previewed,
published and rolled back with it. A page records which collection versions it was rendered from (§6); a source is
never read at publication.

## 1. Terms and names

### 1.1 Terms

- **Model**: the fields of one kind of entity and their types. `models/<name>.json` in site code (§2).
- **Collection**: a named set of entities of one model, read from one place (a Sheet tab, a CSV, JSON or JSONL
  file). `collections/<name>.json` in site code (§3). Several collections may share a model.
- **Entity**: one row of a collection. Its identity is `(collection, scope, key)` (§2.6).
- **Reference**: `<collection>:<key>`, written in text or in a block field; `<collection>:*` names the whole
  collection. The syntax and HTML of references in text are those of
  [content-components.md](content-components.md) §3.7.
- **Raw table**: the cells a source gave for the columns a collection maps, stored privately with the source's
  snapshot (§5.4).
- **Mapping**: where a field's cells are read: the source item and a column per field (§3.2, §3.3).
- **Rules**: what shapes values and exposure: the model, the row rule, the scope and the normalizer (§4.2).
- **Collection version**: the immutable, normalized rows of one collection under one set of rules (§4).
- **Uses record**: what one page took from collections, per occurrence (§6.2).
- **Binding**: the versions a page was rendered from and the digest of its uses record (§6.3).

### 1.2 Names

| Name | Rule |
|---|---|
| model, collection | `[a-z][a-z0-9-]{0,31}`: the file name without `.json` |
| reserved collection names | `asset`, `page`, `pages`, `http`, `https`, `mailto`, `tel`, `data` |
| model field | `[a-z][a-z0-9_]{0,31}`, the rule of page fields |
| key | 1 to 64 of `A-Z a-z 0-9 . _ -`, starting with a letter or a digit (§2.6) |
| language | `[a-z]{2,3}(-[A-Za-z0-9]{2,8})*`, as a page's `lang` |
| source | `[a-z][a-z0-9-]{0,39}`, the id of a content source of the site |

A key carries no space, `)`, backtick, `:` or `/`, so both reference forms can hold it. `*` is not a key: it names
the whole collection.

## 2. Model `foliwake-model/1`

### 2.1 The file

```json
{
  "schema": "foliwake-model/1",
  "label": { "en": "Historical event" },
  "key": "id",
  "fields": [
    { "name": "id", "type": "string", "public": true },
    { "name": "year", "type": "int", "required": true, "public": true, "label": { "en": "Year" } },
    { "name": "title", "type": "string", "required": true, "public": true, "localized": true },
    { "name": "place", "type": "ref", "collection": "places", "public": true },
    { "name": "picture", "type": "file", "kinds": ["image"], "public": true },
    { "name": "ready", "type": "bool" }
  ],
  "display": { "label": "title", "title": "year" }
}
```

| Member | Rule |
|---|---|
| `schema` | required, `"foliwake-model/1"` |
| `fields` | required: 1 to 64 fields (§2.2), names unique. There is no "any other field" |
| `key` | optional: the name of the key field (§2.6). A model without a key is **keyless** |
| `display` | optional: what a reference in text shows (§2.5) |
| `label` | optional: language → text, 1 to 32 languages, texts of 1 to 200 characters |
| `acknowledgePersonal` | optional: names of public fields that look personal and are meant to be public (§5.3, P4) |

A file is UTF-8 JSON of at most 64 KiB, at most 16 levels deep. A member name twice in one object, an unknown
member, a wrong type or a missing part is refused with its JSON path (§8); an unknown or missing member is named by
its own path (`$.fields[1].colour`), a member name twice by `$`. Numbers are whole numbers as written, and `-0` is
refused. Every text that a record holds (labels, `enum` values, `pattern`, column names, paths, tabs, a `when` text)
must be canonical text: NFC, well-formed, every code point assigned (indexed-file.md §6.1). So every accepted file
can be digested.

### 2.2 Fields

| Member | Rule |
|---|---|
| `name` | required, a field name (§1.2) |
| `type` | required (§2.3) |
| `required` | `true` or `false`, default `false`. A row without a value is an error; else a missing value is `null` |
| `public` | `true` or `false`, default `false`. Only a public field can reach a visitor (§5.3) |
| `localized` | `string` and `markdown` only. The source holds one value per language (§3.3) |
| `label` | a label map, as the model's |
| type members | the members of §2.3 and §2.4, each only on its own type: `pattern` on an `int` field is refused |

### 2.3 Types

| Type | Value in a version | Own members |
|---|---|---|
| `string` | NFC text | `pattern`, `maxLength`, `enum` (§2.4) |
| `int` | a safe integer | `min`, `max` (§2.4) |
| `decimal` | decimal text, digits as written (`-?[0-9]{1,40}(\.[0-9]{1,40})?`) | — |
| `bool` | `true` or `false` | — |
| `date` | `YYYY-MM-DD` | — |
| `datetime` | ISO 8601 with an offset ([indexed-file.md](indexed-file.md) §6.2) | — |
| `json` | canonical JSON, at most 16 levels | exactly one of `paths` (1 to 64 JSON pointers of object members, each leading to a scalar) or `"acknowledgeSubtree": "all of <name> is public"` (P3) |
| `markdown` | Foliwake Markdown text | — |
| `ref` | the key of an entity of another collection; a visitor sees the target's display (§5.2) | `collection` (required): that collection's name |
| `file` | a file reference as written: a relative path (§5.4) beside the table, or with `"from": "code"` under `collections/<collection>/` of the site code (§5.3); later `asset:<name>` | `kinds` (1 to 6 of `image`, `audio`, `geojson`, `text`, `indexed`, `video`); `"from": "code"` for a picture shipped with site code, whose `kinds`, when given, include `image` |
| `url` | a site path (`/…`, not `//…`) or an `https:` address | — |

A localized value in a version is an object of language → text holding the languages that have a value, or `null`
when none has.

### 2.4 Value checks and `pattern`

| Member | Type | Rule |
|---|---|---|
| `maxLength` | `string` | 1 to 65 536 code points. Without it a `string` value has at most 200 |
| `enum` | `string` | 1 to 256 different texts of 1 to 200 characters; the value is one of them |
| `min`, `max` | `int` | safe integers, `min` at most `max`; bounds are inclusive |
| `pattern` | `string` | below |

**Version-1 restrictions.** Each check belongs to the one type above; on any other type it is refused. So these
combinations are not supported in this version: `min` and `max` on `decimal`, `date` or `datetime`; `maxLength`,
`pattern` and `enum` on `markdown` or `url`; `enum` on `int`; `localized` on any type but `string` and `markdown`.
On a localized `string`, the checks apply to each language's text. A later version may add combinations; it will
not change what the supported ones mean.

`pattern` is a regular expression in **RE2 syntax**: no back-references, no look-around, no possessive or atomic
groups. It is matched against the **whole** value, as RE2's full match: `^` and `$` are allowed and change nothing.
The source has 1 to 256 code points; a repetition count is at most 1 000, also as the product of nested counts; and
the compiled program has at most 1 000 instructions. The reference implementation compiles and matches with
**re2js 2.11.0** (MIT licence, pure JavaScript, a port of RE2), whose matcher runs in time linear in the value's
length; the program limit bounds the constant. So no pattern can stall the reading of a table. The instruction
count is that of this pinned version, so it is deterministic; it bounds work, not wall-clock time, and changing the
re2js version is a change of this contract that is reviewed as one. Every pattern
of a references table in use (`^[0-9A-Z]+(?:\.[0-9]+)*$` and the like) is valid RE2 with the same meaning.

`maxLength` is checked before `pattern`, so the matched text is bounded too.

### 2.5 `display`

What a reference in text shows. Two forms:

| Form | Members | Field types |
|---|---|---|
| term | `label` (required), `title`, `href` | `label` and `title`: `string`, `int`, `decimal`, `date`, `datetime`, `ref`; `href`: `url` |
| picture | `image` and `alt` (required), `width`, `height` | `image`: `file` whose `kinds`, when given, include `image`; `alt`: as `label`; `width`, `height`: `int` |

Each member names a field of the model. **Every field it names must be public** (§5.3). The display fields, in
the order of the table above without repeats, are the field list `project` is called with for a reference in text
and for the child row of a `ref` (§6.2).

A `ref` field in `label`, `title` or `alt` shows its target's text: the target display's `label`, or its `alt` for a
picture. The target's own display names no `ref` field (checked with the site, §3.6), so a reference is rendered one
level deep. A picture display shows the picture of a `file` field with `"from": "code"`; a picture beside a table is
not shown in this version (§5.3).

### 2.6 The key

- `key` names one `string` field that is not localized. **That field must say `"public": true`**: a key appears in
  `data-ref`. There is no exception for keys.
- A key value is the key characters of §1.2, in NFC, without white space around it. Case is kept.
- An entity's identity is `(collection, scope, key)`; the scope is `""` when the collection has none (§3.4). It
  holds no source id, no row number and no path, so moving a collection to another source changes nothing when
  the keys are kept.
- Two rows of one scope whose keys are equal, or differ only in letter case, collide (`COLLECTION_KEY_DUPLICATE`).
- The developer names the key field; the author types the values. The engine assigns no key. A collection that
  nothing points at one row of needs no key: it is used whole.
- A changed key is one entity leaving and another arriving. There are no aliases and no key history.

## 3. Collection `foliwake-collection/1`

### 3.1 The file

```json
{
  "schema": "foliwake-collection/1",
  "model": "event",
  "from": { "source": "drive", "path": "Data/Events", "tab": "Events" },
  "fields": { "id": "ID", "title": "Title", "place": "Place", "ready": "Ready?" },
  "rows": { "when": { "field": "ready", "equals": true } }
}
```

| Member | Rule |
|---|---|
| `schema` | required, `"foliwake-collection/1"` |
| `model` | required: a model name; `models/<model>.json` must exist |
| `from` | required (§3.2) |
| `fields` | optional: the mapping (§3.3) |
| `rows` | required: which rows are public (§3.4) |
| `scope` | optional (§3.4) |
| `outputs` | optional: files made from the collection (§3.5) |
| `pages` | refused: pages made from rows are not supported yet |

The file name is the collection's name (§1.2): a reserved name is refused. The general rules of §2.1 apply.

### 3.2 `from`

| Member | Rule |
|---|---|
| `source` | optional: the id of a content source **of this site**. Omitted, it is `content`, the site's primary source |
| `path` | required: the item inside that source's own root: folders and a name (`Data/Events`, `data/places.json`), 1 to 512 characters. No leading `/`, no empty, `.` or `..` segment, no `\`. A path ending in `.csv`, `.json` or `.jsonl` is a table file (§5.4); any other names a Google Sheet (§5.6) |
| `tab` | optional, Sheets only: the tab's name, 1 to 100 characters. Omitted: the first tab |
| `documents` | optional: `path` is a folder of documents, not a table, and this says how they are read (§5.7). Not with `tab`; no segment of `path` starts with `.` |

`from.path` is matched against the items the source itself lists under its root; it is never passed upstream as an
address, and it is never an upstream file ID. The same site code can be used under another source id only by
naming that id: the default is the primary source and nothing else.

### 3.3 `fields`: the mapping

`fields` maps a model field to the column its cells come from. **It is optional; a field not listed reads the
column of its own name.** A mapped name must be a field of the model.

- A value is a column name (1 to 256 characters, no control characters) or, for JSON and JSONL sources, a JSON
  pointer: it starts with `/`, has 1 to 8 segments of 1 to 64 characters, and `~` only as `~0` or `~1`.
- The mapping is declarative only: no functions, expressions or templates. A transform the vocabulary lacks is done
  upstream, by a formula column or by the script that writes the file.
- **Localized fields**, one rule for every source: a localized field whose column is `c` reads one value per
  language. In a table (a Sheet tab, a CSV file) each language is the column `c.<language>`: `Title.en`, `Title.ka`.
  In a JSON or JSONL object the member `c` (or the value at the pointer `c`) is an object of language → text:
  `"title": { "en": "…", "ka": "…" }`. Dotted member names are not read in JSON.
- Columns that the mapping does not name are never read.

### 3.4 `rows` and `scope`

`rows` states which rows are public (P2), and is exactly one of:

- `{ "when": { "field": <name>, "equals": <value> } }`: a row is taken only when that field's cell equals the value.
  The field is a `bool` field with `true` or `false`, or a `string` field (not localized) with a text;
- `{ "acknowledge": "every row of <collection> is public" }`, with the collection's own name.

A row that `when` leaves out is not checked further and is in no version.

`scope` is `{ "field": <name>, "page": <page field> }`. The model field (a `string`, not localized, not the key)
holds each row's scope; the page field picks the scope of a page; a reference gives the key. Two scopes may hold
one key, and they are two entities.

### 3.5 `outputs`

Files made from the collection's rows: 1 to 16, targets and names unique. **Every output lists its `fields`;**
an output without the list is refused with `COLLECTION_NOT_PUBLIC`. There is no "all fields" default.

| Format | Members |
|---|---|
| `json` | `target`: a site path ending in `.json` (`/data/menu.json`); `fields` |
| `lookup` | `target`: a site path without `.json` (`/data/recipes`); `fields`; `languages`: 1 to 32 language tags; `defaultLanguage`: one of them. At most one per collection (§5.8) |
| `fwix` | `name` (1 to 32 of `a-z 0-9 -`), `tag` (as [indexed-file.md](indexed-file.md) §3), `fields`, `key`: 1 to 8 parts, each a field name or `{ "geo": [<lat>, <lng>], "bits": <even, 2 to 60>, "name"?: <cell name> }` |

Key parts and geo inputs are exported too, so each must be one of the output's `fields`. The rules of `json` and `fwix`
(the bytes, the limits, the axis they are published on) come with the change that builds them.

A `lookup` shows the public part of the collection to apps, as JSON at the site's own address. Its model has a key, and
the scope field of its collection is public. Its fields are of any type but `ref` and `file`. `<target>.json` follows
the path rules of a query index ([releases-delivery.md](releases-delivery.md) §3.7); it is no target of `query.yaml` and
no output of this or another collection, and none of those lies below `<target>/`. The same rules hold for the addresses
below it, so `/code` is refused: its records would lie among the files of the site's code.

### 3.6 Checks of one site

The models and collections of one code release are checked together, before any row is read:

- at most 50 collections;
- a collection's model exists; its mapping, `rows.when` and `scope` name fields of that model, of the types of §3.4;
- every output field is a field of the model and is public (§5.3);
- a `ref` field names a collection that exists, whose model has a key and a `display`; when the model's display shows
  the `ref` field, the target's display shows none (§2.5);
- a picture under `collections/<name>/` belongs to a collection `<name>` of the release;
- P4 on the source side: a public field read from a column whose name looks personal needs the acknowledgement;
- a collection that reads documents (§5.7) has a model with a key; its `metadata` and `defaults` name fields that are
  not localized, its `sections` localized ones, none of them the key; P4 holds for the front matter names too;
- no other collection reads the folder of such a collection, or a path below it, letter case aside;
- one file per name: a second model or collection of one name is refused, never replaced.

Not checked here, because a site's sources are not part of its code: whether `from.source` is a source of the same
site entry, and whether its item is a table of a supported format. The reading of tables checks both, under that
source's own settings and credentials.

### 3.7 Order

A collection's entities are in **source order**: the order of the rows in the Sheet tab or the file, and of the record
folders' names (by UTF-16 code units) for documents (§5.7). There is no
sort or filter in a collection or a reference; a block's code sorts and filters what it reads. Sorting the rows in
the source changes the order of a whole-collection use (§4.4) and no reference.

## 4. Collection versions

### 4.1 Digests

A digest is `sha256:<64 lowercase hex>` of the canonical JSON ([indexed-file.md](indexed-file.md) §6.1) of a
value. Text in records is NFC and assigned in Unicode 15.1, as there.

### 4.2 The rules blob

```json
{ "schema": "collection-rules/1", "model": { … }, "rows": { … }, "scope": null,
  "normalizer": "tabular-normalize/1" }
```

- `model`: `label`, `key`, `fields`, `display`, `acknowledgePersonal`, every member written out, `null` when absent.
  Each field is `{ name, type, required, public, localized, label, paths, checks: { pattern, maxLength, enum, min,
  max }, collection, file: { kinds, fromCode } }`; `paths` is `null` for a `json` field acknowledged whole and for
  other types. `display` is `{ "kind": "term", label, title, href }` or `{ "kind": "image", image, alt, width,
  height }`. The model's own file name is not in it.
- `rows`: `{ "kind": "when", field, equals }` or `{ "kind": "acknowledge" }`; `scope`: `{ field, page }` or `null`.
- `normalizer`: the version of the rules that turn cells into values (§5.1). A change of those rules is a new name.

Two rules blobs are the inputs of the reuse function (§6.8): whether a version made under one can answer under the
other.

The mapping is **not** in the rules: it says where cells are read, not what values mean.

### 4.3 The mapping blob

```json
{ "schema": "collection-mapping/1", "from": { "source": …, "path": …, "tab": … },
  "fields": { "<field>": "<column>" } }
```

Every field of the model is listed, with its own name when the collection does not map it.

### 4.4 Rows, index, listing

- **Rows**: the canonical JSON array of the taken entities in source order. Each entity is an object with every
  model field, `null` when missing. The **entity digest** is the digest of that object.
- **Index** (keyed collections only): the array of `[scope, key, entity digest]`, sorted by scope, then key, both by
  UTF-16 code units. Two versions are compared through their indexes: added, removed and changed in one pass.
- **Listing**: the digest of the array of entity digests in source order. It sees a reorder. A keyless collection
  has only this.

### 4.5 The version record and its ID

```json
{ "schema": "collection-version/1", "collection": "events", "rules": "sha256:…", "keyed": true, "count": 2,
  "rows": "sha256:…", "index": "sha256:…", "listing": "sha256:…" }
```

`index` is absent in a keyless version. The version's ID is `cv_<hex>`, the hex of the record's digest.
**It depends on the rows and the rules, not on where the rows came from**: equal rows under equal rules give one
ID, from a JSON file or from a Sheet. The record and its blobs are private: no route serves them.

### 4.6 The derivation record

Each derivation writes a small record beside the version it made:

```json
{ "schema": "collection-derivation/1", "version": "cv_…", "table": "sha256:…", "mapping": "sha256:…",
  "rules": "sha256:…" }
```

`table` is the digest of the raw table, `mapping` that of the mapping blob, `rules` that of the rules blob. One
version may have several. They serve diagnosis and the derivation cache, and prove nothing at publication.

### 4.7 The diff of two versions

Two versions of one collection are compared through their records and indexes, never their rows:

- **Keyed** versions: one pass over the two sorted indexes (§4.4) gives the entities **added**, **removed** and
  **changed** (equal scope and key, another entity digest). Equal entities whose `listing` differs are **reordered**.
- **Keyless** versions are equal (equal `listing`) or not.
- A different `rules` digest says that every entity may show differently.

A report names an entity of a diff by the short hash of its key: `#` and the first 12 hex digits of the digest of
`[scope, key]` (P7), never by its key or a value.

## 5. `derive` and `project`

### 5.1 `derive(raw table, mapping, rules) → version`

A pure function: no clock, no network, no other state. Equal inputs give an equal version.

1. **Columns.** Each model field reads its column (§3.3). A column that the field needs is missing, or a mapped
   header occurs twice: `COLLECTION_HEADER`. Unknown headers are not an error, and their cells are never read.
2. **Public rows.** For each data row in source order, `rows.when` is evaluated first, on its own cell. A row it
   leaves out is skipped. A `when` cell that is neither a boolean nor text, or that is empty on a row whose other
   mapped cells have values, is a row error (a row with every mapped cell empty is skipped first).
3. **Empty rows.** A row whose mapped cells are all empty is skipped.
4. **Values.** Each cell becomes a value of its field's type (§2.3), or the row is refused. The model decides the
   type, never the source: a cell that does not fit is a row error, never an empty value. A missing value is `null`;
   `required` refuses `null`. CSV and JSON cells follow the typed columns of `@foliwake/tabular-core`, with the rules
   of §5.4. Typed Sheet cells (number, boolean, date serials, formulas, displayed text) follow §5.6.
5. **Checks.** `maxLength` (or the default 200), then `enum`, `pattern` (§2.4), `min` and `max`.
6. **Key and scope.** A keyed row needs a key value of §2.6; a row with values and no key is an error. A scoped row
   needs a non-empty scope text.
7. **Collisions.** Two keys of one scope that are equal or differ only in case: `COLLECTION_KEY_DUPLICATE`,
   naming both row numbers. Nothing is derived.
8. **Version.** The taken rows, in source order, become the version of §4.

An invalid row never reaches a version: the collection's reading fails as a whole. Reports name the tab, the row
number and the column, never a cell value or a key (P7). A field whose column the raw table does not hold because
no sync read it (the code that synced did not map it) is `COLLECTION_NEEDS_SYNC`: the next sync reads it.

### 5.2 `project(entity, fields, language)`

One function produces everything that can reach a visitor from an entity: reference HTML, block fields, JSON
outputs, indexed-file payloads and keys, row pages. The entity is the row found by `(collection, scope, key)`.

- `fields` is an explicit list: a `display` (§2.5), a block field's `fields`, an output's `fields`. Each field must
  be public; `project` refuses a non-public one (`COLLECTION_NOT_PUBLIC`) also when a static check let it through.
- The result has exactly the listed fields.
- A localized value is the text of the page's language, else of its primary subtag (`en` for `en-AU`), else of the
  site's default language, else `null`.
- A `json` value is cut to its `paths`: members nobody listed are never copied. A listed pointer must lead to a
  scalar (text, number, boolean, `null`); an object or a list there is refused (`ROW_INVALID`), because it would
  publish members nobody listed, also ones that the source adds later. A missing member is left out.
- A `ref` value becomes the target's projected `display`, under the target model's own rule, found in the version
  the page binds for the target's collection, in the page's scope for that collection (its own page field, `""`
  without a scope); `null` stays `null`. The key itself is never a projected value: it is the identity the child row
  records (§6.2). A display shown through a `ref` names no `ref` field (§2.5), so a reference is rendered one level
  deep.
- A `file` value is the reference as written; its bytes become public when the field is projected.

### 5.3 Public fields only

- A model field is private unless it says `"public": true`. **The key is no exception** (§2.6).
- Every caller passes an explicit field list. A non-public field in a `display`, an output's `fields` or a block
  field's `fields`, a non-public key, or an output without `fields` refuses the code release
  (`COLLECTION_NOT_PUBLIC`). The check runs before any data is read.
- A collection's input is private. The Sheet, CSV or JSON a collection reads is kept only as a raw table; a page link
  to it is an error. To offer rows, declare an output with its fields.
- Row publicness is stated: `rows` is required (P2).
- **P3**: a `json` field names its paths or acknowledges the whole value (§2.3).
- **P4**: a public field whose name, a JSON path segment of it, or its mapped column name looks personal (`email`,
  `phone`, `birth`, …) is refused unless the model lists it in `acknowledgePersonal`. It is a warning against
  accidents; it cannot show that data is free of personal information.
- **P5**: opaque payloads are not made from rows. An output built from a collection has row payloads only; an
  indexed file with a `bytes` payload is written by an application's own builder and is a file, not an output.
- **P6**: every projected value (text, number, key, and every member name inside a `json` value) is checked against
  the site's credential values and registered secrets before any page, output or indexed file holding it is
  written, column by column; a hit refuses the build and names the field and the row number, never the value.
  Enforced where values are first written: page rendering with bindings and the building of outputs. For pages, the
  check runs before any page is rendered or cached, on each public field's value in every row (also one that
  `rows.when` leaves out) as a version holds it: decoded (JSON strings unescaped), in NFC, a localized field per
  language, recursively with the member names of a `json` value, and only the members its `paths` list. It compares
  every credential value the site entry names, resolved anew for each preparation: storage keys, the preview token,
  the cache's token and zone, the Cloudflare provider's zone and token, every app hook's signing secret, and its
  sources' credentials. A hit makes the collection unavailable (`COLLECTION_SECRET`, an error on each page that
  references it), naming the source, path, row number (the table's) and field; that diagnostic does not repeat the
  reference as written, whose key may be the very value.
- **Marks of closed blocks**: on a site whose code has `readers`, a public text with the mark `{access=…}`, or with what
  looks like one ([reader-access.md](reader-access.md) §2), makes the collection unavailable (`ACCESS_UNSUPPORTED`, an
  error on each page that references it). A collection closes no text for some readers, so the text would be public. The
  check runs beside P6, on the same texts in the same rows, also for a stored version that a reviewed publication shows,
  and names the source, path, row and field, never the text. `collection check` tells it too. A backslash before the
  brace, `\{access=…}`, makes it text, and the backslash is shown. Documents have a stricter check of their own (§5.7).
  Without `readers` nothing is looked for.
- **Pictures**: **SVG from a content source is refused**: a `file` value ending in `.svg` without `"from": "code"` is a
  row error (`ROW_INVALID`) when the table is read, so such a table is never derived. A picture with `"from": "code"`
  is a file under `collections/<collection>/` of the site's code (one of `.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`,
  `.avif`, `.gif`), captured with the code release, trusted as code is, and shown as the pictures of reference kinds
  are: copied create-only to `media/<sha256><ext>` and served with the headers of code pictures (an SVG sandboxed).
  A value the code does not hold is `ENTITY_FILE_MISSING` on the page. A raster picture beside a table will go through
  the image pipeline of source images; until then a page that shows one is refused (`ENTITY_FILE_UNSUPPORTED`).
- **P7**: no report holds a cell value or a stored key. A row is named by its tab and number, an entity in a diff by
  the short hash of its key. A diagnostic on a page may repeat the reference as the author wrote it on that page.
- **P10**: published stays published. A row that stops being public is in no later version, and older releases keep
  the values they were published with.

### 5.4 Table files and raw tables

A collection whose `from.path` ends in `.csv`, `.json` or `.jsonl` reads a **table file** of its source. The file is
fetched as the source's other files are, and kept only as a raw table in the source's snapshot: it is never a data
file of a page and never under `media/`.

| Format | Rows | Columns |
|---|---|---|
| CSV | RFC 4180 (`@foliwake/tabular-core`), comma, UTF-8. Record 1 is the header row; every other record is one row and has as many fields as the header; a blank line is skipped | a header text. A localized field reads `<column>.<language>` |
| JSON | an array of objects, one per row | a member name, or a JSON pointer of object members (§3.3). A localized field reads an object of language → text |
| JSONL | one object per line | as JSON |

A JSON object whose member names are the keys is not a table file in this version.

**Sources that read table files** (`readTableFile`, [content-source-plugins.md](content-source-plugins.md) §4):

| Source | Where the file is |
|---|---|
| `git-markdown` | a regular file of the pinned commit under the source's folder: no link, submodule or LFS pointer |
| `local-markdown` | a regular file of the folder: exact letter case, real folders, no link followed (§5.5 for a working folder) |
| `cli-push` | a file of the current push. A push takes `.csv`, `.json` and `.jsonl` files whatever the site's `files` setting says, and keeps them in the pushed folder; the sync reads them as `local-markdown` does |
| `google-drive-markdown` | a regular (not Google-native) file of the scan's own folder listing, anywhere in its tree (below) |

`google-docs` reads no table files: its listing holds only documents and Sheets, and its grant
(`drive.metadata.readonly`) cannot download a file. A collection that names a table file of such a source is
`COLLECTION_TABLE_UNSUPPORTED`; a Sheet (§5.6) is read instead.

**A Drive folder.** `google-drive-markdown` finds the file by its path among the items of the scan's own listing, under
the source's root: never by an upstream ID or an address from the site. Only the paths the engine named are indexed
(`SessionContext.tableFiles`), and only those are read. A Drive shortcut is never followed, so a file outside the root,
or reached through a shortcut to a folder, is not found (`COLLECTION_TABLE_MISSING`); a Google-native file at the path
is not a table file. Two files of one name in one folder are refused (`SOURCE_UNSUPPORTED`), and only the read of that
table fails, never the listing. A file whose listed size is over `request.maxBytes` is refused before it is downloaded,
and a download over it is stopped (`SOURCE_LIMIT_EXCEEDED`). The bytes are read as the source's images are, with one
rule more: only the bytes whose checksum **this scan's listing** gives are taken. A retry that finds newer bytes does
not take them, because the file may have left the folder since it was listed: the read is `SOURCE_CHANGED` (retryable)
and the next scan lists the file again. A file Drive lists without a checksum is refused (`SOURCE_UNSUPPORTED`). The
revision is the checksum the bytes were verified with: `sha256:<sha256Checksum>`, or `md5:<md5Checksum>` when Drive
lists no SHA-256. A file only the waiting code names is read with the waiting code's own requests and bytes (§5.5), and its
failure is a warning.

**Reading.** The engine asks for the columns of every model field of the collection, for the live code and, when
there is one, the code waiting in preview (§5.5): the union of both. Only those columns are read; every other cell
is skipped while the file is parsed and is never kept (P1). A CSV header that a requested column names is missing
or occurs twice: `COLLECTION_HEADER`. A JSON member that is absent, or `null`, is a missing value. The file is
refused when it is not UTF-8, not a table of its format, or has a member name twice in one object
(`INPUT_INVALID`).

**The raw table `collection-table/1`.**

```json
{ "schema": "collection-table/1", "format": "csv", "headers": ["ID", "Title.en", "Notes"],
  "columns": ["ID", "Title.en"], "rows": [ { "at": 2, "cells": ["qld-1859", "Queensland"] } ] }
```

- `headers`: CSV only, every header text in file order, read or not; `null` for JSON and JSONL.
- `columns`: the columns read. CSV: header texts in file order; JSON: member names and pointers, sorted.
- `rows`: one per data row in file order. `at` is the row's number in the file: the CSV record (the header is 1),
  the JSON array item, the JSONL line, all from 1. `cells` has one entry per column: a CSV cell's text, or the JSON
  text of a JSON value with numbers as written; `null` when there is no value.
- It is stored as UTF-8 JSON with members in the order above. The **table digest** is the SHA-256 of those bytes:
  it is not canonical JSON, because a cell keeps the source's text as it is (also text that is not NFC).

**Limits while reading**: the file at most 20 MiB, at most 200 000 rows, and the raw table at most 20 MiB;
over one is `COLLECTION_TOO_LARGE`, and nothing is truncated. Rows are handled as the parser completes them (a JSON
array element by element: each is found by its brackets, then checked and parsed alone), and each
is counted against the row and byte limits before it is kept, so no read holds more than its limits. `derive` holds
its taken rows to the entity and byte limits of §7 while it takes them and keeps the first 20 row problems and a count.
Reading and deriving check for cancellation every 1 000 rows.

**Text in NFC.** `derive` reads every cell in NFC: a CSV cell's text, and the JSON text of a JSON cell, member names
included (a member name twice after that is a row error). So equal text gives an equal version in every format. Text
that NFC cannot hold (a lone surrogate, a code point not assigned in Unicode 15.1) is a row error.

**Cells as values.** A CSV cell is text; an empty CSV cell is missing. In JSON and JSONL an absent member or `null` is
missing, and `""` is an empty text, kept as it is (`required` accepts it; a key cannot be empty). `int`: digits as
written, a safe integer; `decimal`: decimal text; `bool`: `true`, `false`, `1`, `0`; `date`, `datetime`: the forms of
§2.3; `json`: JSON text. A JSON cell keeps its JSON type: `int` is a JSON integer as written, `decimal` is text (a JSON
number is refused, its digits would not be the author's), `bool` is a JSON boolean, `json` is any JSON value, the others
are text. `ref` is a key (§1.2); `url` starts with `/` (not `//`) or `https://` and has no white space, no control
character (C0, DEL, C1) and no backslash; `file` is a relative path of 1 to 512 characters whose segments are plain
names (a letter, digit or `_` first, then letters, digits, `.`, `_`, ` ` or `-`; no `.` or `..` segment, no `/` at the
start), with `"from": "code"` ending in a picture extension of §5.3 and without it not in `.svg`. A key is trimmed of
white space before it is checked.

### 5.5 Acquisition

`models/` and `collections/` are **reserved code roots**: every code release captures `models/<name>.json` and
`collections/<name>.json` and checks them together (§3.6), whether or not the site reads tables, and the pictures under
`collections/<name>/` (§5.3); a site may not use these folders for anything else. They are never served. Tables are read
by the sync of the source they name, and stored with its snapshot:

- **A site opts in** to reading tables with the site setting `"collections": {}`. Without it no sync reads a table,
  and nothing a sync selects changes. With it, no page can reference an entity until the change that renders
  references.
- **Both configurations.** At acceptance the sync job reads the `models/` and `collections/` of the live code
  release and, when the preview holds new code waiting for its release, of that code. Each collection of either
  that names this source is a request; requests for one path are read once, with the union of their columns. The
  live code's record must be present, of its schema and hash to its ID, and its files must read back: otherwise
  the sync fails, and never selects a snapshot without the tables the live code needs.
- **The prepared code of a migration.** A sync that checks pages against prepared code (`source sync --code <cd>`,
  `sources.sync` with `validationCode`) also reads the `models/` and `collections/` of that code, when it is neither
  the live nor the waiting code, so a migration preview can read the tables that code names before anything goes
  live (`migration prepare` reads only the selected snapshot). Its requests are treated exactly as the waiting
  code's in everything below: they are told to the plugin as waiting-only paths, never block live, spend the waiting
  code's requests and bytes, and get warnings that name the prepared code. Where the waiting and the prepared code
  read one path, their columns form one union, and a failure of that union is a warning to both. On a path live code
  reads too, the path then keeps its live projection; on a path live code does not read, no table is kept for it, and
  neither code has it until a later sync reads it. A plain sync reads no prepared code.
- **Exact files.** The plugin is told the paths (`SessionContext.tableFiles`, and `waitingTableFiles`: those only
  the waiting code names). A source that downloads a selection downloads exactly the live code's paths with its
  pages (git-markdown: `include.paths`); a path only the waiting code names is read apart, against the same
  upstream revision and with a budget of its own (git-markdown: `RepositoryAccess.readOutside`), so it can neither
  fail nor exhaust the live acquisition. A source that reads each file when asked (`google-drive-markdown`,
  `cli-push`, `local-markdown`) indexes the named paths only and reads a waiting-only one with the waiting code's
  requests and bytes (below).
- **Waiting code cannot block live.** Anything about the waiting code that fails is a warning of the sync, and the
  live selection proceeds: finding or reading its configuration, a table only it names (missing, not a table, over a
  limit, a plugin failure), a union read that fails for a reason it alone causes (a header only it maps, a limit that
  the union passes and the live columns do not; the table is read again with the live columns alone), its
  derivation, and the storing of its versions. Only cancellation and the job's own time limit still stop the sync.
- **Live code decides.** The sync derives every collection of the live code from its raw table at once: a missing
  table, a header, a bad row, a limit or a version it cannot store fails the sync as any content error does, and
  the previous snapshot stays selected.
- **Budget.** Raw tables count against the snapshot budget (`maxSnapshotBytes`) with the pages and media, each
  distinct table once. Every live code's projection (its own columns) is kept first; a table shared with the waiting
  code becomes the union of both only when the room left after all live tables allows it, else it keeps the live
  columns and the waiting code gets a warning. A live table over the budget is an error. After the link closure the
  final files and the distinct tables are measured together once more, before selection.
- **Bounded memory and disk.** Each raw table is serialized as soon as it is read and written into the snapshot; no
  parsed table outlives its own step. A shared table's union is tried only after every live table was read: its file
  is read again, and the union is written next to the snapshot's other tables (counted against the snapshot budget,
  never against the job's scratch disk), so it can take nothing a live read needs. Derivation reads one kept table
  back at a time, and each version is stored as soon as it is derived. A union is written before the live table it
  replaces is released: if reading the file again, serializing or writing the union fails, the live table stays, a
  partly written file is removed and the waiting code gets a warning (`COLLECTION_TABLE_UNWRITTEN`, or the code of the
  failure); only cancellation stops the sync. The second read must give the bytes the first one gave (their digest is
  kept): a file that changed in between keeps its live projection, and the waiting code gets
  `COLLECTION_TABLE_CHANGED`.
- **Requests.** Every read made only for the waiting code (the second read of a shared file, a file only it names)
  spends requests counted apart from the job's, against the same `maxRequests`, and so does every approved HTTP request
  it makes (`op.fetch`, retries and redirects included), with its downloaded bytes counted apart against the job's
  download limit. So it never takes a request or a byte that live work, link closure included, still needs, and going
  over its own limits fails that read only.
- **Private inputs.** A collection input is never a page's data file: the engine reserves the input paths in its
  media checks. A page linking one is `CONTENT_DATA_IS_COLLECTION_INPUT` at sync (the paths the sync reads) and when
  a preview or a publication builds the page (the paths of the compilation code's collections, in a working folder
  too); a plugin does not offer such a file as media, and a snapshot whose final files hold one is refused.
- **Versions** derived by the sync are written to the site's store, with their derivation records, under
  `collections/v1/` (below), before anything is selected. Later, "the current version of a collection under code
  C" is `derive(the selected raw table, C)`: there is no selected version and no second head.
- A sync that reads only named items (a requested scope) reads no table and keeps the raw tables of its base
  snapshot, but only while the scoped plan holds after discovery (same credentials, configuration and upstream
  binding; otherwise it reads every table), and it then selects only onto that base snapshot (compare-and-set), so a
  sync that selected newer tables meanwhile is never overwritten.
- A working folder (the `local-markdown` source) has no snapshot: its tables are read from the folder when a
  command needs them, as its pages are.

**Store layout.** Private keys of the site's store, served by no route:

```text
collections/v1/versions/<cv_id>.json               the version record (§4.5)
collections/v1/blobs/sha256/<hex>                  rules, rows and index blobs (canonical JSON)
collections/v1/derivations/<cv_id>/<sha256 hex>.json a derivation record (§4.6), named by its own digest
bindings/v1/entities/uses/<sha256 hex>.json          a uses record (§6.2), its exact bytes, named by their digest
bindings/v1/evidence/<site release>.json             the preview evidence of a preview site release (§6.5)
bindings/v1/entities/usage/<site release>.json       the usage index of a site release (§6.9), a cache
```

A version is written by the sync that derives it, and by the preview that first binds a page to it.

Every key is written create-only; an existing key with other bytes is an integrity failure. A version of another
site is not in this site's store, so its ID answers missing.

**Retention.** Nothing deletes these objects yet. When something does, it keeps what the retention walk of the shared
bindings module names (`src/bindings/retention.ts`): every uses record, bound version (its record, its rules, rows and
index blobs, and its derivation records) and preview evidence that a retained channel names. The retained channels are
the releases of the committed live chain (a full rollback may return to any of them), the current preview with its
evidence, and every operation that is pending, waiting or of unknown outcome, with the entries it prepared and the
preview release it may commit. The raw table lives and dies with its snapshot.

### 5.6 Google Sheets

A collection whose `from.path` has no `.csv`, `.json` or `.jsonl` extension names a **Google Sheet** of its source,
and `from.tab` one of its tabs (omitted: the first tab, by position). It is read by the source's plugin through the
optional `readTable` operation (capability `tables`,
[content-source-plugins.md](content-source-plugins.md) §4); the plugin is told the tabs in `create()`
(`SessionContext.tables`, and `waitingTables`: those only the waiting code names). A source without it reads no
Sheets (`COLLECTION_TABLE_UNSUPPORTED`). A working folder holds no Sheets. The `google-drive-markdown` and
`google-docs` plugins read them; the rest of §5.5 applies to a Sheet tab as to a table file: the waiting code never
blocks live, the budget, private inputs, versions in the store, and the passes. A tab the live code reads is read
first with the live code's columns only; when the waiting code reads it too, it is read a second time, after every
live table, with the union of both codes' columns (below); a tab only the waiting code reads is read last.

**Finding the Sheet.** The plugin finds it by its path among the items of the scan's own listing, under the source's
root: never by an upstream ID or an address from the site. A Drive shortcut is never followed; a Sheet outside the
root is not found; two Sheets of one name are refused (`SOURCE_UNSUPPORTED`). `google-docs` reads Sheets of its
configured folder only (no subfolders, as for its documents); `google-drive-markdown` reads them anywhere in its tree.
Only the paths the engine named are indexed. Each marker read (steps 1 and 5) reads the Sheet's metadata and checks
that it is still a Google Sheet, not in the trash, and a child of the folder the listing found it in, and for
`google-drive-markdown` that every folder above it is still where the listing found it, up to the root: a Sheet
moved out of the source between the listing and the read is `COLLECTION_TABLE_MISSING`, and none of its data is
kept. A file Drive no longer shows is refused the same way; only a file shown without a `version` is the fallback
below.

**One read** is these calls, under one stability check:

| Step | Call | Purpose |
|---|---|---|
| 1 | Drive `files.get`, fields `mimeType`, `trashed`, `parents`, `version` | The Sheet is still the source's (above); the revision marker: a number that grows with every change of the file on the server |
| 2 | `spreadsheets.get`, fields `properties.timeZone` and every tab's `sheetId`, `title`, `index`, `sheetType`, `gridProperties` | The tab, the grid's row and column counts, the time zone. A tab that is not a grid (a chart, a connected sheet) is missing |
| 3 | `spreadsheets.get`, range `'<tab>'!A1:<last column>1`, field `formattedValue` | The header texts, one per grid column |
| 4 | `spreadsheets.get`, one range per requested column, rows 1 to the grid's row count, fields `formattedValue`, `effectiveValue` and `effectiveFormat.numberFormat.type` | The cells; split into several calls only to keep each URL short |
| 5 | Drive `files.get`, the fields of step 1 | The same checks; the marker again |

- **The physical grid is the boundary.** A tab whose grid has more than `maxRows + 1` rows (the header and
  `maxRows` data rows) or more than 256 columns, or whose rows times the columns read exceed 100 000 cells, is
  refused before step 3 or step 4 (`COLLECTION_TOO_LARGE`, "delete the unused rows or columns of the tab"). So every
  row that can hold data is requested, and nothing is cut off silently.
- **Only mapped columns are read.** The header texts of every column are read; the data of a column only when a
  requested column names its header (`<column>.<language>` for a localized one). Unknown headers' data is never read.
- **Checks.** Each range of step 4 must begin with the header step 3 saw at that coordinate; every answer names the
  tab by its `sheetId` and repeats the grid counts of step 2; the marker of step 5 must equal step 1. If one fails,
  the read is repeated, at most twice, then the tab fails with `SOURCE_CHANGED` (retryable). An answer that is cut
  off or not JSON, or valid JSON of another shape (a row or cell that is no object, a field of another type, two
  kinds of effective value, more rows than the grid or more cells than a column), is a retryable error
  (`SOURCE_UNAVAILABLE`), never a short table. A field the answer leaves out has its default, as in any proto3
  answer: an omitted cell is empty, omitted trailing rows are blank. No other evidence tells such blanks apart.
- **Without a marker** (Drive gives no `version`), the read is kept with revision null, the table is identified by
  its digest, and the sync reports `SOURCE_REVISION_MISSING` (a warning) for each tab whose kept read had none,
  whichever pass it came from; the snapshot manifest lists those tabs (`tables_without_revision`, absent when there
  are none). The coordinate checks still run; no consistency of the read is claimed.
- **Every sync that includes the tab reads it again**: a formula can change without an edit. An equal raw table gives
  equal versions, so nothing is marked.
- **A shared tab read again for the waiting code** asks for the union of the columns; it is taken only when it gives
  exactly the live columns' raw table the first read kept (a table file instead must give the same bytes), else the
  waiting code gets `COLLECTION_TABLE_CHANGED`. If the second read fails, the waiting code gets the failure's own
  code.
- **Reports.** A failure of a Sheet is reported with the operation `readTable`, its own code and the source's fix and
  retryability: an error when the live code reads the tab (the sync selects nothing), a warning when only the
  waiting code does.
- **Scope.** `spreadsheets.get` accepts `drive.readonly` or `spreadsheets.readonly`. `google-drive-markdown` holds
  `drive.readonly`. `google-docs` (which holds `documents.readonly` and `drive.metadata.readonly`) reads Sheets with
  its own token that also requests `spreadsheets.readonly`, and checks the grant before the first Sheet is read; page
  reads keep the old scopes. A grant without it, or a project with the Sheets API switched off, is
  `SOURCE_SCOPE_MISSING` with the reconnect step: existing grants are renewed once. A service account needs the Sheet
  shared with it, as the folder is.

**The typed table `sheet-table/1`** is what `readTable` returns, checked strictly and serialized by the engine:

```json
{ "schema": "sheet-table/1", "tab": "Events", "timeZone": "Australia/Sydney", "rows": 3, "columns": 4,
  "headers": ["ID", "Title", "Notes", "Year"],
  "data": [ { "column": 0, "cells": [ { "kind": "string", "value": "qld-1859" } ] },
            { "column": 3, "cells": [ { "kind": "number", "value": 1859, "text": "1859" } ] } ] }
```

`rows` and `columns` are the grid's counts; `headers` has one text per column ("" for an empty one); `data` holds the
columns read, ascending, with their cells from row 2 on (a cell past the end is empty). A cell is its effective value
(a formula's calculated value): `string`, `number` with its displayed `text` exactly as shown (also empty), `bool`,
`date` or `datetime` (the serial
number of a cell with a date or date-time number format), `error` (a formula error), or null when empty.

**The raw table** of a tab is `collection-table/1` with `format` `"sheet"`, the member `timeZone` after `format`
(only in this format, so other raw tables keep their bytes), `headers` every header text, `columns` the header texts
read in column order, and one row per grid row that has a value in a column read; `at` is the row's number in the
tab (the header is 1). A cell is compact JSON text: `["s", text]`, `["n", value, shown]`, `["b", bool]`,
`["d", serial]`, `["t", serial]`, `["e"]`, or null. The snapshot keeps it under the key `<path>\<tab>` (`<tab>`
empty for the first tab): a backslash is in no path, so no key equals a table file's.

**Cells as values.** The model decides the type, never the Sheet: each cell becomes the value a JSON cell of its
field's type would be, and §5.4 applies from there. So equal rows give one version ID from a Sheet and from a JSON
file. No rule depends on the spreadsheet's locale.

| Case | Rule |
|---|---|
| Order of work | `rows.when` is evaluated first, on its own cell: a row it leaves out is not validated, but its cells read are kept in the private raw table. A `when` cell that is empty on a row with values, or neither a boolean (a checkbox) nor the stated text, is a row error |
| `int` | A number with a whole value in the safe range. A text cell of digits as written (no leading zero) |
| `decimal` | A number, written as the shortest decimal text that gives it back, without an exponent. A text cell must use a dot: `1,5` is an error, not a guess |
| `bool` | A checkbox or a boolean. A text cell `true` or `false` |
| `date` | A cell with a date format: its serial number as `YYYY-MM-DD`; a serial with a time of day is an error. A text cell must be ISO 8601 |
| `datetime` | A cell with a date or date-time format: its serial number is a wall-clock time in the spreadsheet's time zone, converted with that zone's rules to ISO 8601 with its offset (`Z` for zero, milliseconds only when there are some). A time a clock change skips or repeats in that zone is an error. Google's custom zone `GMT-07:00` (given for a zone it does not recognize) is a fixed offset, east positive. A text cell must be ISO 8601 with an offset |
| `string`, `markdown`, `ref`, `file`, `url` and the key | A text cell as it is. A number only when its displayed text equals the plain digits of its value: `007` shown from 7 is an error that says "format the column as plain text". A boolean or a date is an error |
| `json` | A text cell is JSON text; a number or a boolean is that JSON value |
| Formulas | The calculated value. An error value (`#REF!`) is a row error, in every type. `NOW()` gives the value of the read |
| Blank and missing | An empty cell, a cell the answer leaves out and a text cell `""` are `null`: a Sheet gives no empty text |
| Empty rows | A row with every mapped cell empty is skipped (and not kept). A row with values and no key is an error |
| Duplicate headers | A mapped header in two columns is `COLLECTION_HEADER`, naming both column letters |
| Renamed header | A missing mapped header is `COLLECTION_HEADER`, with the nearest header's column letter as a hint: a header text is upstream content and never reported |
| Merged cells | The value is in the first cell; the others are empty |
| Hidden rows, filters | Read: a filter hides nothing from Foliwake |
| Languages | `Title.en`, `Title.ka` feed a localized `title`, as in CSV |

Reports name the tab (`Data/Events, tab "Events"`), the row number and the column, never a cell value (P7).

### 5.7 Documents

A collection whose `from` has `documents` reads a **folder of Markdown documents**: `from.path` is the root, each folder
in it is one record, and the record's folder has exactly one `<language>.md` for each language.

```json
"from": { "source": "content", "path": "place-records", "documents": {
  "primaryLanguage": "en", "languages": ["en", "fr"],
  "metadata": { "elevation": "meters" },
  "sections": { "name": { "en": "Name", "fr": { "heading": "Nom", "depth": 1 } } },
  "ignoreHeadings": { "en": ["Details"] },
  "defaults": { "open": true },
  "headingStyle": "atx"
} }
```

| Member | Rule |
|---|---|
| `languages`, `primaryLanguage` | required: 1 to 32 language tags, and the one of them whose document holds the shared fields |
| `metadata` | model field → front matter name (1 to 128 characters, each once). Only the primary document has front matter |
| `sections` | localized model field → language → the heading whose text is the field's value |
| `ignoreHeadings` | language → at most 128 headings that carry no value. Text below one is refused, unless its object form says `"allowContent": true` |
| `defaults` | model field → the value a record has without one in its front matter |
| `headingStyle` | `"atx"`: only `#` headings divide the document |

A heading is its text (up to 256 characters, compared in NFC), or `{ "heading", "depth" }` with a depth from 1 to 6. Two
headings of one language that could match the same line are refused.

**From documents to rows.** The name of the record's folder is the key (§1.2). A section is the Markdown from its
heading to the next one; an empty one is a missing value. The record becomes one row of a raw table (§5.4) with JSON
cells, so types, `rows`, `scope`, limits, versions and `project` are those of a table: equal values in equal order under
equal rules give the version a table gives. Refused with the file and line, and never with a text (P7): a missing or an
unknown language, front matter in a translation, a name or heading that maps to no field, a heading twice, text before
the first heading, two folders that differ only in
case, and a file that is no Markdown document. A `file` value is treated as one in a table (§5.3).

**Required means every language.** A localized field that the model calls `required` needs a text in the document of
each language, also in a record that `rows` leaves out; the refusal names the record, the field and the language. So no
page in one of these languages can show the text of another for it. In a table one language is enough (§5.1, step 4),
and `project` falls back to the default language (§5.2).

**No mark of a closed block.** On a site whose code has `readers`, a document with the mark `{access=…}`, or with what looks
like one, is refused (`ACCESS_UNSUPPORTED`) by the rule for a page that a source made of a document
([reader-access.md](reader-access.md) §2): its whole text is searched, in private fields, headings and front matter too,
and neither emphasis nor a backslash hides a mark. Unlike on a page, a mistaken mark in code is refused as well, since a
collection has no place for a warning. The refusal names the record, the language, the line where that text begins and the
field. It comes wherever documents are read: in a sync (a warning for code that is not live), a preview, a publication,
`collection check` and `foliwake dev`.

**A heading that is not read as one** would put its section, perhaps a private one, into the field above it. So a line
that says the title of a configured or an ignored heading of its language, and is not read as that heading, is refused
with the record, the language, the line and how to write the heading.

- A line is compared by its letters and digits: without case, accents, spaces, signs, HTML tags, anchors and the address
  of a link, with look-alike letters and character references resolved (`source-fold.ts`), also behind the number of a
  list item or one stray letter. Two lines that say a title together count too. It is so in lists, quotes, tables,
  emphasis, code and comments, and for an underlined title with `headingStyle: "atx"`. A sentence that holds the word is
  text. A value that is nothing but such a title cannot be written.
- Refused as well: a line outside code that begins with `#` directly before a letter (`\#` shows the sign), a line that
  begins with `#`, is no heading and is one typing mistake away from a title, and a code fence or an HTML comment that
  is never closed. An unknown heading is refused anyway; its message names the title it seems to mean.

**Lists and objects.** A front matter value of a `json` field may be a list or an object, nested to 16 levels. The order
of a list is part of the value and of the version; the order of the names in an object is not.

**The root is private.** Everything below it, letter case aside, is neither a page nor a data file, whatever its front
matter says. This follows from the code, not from the site's settings, and holds for each way content is opened: a
working folder, one or several sources, a selected snapshot, a folder given with `--content`, and `foliwake dev`.

- Without the site setting `collections` nothing would read the documents, so code that declares them is refused
  (`COLLECTION_DOCUMENTS_OFF`) by `code prepare`, a code release, a preview, a publication, a migration, a sync and
  every command that opens the site's content.
- A root that is not there, spelled exactly so, or that holds no record (a folder with a Markdown document), may be the
  wrong one, and the real documents would be pages. A wrong folder that holds records cannot be told from the right one. A code
  release, a preview, a publication and a migration are refused (`COLLECTION_DOCUMENTS_MISSING`), and so is a snapshot
  that no sync took with the root (`COLLECTION_NEEDS_SYNC` for a command that opens the content). `code prepare` does
  not ask for the root: the documents of new code are read by `source sync --code`, which needs the prepared code. A
  disabled source is not asked either, since no page comes from it.
- Without the collection in the code its folder is ordinary content again. A code release without it is refused
  (`COLLECTION_DOCUMENTS_LEFT`) while an enabled working folder still holds the documents. Of a synced source the
  selected snapshot keeps them private, and the next sync reads the folder as content.
- A code rollback is never refused for any of this; the next preview or publication is.

**Acquisition.** The plugin is told the roots in `create()` (`SessionContext.collectionDocumentRoot`). It lists the
whole source, leaves the roots out of its items, and gives their files to the engine (`listCollectionDocuments`,
`readCollectionDocument`, [content-source-plugins.md](content-source-plugins.md) §4). `git-markdown` and
`google-drive-markdown` can; a sync of any other source that live code reads documents from is refused
(`COLLECTION_DOCUMENTS_UNSUPPORTED`). In a Drive folder with `"docs": "read"` a native Google Docs document is a
document too: its heading styles are the headings, its `page` table the front matter.

- **Roots** are those of the live code, of a migration sync's prepared code, of the code waiting in preview, and of the
  working tree, so that documents are read before the first code release. The rules of §5.5 hold: live code decides, and
  what only other code reads is a warning when it fails, spends the waiting code's requests, and uses the room that live
  leaves in the snapshot budget. While there is no live code, the working tree decides.
- **Other code takes nothing from live.** A root that live code does not name is left out, and its collection gets a
  warning (`COLLECTION_CONFIG_INVALID`), when it overlaps a root taken before it, when a table that live code or its
  redirects read is in it, when the selected snapshot has pages or media in it, and when the connector reads no
  documents. Its folder is then the ordinary content it was. Documents for new code belong in a folder of their own.
- **Kept documents.** A document whose listed fingerprint is the one recorded with the selected snapshot is taken from
  that snapshot and not read. `source sync --full`, other settings, credentials or another plugin version read all
  again.
- **A sync of named items** lists the whole source and reads every page when live code reads documents
  (`SCOPED_UNSUPPORTED`). When only other code does, it stays one, and keeps the documents of its base snapshot.
- **In the snapshot** the bytes are beside the pages, never among them, each once:
  `collection-documents/<sha256 hex>`. The manifest's `collection_documents` has root → path below it → digest; the
  acquisition record's `documents` has the fingerprints in the same shape. Neither member exists on a source without
  documents, so its snapshots keep their IDs. They count against the snapshot budget.
- **Waiting edits** (`source pending`) compare the listed fingerprints with the recorded ones and read no document.

### 5.8 The records of a lookup

The rows of a version become the records of a lookup (§3.5), once for each of its languages:

- A record is `{ "fields": { … }, "key": "…" }` with exactly the fields of the output, as `project` gives them (§5.2).
  `null` stands for an empty one, also for the empty text `""` of a JSON source. Inside a `json` field everything stays
  as it is.
- **No text of another language is put in.** A localized value is the text of exactly the asked language, else `null`:
  the fallbacks of §5.2 do not apply. A localized field that the model calls `required` has a text in every language of
  the lookup, or the whole lookup is refused (`LOOKUP_TEXT_MISSING`), also when it is read from a table, where one
  language is enough for the collection itself.
- Records are grouped by scope and sorted by key, both by UTF-16 code units. The order of the source changes nothing.
- A scope is a part of an address, so it has the characters of a key (§2.6). Upper and lower case differ in an address,
  and two keys of one scope that differ only in case are refused (`COLLECTION_KEY_DUPLICATE`), as in every collection.
- Languages times scopes are at most 64. More are refused before any record is made.
- A message about a lookup names a record by its key and scope. They are public there, so this is the one exception to P7.
- A value that is the name of a catalog item, `asset:<path>`, in a `string` field or at any depth of a `json` field,
  becomes its picture ([releases-delivery.md](releases-delivery.md) §3.10). Text that only contains such a name, and
  Markdown, stay as they are written.
- A lookup without records is refused.

The files, the version `cp_…` and the history are in [releases-delivery.md](releases-delivery.md) §3.10.

## 6. Entity bindings

### 6.0 References in text

A page compiled with code that has collections, on a site with the setting `collections`, resolves
`` `<collection>:<key>` `` and `[text](<collection>:<key>)` against the collection's version derived for that code
from the selected raw table: a preparation reads the table of the snapshot it pinned its pages with, for each
source, so pages and tables come from one selection; a working folder's from the folder. The syntax, the cases that
stay literal code and the HTML are those of [content-components.md](content-components.md) §3.7. A term display gives
`<span class="ref ref-<collection>" data-ref="<collection>:<key>" title="…">label</span>`, or `<a … href="…">` when the
display has an `href` (checked as a page's links are: a scheme it may not use is `CONTENT_URL_SCHEME`); the link form
keeps the author's text. A picture display gives the `<img>` of an image kind, `<img class="ref ref-<collection>"
data-ref="<collection>:<key>" src="/media/<sha256>.svg" alt="…" title="<key>" width="…" height="…">`: its alt text is
the link text of the link form, else the alt field's text, else the key; a working folder shows the picture at its path
in the code (`/collections/<collection>/…`). The values are `project(entity, shown fields, page language)` (§5.2, §6.2);
a value that is not text is written as its JSON text (`1859`), and a `ref` as its target's text (§2.5). A scoped
collection picks the scope by the page's own page field, for the referenced collection and for each `ref` target alike;
a localized value follows the page's `lang`.

- **One resolver, two providers.** A name is either a reference kind of `references/` or a collection: until the kinds
  move to collections, a code release that has both `references/<name>.json` and `collections/<name>.json` is refused
  (`COLLECTION_CONFIG_INVALID`). A page compiled without the setting leaves `` `events:x` `` as code, as today.
- **Problems on the page.** A key the collection's version does not hold is `ENTITY_UNKNOWN`, an error: the page is left
  out of the preview. A value that is not a key is `REFERENCE_VALUE_INVALID`, a warning, as for kinds. A model without
  `display` is `ENTITY_DISPLAY_UNSUPPORTED`. A scoped collection on a page without its page field is
  `ENTITY_SCOPE_MISSING`, also when it is the target of a `ref` the reference shows. A `ref` whose key the target's
  version does not hold is `ENTITY_UNKNOWN`, naming the reference as written and the field, never the stored key. A
  picture the code does not hold, or a picture display of an entity whose picture field is empty, is
  `ENTITY_FILE_MISSING`; a picture beside a table is `ENTITY_FILE_UNSUPPORTED`; a width or height that is not a whole
  number from 1 to 10 000 (the bounds of reference images) is `ENTITY_PICTURE_SIZE_INVALID`; a link a page may not use
  is `CONTENT_URL_SCHEME`, naming the reference and the field, never the link. A collection whose version cannot be
  derived now gives its own code (`COLLECTION_KEY_DUPLICATE`, `COLLECTION_NEEDS_SYNC`, …) on each page that references
  it, and on no other. A message repeats the reference as the page wrote it and suggests no other key.

### 6.1 Occurrences

An occurrence id (`occ`) says where a reference is and its ordinal there: `body:ref:3`, `block:2:menu`. It is 2 to 4
segments of `a-z 0-9 _ -` (1 to 64 each) joined by `:`, at most 128 characters. The grammar is shared with file
bindings. Places: `body` for references in running text, `body:ref:<n>` with `n` counted from 1 in document order
(references inside a block's Markdown count as running text). Ordinals come from **source order**, before
anything is resolved: every reference-shaped code span or link (`<name>:<value>` with a name that could be a reference
kind or a collection) has its place, declared by the compiling code or not, also one the rendering hides (inside a
reference shown as an image). Only references to entities are uses. So the ids depend on the source alone, never on
which kinds or collections a code declares or how the references around them render; `block` for block fields, defined with them.

### 6.2 The uses record `entity-uses/1`

A private blob, stored once and named by its digest:

```json
{ "schema": "entity-uses/1", "uses": [
  { "occ": "body:ref:3", "as": "events:qld-1859", "scope": "", "fields": ["title", "place"], "took": "sha256:…" },
  { "occ": "body:ref:3", "via": "place", "as": "places:brisbane", "scope": "", "fields": ["name"],
    "took": "sha256:…" },
  { "occ": "block:2:menu", "as": "menu:*", "scope": "", "fields": ["name", "price"], "took": "sha256:…" } ] }
```

- One use per occurrence, in the order of the page. A reference inside an ordinary reference that renders as an image
  (content-components.md §3.7) is not rendered, and so is no use. `as` is the reference, `scope` the scope it resolved in (`""`
  for none, also on a whole-collection use), `fields` the fields it rendered in the order asked for.
- **The fields a reference in text renders** are the display fields it shows, in display order (§2.5), and no
  other: the code form shows `label`, `title` and `href`; the link form keeps the author's text and shows `title`
  and `href`; a reference inside a link shows no `href`. A field it does not show is neither projected nor in
  `took`, so editing it changes nothing on that page. A link whose display has only a `label` renders **no field**:
  its use has `"fields": []` and `took` is the digest of `{ "values": {}, "files": {} }`; it still binds the version,
  because the entity must exist. A child row always lists the display fields of its target.
- **`took`** is the digest of exactly what the use rendered. For one entity: `{ "values": <project(…)>, "files":
  { <field>: <sha256 of the file's bytes> } }`. `files` holds **exactly** one digest for each rendered `file`
  field with a value, and nothing else: a missing or an extra digest is refused. For the whole collection:
  `{ "rows": [ { "key"?, "values", "files" }, … ] }` in source order, so it covers the order. A row of a keyed
  collection carries its `key` whatever fields are rendered, because its HTML carries `data-ref`: renaming keys
  under equal labels changes `took`. A row of a keyless collection has no `key`.
- `values` holds what `project` gives (§5.2): a `ref` field's value there is the target's projected display.
- **A `ref` is a use of its own**: a child row right after its parent, with the parent's `occ`, the field it came
  through (`via`), the target's reference and scope, the target's display fields, and the `took` of the target's
  projected display. One child row per `ref` field the use rendered whose value is not `null`; for a whole
  collection, row by row. So retargeting a reference to another entity with an equal label changes the record.
- At most 2 000 uses on a page and 524 288 bytes per record. The record is the canonical JSON of the object above;
  its bytes are what is stored, compared and digested. A page without references has no record.
- The record is uploaded with the page, create-only, at `bindings/v1/entities/uses/<hex>.json` (§5.5), where `<hex>`
  is the hex of its digest; a stored object of other bytes is an integrity failure.

### 6.3 The page binding

On the content entry, `metadata.entities`:

```json
"metadata": { "entities": { "versions": { "events": "cv_9f2c…", "places": "cv_11ab…" }, "uses": "sha256:…" } }
```

`versions` lists exactly the collections the uses name, child rows included. `uses` is the digest of the uses record's
bytes. An entry with a binding also records `compiled_with`. A binding is at most 8 192 bytes. A page without references
has no binding (a binding of no uses is refused), so its entry and digests do not change. The page's source identity
holds the reference text only, never a version.

### 6.4 The keep-binding rule

A page prepared again **keeps its previous binding, byte for byte, only when both hold**:

1. the uses record it has now is **byte-identical** to the previous one, child rows included; and
2. the `rules` of every bound version fit the compiling code: the version can answer under the compiling code's
   rules (the reuse function of §6.8; equal rules always can). The question names every collection the binding
   names, and no other; a question that leaves one out is refused, never answered yes.

Otherwise the page binds the versions derived for the compiling code. So an unrelated row edit changes no entry,
and a page that swaps `events:a` for `events:b` with an equal label binds the version that holds `b`.

The previous binding is the page's entry in the preview the operation starts from, else its live entry. Its uses
record is read from the store and must hash to the digest the binding names; a missing record, or a bound version
whose record is gone, keeps nothing.

### 6.5 Preview evidence

Each time a preview prepares a page with a binding, it writes a private record beside the preview entry: per
collection, the version ID and the digest of the mapping of the compiling code under which the uses were
validated. It is written also when the old binding is kept, with the mapping of that moment. It is in no version ID
and no entry digest. Publication of a reviewed page checks against it (§6.7, step 1).

One record per preview site release, written create-only before that release's record, and only when the release
has a bound page:

```json
{ "schema": "binding-evidence/1", "site_release": "sr_…",
  "pages": { "<page id>": { "entities": { "events": { "version": "cv_…", "mapping": "sha256:…" } } } } }
```

A page the operation prepared has the evidence of now. A page the release keeps from the preview it started from
keeps the evidence it had there, if that names the versions its entry is bound to; a bound page without fitting
evidence is left out of the record, and publication will refuse it. A rebased preview writes the record of its new
site release again.

### 6.6 "Data updated"

Whether what a bound page shows differs from the current versions is found from the page's own binding: each parent use
of its uses record is looked up again, by `(collection, scope, key)`, in the version derived now for the compiling code,
and its `took` computed again with the use's fields and the page's language. A use whose entity is gone is **removed**,
one whose `took` differs is **changed**, one whose collection cannot be derived is **unavailable**; any of them marks
the page. Child rows are compared with their parent, never reported on their own: the parent's `took` holds the display
of each `ref` it rendered and the digest of each code picture it shows, and its child rows are computed again with it
(each target found in the scope its child row recorded) and compared with the recorded ones, identity and `took`. A
retargeted, changed or removed target, or a changed picture of the page or of a target, marks the parent as changed. The answer names only the
references as the page wrote them, never the key of a child row. Nothing is rendered. Which pages are compared at all
is found through the usage index (§6.9).

A use that recorded a field the current model no longer has, or no longer has public, is **changed**, without being
projected again (§6.8). So is a use that recorded a `ref` whose target's current display shows a `ref` itself: a
reference is shown one level deep, so it cannot be replayed under that code.

### 6.7 Publication

A page goes live with a binding through the same operations as any page. The rule is the one of the summary: **what
was previewed is what is published**. A source is never read at publication: a reviewed page is built from the
versions in the store that its reviewed entry names, never from the newest.

| Moment | What is done |
|---|---|
| Publication of a reviewed preview (`publish --expect`) | The three steps below |
| Publication without a preview | Resolves as a preview does, once: the versions derived now for live code; the page keeps its live binding under the keep rule (§6.4) |
| Rebase, retry, recovery of an unknown commit | The prepared entries are reused, their bindings included; nothing is resolved again. The comparison of step 3 and the availability check run again before every live write. A publication that rebases onto other live code than it prepared its pages with is refused when their bound versions do not have exactly that code's rules (`PUBLISH_COLLECTION_RULES_CHANGED`): its pages were rendered under other code, so a field that code made private could go live |
| Selected-page preview | A page kept from an earlier preview keeps its own binding and its evidence (§6.5); one publication may build two pages from two versions of one collection |
| Commit of a migration preview | Carries the entries of the reviewed migration preview with their bindings. A page live changed since the migration was prepared must be held by the preview with the same source **and the same bindings**, else the commit is refused (`PUBLISH_SUPERSEDED`), so it never binds a version its preview did not. Every bound version of the reviewed entries must answer under the rules of the code it brings live, else the commit is refused (`PUBLISH_COLLECTION_RULES_CHANGED`; §6.8). The availability check runs before every CAS, recovery included |
| Full rollback | Entries come back with their HTML and bindings; nothing is read or resolved |
| Code promotion and code rollback | Entries are kept as they are, with a warning for changed rules; see §6.8 |

**Reviewed publication.** For each selected page whose reviewed entry has a binding:

1. **Before rendering**, each version the reviewed entry names is checked against the code the page is compiled with
   now (live code): its `rules` fit (it can answer under that code's rules, §6.8), and the **mapping pinned in the
   preview evidence** of that page and collection (§6.5) equals that code's mapping. It is that one mapping, not any
   derivation the version ever had: a version can be derived again under another mapping from other cells. A page
   without evidence that names exactly its bound versions, or failing either check, is refused
   (`PUBLISH_PREVIEW_CHANGED`: preview it again on the code that goes live); a version the store no longer has refuses
   it (`PUBLISH_BINDING_UNAVAILABLE`). Nothing is rendered before this check passes.
2. **Rendering.** The page is built from those versions, read back from the store with every blob checked against its
   digest, and with their public values checked against the site's credential values of this preparation (P6, §5.3):
   a hit makes the collection unavailable on that page (`COLLECTION_SECRET`), also when the table is gone. A collection the reviewed entry does not bind is read as it is now. The uses record is **computed again
   from what this rendering read**, never copied from the reviewed entry; the binding names the versions it was built
   from.
3. **After preparation**, the page is compared with its reviewed entry by one function for every binding domain
   (`src/bindings/review.ts`). Without new code waiting in the preview, the normalized entry digests must be equal:
   they cover HTML, media and metadata, the bindings included. With new code waiting, where the HTML of other code
   cannot be compared, the path, the `source_digest` **and the bindings digest** (§6.3, every domain hashed under its
   own name) must be equal: a missing, added or changed occurrence, or a reference to a collection the review did not
   bind, changes it and is refused (`PUBLISH_PREVIEW_CHANGED`). The comparison runs again before every live write,
   rebases and retries included, with the bound objects' availability.

**A sync between preview and publication.** A reviewed publication requires the source snapshots its preview was
built from. A snapshot selected since that differs from the reviewed one **only in its raw tables** (equal items with
their page input digests and locations, equal files, configuration, plugin, mappings and upstream binding; only the
tables, the upstream revision, each item's own revision and what the plugin observed may differ) is accepted: the pages
are the reviewed ones, and bound pages are built from their reviewed versions, never from the new tables. Any other
change refuses the publication as before. A working folder has no snapshots: its pages and tables are read from the
folder when an operation needs them.

**Availability.** A page whose bound version record or uses record the store no longer has refuses the operation
before its live write (`PUBLISH_BINDING_UNAVAILABLE`): a publication before every CAS, a migration commit before it
copies anything. Preview the page again.

A deleted entity under a partial publish changes nothing that is live: pages that show it keep their entries, their
HTML and their binding to the old version, which stays retained (§5.5), and are marked "data updated" (§6.6) until
someone fixes them; another page publishes on its own.

### 6.8 Code changes

Code brings models and collections live in two ways, and they differ.

**Code promotion and code rollback keep content entries.** Nothing is rendered, so nothing can break or leak by
rendering: pages keep the HTML and the bindings they were published with. For each collection live pages are bound
to, a version whose rules differ from the new code's, or a collection the new code no longer has, gives the warning
`COLLECTION_CONFIG_CHANGED`, one per collection and rules, with the pages (at most 20 by ID, and their count). A field
that was public under those rules and is not public in the new code stays in already published HTML until those pages
are republished, and the warning names it: published stays published. A mapping (`from`, `fields`) that the new code
changes against the outgoing code's gives the same warning, apart from the rules and whether the versions can be
reused: live pages keep their values, a preview reads the new columns. A code rollback to the code the pages were
bound under, with its mapping, warns about nothing.

After such a code release, a reference to a collection that bound pages name and the code no longer has is an error
on its page when previewed or published (`COLLECTION_REMOVED`), never plain code. The names are collected from the
bindings of live and of the base preview together, never from one overlaying the other, and also when a reviewed
publication builds pages from their reviewed versions: a preview entry without a binding does not hide a live one.

**A migration preview rebuilds every page** it selects from frozen inputs: each page's own bound versions on live. A
bound version is reused under the new code only when the new rules read **a subset of what it holds**. This is the reuse
function, one pure function over the two rules blobs (§4.2), and the whole compatibility contract:

| Change since the version was made | Reuse the bound version? |
|---|---|
| A field removed, or made private | yes; `project` leaves it out |
| A new field that is not `required` | yes; it reads as `null` |
| Labels, the `display` among public fields, `acknowledgePersonal` | yes |
| A wider check: a longer `maxLength` (200 when absent), more or no `enum` values, a lower or no `min`, a higher or no `max`, no `pattern`, more or no file `kinds`, fewer `paths` of a `json` field | yes |
| The mapping (`from`, `fields`) | yes, without asking: the mapping is not in the rules |
| A field made public, or more `paths` of a public `json` field | **no** |
| `rows`, `scope`, the key field, a `ref` target, a type, `localized`, `required` (either way), `"from": "code"` of a `file` field, the normalizer | **no** |
| A tighter or changed check: a shorter `maxLength`, fewer `enum` values, a higher `min`, a lower `max`, a new or changed `pattern`, fewer file `kinds`, new `paths` | **no** |
| A new `required` field | **no** |
| The collection removed while pages use it | **no** |

- "No" means the version cannot answer under the new rules: it may hold a row the new `rows` rule excludes, or values
  that were private when read. For such a page the migration preview reads the selected raw table again under the new
  code (§5.5), as any preview does, and binds the version it derives. When the raw table lacks a column the new code
  maps, the page has the error `COLLECTION_NEEDS_SYNC` and the commit is refused: sync against the new code first
  (`--code`, §5.5), which disturbs no live preview. A collection the new code no longer has is not read again: a
  reference to it is `COLLECTION_REMOVED`.
- **A collection live code does not have** (a site adopting collections, or a new one) has no table in a snapshot
  that only live and waiting code chose: a sync against the new code (`--code`, §5.5) reads it, so the migration can
  be prepared and reviewed while live code stays as it is. No code release is needed first.
- **Data read again.** After preparation, a live page whose prepared binding names another version of a collection than
  its live binding, or a collection its live binding does not name at all (a `ref` the new display shows, say; its live
  version is then recorded as absent), shows data read again (data updated). Found from the bindings, so a page the
  migration leaves out, that no longer shows the collection, or that is not live, is not one. The operation lists them
  as the warning `COLLECTION_NEEDS_SYNC`, one per collection, with why the old versions could not be reused and at most
  20 pages by ID. The migration review (`reviewMigration`) lists every one of them, per collection (`dataRefreshed`),
  never capped. An automatic release (`code deploy` with `codeRelease: auto`) holds when that list is not empty (gate
  `data`): the migration preview stays, for a person to review and release by hand.
- A page built from its bound versions binds them again, and its preview evidence names the new code's mapping.
- The commit carries the reviewed entries with their bindings (§6.7). A migration never publishes data that nobody
  previewed.
- A full rollback (`release rollback`) restores a pair that was live together and needs no check.
- There is no migration language and no write-back.

A reviewed publication (§6.7, step 1) and the keep-binding rule (§6.4) ask the same function. A publication that
rebases onto other live code asks more: equal rules, because its pages were rendered under other code.

### 6.9 The usage index and marking

**The usage index** of a site release maps, per binding domain, `name → key → pages`: for entities, `collection →
[scope, key] → pages`, and `collection → *` for the pages that take a whole collection. Every row of a uses record
counts, child rows included, so the pages that show a `ref` target are found from the records alone. The index is
built from the uses records the release's entries name: each **distinct** record is read once, at most 16 at a time.
A record the store does not have makes that page's usage **unknown**, never empty. Names and keys are plain
dictionary keys: `constructor` is a name like any other. A complete index is stored create-only
(`bindings/v1/entities/usage/<site release>.json`, canonical JSON, schema `binding-usage/1`) with `bindings`, the digest
of the sorted `[page, uses record digest]` pairs it was built from, and `payload`, the digest of the canonical JSON of
its `uses`; one with unknown pages is not stored. It is a cache:
rebuilt from the records whenever it is missing, and it roots nothing. A stored index is used only when it answers for
the release's bindings: equal `bindings`, header and page count, no unknown pages, every page list naming bound pages,
and a `payload` digest present and equal to the digest of its `uses` (so a lost mapping under an intact header is
caught); otherwise it is built again. A record can still disappear after the index was stored, so each distinct record of
a stored index is checked to exist (without being read, at most 32 at a time): a page whose record is gone is unknown.
The media catalog's usage builds on the same index, with its own domain.

**Marking.** The bound pages of a release are grouped by the version of each collection they are bound to. A group
whose version is the one derived now (for the code the release was compiled with, from the selected tables) is
unchanged. Otherwise the bound version is diffed against it (§4.7), and the usage index names the pages of the group
that use a removed or changed entity, or the whole collection; a changed `rules` digest, a keyless collection, a
version the store no longer has or a collection that cannot be derived now makes every page of the group a candidate.
A picture is not in a collection version: the code a release was compiled with may ship another picture at the same
path. So every page of a group whose collection's display shows a picture is a candidate, whatever its version: equal
to the one derived now, or different for another row; a `ref` target's collection is bound by the page too, so a
picture shown through a `ref` counts.
Only the candidates are compared use by use (§6.6). So a changed field that no page shows marks nothing, an unrelated
page is never read, and marking reads no page body. A page whose usage is unknown is reported apart (and marked on the
Pages answers: it cannot be published as it is).

**Shown.** The Pages API carries `dataUpdated` on each page, a count per folder and the filter `dataUpdated`
([pages-api.md](pages-api.md)); it is computed from the tables of the selections its answer is kept for, and an answer
whose marks could not be told, or were told while a collection could not be derived, is not kept. The admin's Pages screen shows the mark **Data updated** on a page row that
has no other mark (new, changed, moved, edited); it has no control for the filter and shows no per-folder count of it
yet. `foliwake collection status` lists, for the preview (or live), each collection's version now (also without bound
pages), the versions pages are bound to, and the marked pages; a reference is named by its collection and the hash of
its scope and key (`events:#1a2b…`, §4.7), never by key, also for a removed entity. `foliwake collection diff <name>`
compares the bound versions, or `--from`, with the version now, or `--to`; both must be versions of `name`
(`COLLECTION_VERSION_OTHER`). The number of pages that use each entity is exact when the usage of every bound page is
known, a lower bound otherwise (the diff says how many pages are unknown), and absent without bound pages.

**Nothing rebuilds by itself.** Marked pages are listed; a person previews and publishes them. A preview of the marked
pages (`collection status --preview`) of more than 200 pages asks first (`--yes`). This is the only place the engine
selects marked pages for a preview, so the only place guarded: a preview of pages a person names, or a full preview
(which rebuilds every page anyway), is not limited.

## 7. Limits

Characters are Unicode code points; bytes are UTF-8 bytes. Both kinds of limit apply where both are given.

| Thing | Limit | Enforced |
|---|---|---|
| model or collection file | 65 536 bytes, 16 levels | now |
| fields of a model | 64 | now |
| collections of a site | 50 | now |
| outputs of a collection; fields of an output | 16; 64 | now |
| `pattern` | 256 code points, repetition counts up to 1 000, 1 000 program instructions | now |
| labels, `enum` values | 200 code points each | now |
| one `string` value | 200 code points unless `maxLength` says otherwise (at most 65 536 code points) | when tables are read |
| one value of any type | 65 536 bytes of its canonical JSON | when tables are read |
| `json` value | 16 levels; `paths`: 64 pointers of at most 16 segments | levels when read; paths now |
| JSON pointer of a mapping | 8 segments | now |
| table file; its raw table; its rows | 20 MiB; 20 MiB; 200 000 (§5.4) | when tables are read |
| documents of one source (§5.7) | 20 000, apart from its pages | when they are listed |
| documents of one collection | 20 MiB together; one at most as large as a page | when they are read |
| a Sheet tab's grid | at most 200 001 rows (the header and 200 000) and 256 columns; its rows times the columns read at most 100 000 cells, provisional (§5.6) | before its data is read |
| entities of a collection that pages may reference | 5 000; above it a collection is file-only: outputs, no references, no embedding | when tables are read |
| a collection over 5 000 entities or 5 MiB | refused in this version: file-only (output-only) collections come with the change that adds outputs | when tables are read |
| normalized size of such a collection | 5 MiB (5 242 880 bytes) of its rows blob | when tables are read |
| languages of a lookup; its files (languages times scopes); one file | 32; 64; 5 MiB (5 242 880 bytes) | when it is built |
| a whole collection inside one block field | 500 entities and 262 144 bytes of HTML | when blocks read collections |
| uses on one page | 2 000; the record at most 524 288 bytes | now, by the record functions |
| binding on one content entry | 8 192 bytes | now, by the binding function |
| marked pages one preview takes without asking | 200; more with `--yes` (§6.9) | when the preview is asked for |

Over a limit is an error that names the limit (`COLLECTION_TOO_LARGE` for the collection and block limits). Nothing
is truncated.

**Measured.** `tools/perf/collections-bench.mjs` runs a site at these limits end to end (50 collections, 5 000
entities, a page of 2 000 uses, a page bound to all 50 collections under 32-character names) with 10 000 pages that
show two entities each. On a laptop with a local folder store (2026-12-21): one changed row is marked on exactly the
pages that show it in about 0.6 s with a stored usage index (its records' existence checked) and when it is built,
reading no page body or media; the uses record of 2 000 uses is 329 KB, the binding of 50 collections 5.3 KB, the
preview's content release 7.6 MB of the 12 MiB gate, the usage index 1.2 MB. An edit of a field no page shows marks
nothing and changes no entry digest. `--assert` checks these claims on a run.

## 8. Error codes

| Code | When |
|---|---|
| `COLLECTION_CONFIG_INVALID` | a model or collection file breaks a rule of §2 or §3, or the files of a site do not fit together (§3.6) |
| `COLLECTION_NOT_PUBLIC` | a key, display, output field or block field reads a non-public field; an output has no `fields`; P4 |
| `COLLECTION_KEY_DUPLICATE` | two rows of one scope have one key, also when they differ only in case |
| `COLLECTION_HEADER` | a mapped column is missing, or a mapped header occurs twice (§5.1, §5.4) |
| `COLLECTION_NEEDS_SYNC` | the raw table lacks a column the compiling code maps: no sync read it (§5.1); the selected snapshot does not hold the documents of a collection (§5.7); also a warning of a migration preview that lists the pages whose data it read again because their bound versions cannot answer under the new rules (§6.8) |
| `COLLECTION_CONFIG_CHANGED` | a warning of code promotion and code rollback: live pages are bound to versions under other rules, or to a collection the code no longer has, or the code changes the collection's mapping; they keep their HTML (§6.8) |
| `COLLECTION_REMOVED` | a page references a collection that bound pages name and the compiling code no longer has (§6.8) |
| `ROW_INVALID` | a value does not fit its type or a check, a required value or a key is missing (§5.1); a listed JSON pointer holds an object or a list (§5.2) |
| `COLLECTION_TOO_LARGE` | a collection or block limit of §7, a table file limit of §5.4 |
| `LOOKUP_TEXT_MISSING` | a required localized field has no text in a language of the lookup (§5.8) |
| `INPUT_INVALID` | a table file is not UTF-8 or not a table of its format (§5.4); a document breaks a rule of §5.7 |
| `COLLECTION_TABLE_MISSING` | the source has no regular file at a collection's `from.path` (in Drive: none in the listing under the root, or a shortcut there), or no Sheet there, or the Sheet has no such grid tab, or the Sheet left the source while it was read (§5.4, §5.5, §5.6) |
| `COLLECTION_TABLE_INVALID` | a file names a `tab` (§5.5); in a working folder, `from.path` is not a `.csv`, `.json` or `.jsonl` file (a folder holds no Sheets) |
| `COLLECTION_DOCUMENTS_OFF` | code reads documents, and the site does not have the setting `collections` (§5.7) |
| `COLLECTION_DOCUMENTS_MISSING` | the folder of a collection's documents is not in the content, spelled exactly so, or holds no record (§5.7) |
| `COLLECTION_DOCUMENTS_LEFT` | a code release drops a collection of documents, and a working folder still holds them (§5.7) |
| `COLLECTION_DOCUMENTS_UNSUPPORTED` | the source's plugin reads no documents of collections (§5.7) |
| `COLLECTION_SECRET` | a public field's value holds a credential value of the site (§5.3, P6) |
| `ACCESS_UNSUPPORTED` | on a site with `readers`, a document (§5.7) or a public text of a table (§5.3) has the mark of a closed block |
| `COLLECTION_TABLE_UNREADABLE` | a table cannot be read when needed; named by source and path, never a local path |
| `COLLECTION_TABLE_UNSUPPORTED` | the source's plugin reads no table files (`google-docs`), or no Sheets (§5.4, §5.5, §5.6) |
| `COLLECTION_SOURCE_UNKNOWN` | `from.source` is no source of the site (`collection check`) |
| `COLLECTION_TABLE_CHANGED` | a shared table file or Sheet tab changed between its two reads; the union is not taken (a warning, §5.5, §5.6) |
| `SOURCE_SCOPE_MISSING` | the connection may not read Google Sheets: the grant lacks `spreadsheets.readonly`, or the Sheets API is switched off (§5.6) |
| `SOURCE_REVISION_MISSING` | a Sheet was read without a revision marker; identified by its digest, its read not checked (a warning, §5.6) |
| `SOURCE_CHANGED` | a Sheet changed during its read three times in a row (§5.6), or a Drive table file is still being saved (§5.4); retryable |
| `COLLECTION_TABLE_UNWRITTEN` | a union with the waiting code's columns could not be written (a warning, §5.5) |
| `COLLECTION_VERSION_UNWRITTEN` | a version of the waiting code could not be stored (a warning, §5.5) |
| `CONTENT_DATA_IS_COLLECTION_INPUT` | a page links, or a snapshot's media holds, a collection's input table (§5.5) |
| `ENTITY_UNKNOWN` | a page references a key the collection's version does not hold, or shows a `ref` whose target is not there (an error on that page, §6.0) |
| `ENTITY_DISPLAY_UNSUPPORTED` | a page references an entity whose model has no `display` (§6.0) |
| `ENTITY_FILE_MISSING` | a reference shows a picture with `"from": "code"` that the compiling code does not hold, or a picture display whose picture field is empty (§5.3, §6.0) |
| `ENTITY_PICTURE_SIZE_INVALID` | a picture's width or height is not a whole number from 1 to 10 000 (§6.0) |
| `ENTITY_FILE_UNSUPPORTED` | a reference shows a picture beside a table: not shown in this version (§5.3) |
| `ENTITY_SCOPE_MISSING` | a page references a scoped collection and has no value of its page field (§6.0) |
| `PUBLISH_PREVIEW_CHANGED` | a reviewed bound page: its versions do not fit the code that goes live, its evidence is missing, or its bindings differ from the reviewed ones (§6.7) |
| `PUBLISH_BINDING_UNAVAILABLE` | a page to go live is bound to a version or uses record the store no longer has (§6.7) |
| `PUBLISH_COLLECTION_RULES_CHANGED` | a publication rebased onto live code whose rules differ from those its pages are bound under (§6.7); a migration commit whose reviewed entries are bound to versions that cannot answer under its code's rules (§6.8) |
| `COLLECTION_VERSION_OTHER` | `collection diff` was given a version of another collection (§6.9) |

A refusal of a file names the file and the JSON path of the refused part:
`models/event.json $.fields[2].pattern: is not an RE2 pattern (…)`. The reference implementation also gives the
path alone (`error.path`). Messages never contain a row value or a key.

## 9. Golden vectors

[`packages/tabular-core/vectors/structured/`](../../packages/tabular-core/vectors/structured) holds `inputs.json`
(three small sites of models and collections, normalized rows, sample raw tables, derivations and page uses) and
`expected.json`: every version record and ID, mapping digest, derivation record, uses record and binding they give.
`compute.mjs` computes them; the tests compute them again and compare, and `build.mjs` rewrites `expected.json`
when a format changes on purpose.

The vectors pin these properties:

- two keys with equal labels give equal `took` values and different uses records;
- one child row per `ref` with a value, none for `null`, also in a whole-collection use; a reference retargeted to
  an entity with an equal label keeps the parent's `took`, changes the record, and binds the version that holds the
  edited row;
- a whole keyed collection whose keys change under equal labels gives a different `took`;
- every binding replays: the uses computed again from the rows of the versions it names equal the recorded ones;
- one raw table under two rule sets (a field made private) gives equal rows and two versions;
- equal rows from two sources (a JSON file and a Sheet, mapped differently) give one version ID, with two
  derivation records.
