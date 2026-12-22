# @foliwake/tabular-core

Rows of a table into records of an indexed file (`.fwix`, see [@foliwake/indexed-file](../indexed-file)), under
one **public-projection policy**. `foliwake index build` uses it; the planned `tabular` source plugin will use the
same module and the same dataset document, so neither has a way around the rules.

| Part | What |
|---|---|
| `parseDatasetDocument` | the dataset document `tabular-dataset/1`: strict, refusals with JSON paths |
| `planDataset` | the policy on the document, before any row is read (below); the meta of each file |
| `schemaDigest`, `describeSchema` | P8: the exported schema's SHA-256 and the text a person reviews |
| `acceptedPlans` | the policy and P8 on one dataset: frozen plans, the only ones a `RowProjector` takes |
| `RowProjector` | one row → its record: publicness (P2), typed columns, JSON projection (P3), secrets (P6) |
| `CsvParser`, `JsonlParser` | streaming; fields held to their UTF-8 size as read; duplicate JSON members refused |

The policy:

- **P1** every exported column is authorized: key parts, geo inputs and payload columns are columns of the
  document; a column entry with `from` authorizes reading that one source column under its own name;
- **P2** publicness is stated: a predicate (a string or a boolean) checked on every row, or
  `"every row of <dataset> is public"` (the dataset name is the resource the rows come from);
- **P3** a `json` column keeps only its listed JSON pointers, each to a scalar, or is acknowledged whole;
- **P4** a name that looks personal (source, renamed, JSON path segment) needs `acknowledgePersonal`. It is a
  warning against accidents; it cannot detect personal data in values;
- **P5** opaque `bytes` payloads are not built from rows;
- **P6** every normalized scalar (text, number, boolean, null) and object key is checked for credential values,
  column by column, before the row's payload is made, through a `leaksSecret` callback the engine provides (in the CLI: the
  engine's secret set over the site configuration's credential values, 3 characters or more anywhere, shorter
  ones as whole values);
- **P7** no message, log or report holds a row value: refusals name a JSON path, a column, a row number;
- **P8** a schema digest must be accepted in the document.

```json
{ "datasets": [{
  "name": "stores",
  "columns": [
    { "name": "id", "type": "string", "required": true }, { "name": "name", "type": "string" },
    { "name": "lat", "type": "decimal" }, { "name": "lng", "type": "decimal" },
    { "name": "hours", "type": "json", "paths": ["/mon", "/sun"] }
  ],
  "public": { "when": { "column": "is_public", "equals": "true" } },
  "acceptedSchema": "sha256:…",
  "files": [
    { "name": "stores", "key": ["id"], "tag": "stores/1" },
    { "name": "stores-near", "key": [{ "geo": ["lat", "lng"], "bits": 28 }, "id"], "tag": "stores-near/1" }
  ]
}] }
```

Column types: `string`, `int`, `decimal` (text, digits as written), `bool`, `date`, `datetime`, `json`, `markdown`
(pages only, never a file column). Key parts: a column name (`string` and `date` as string, `int` as `i64`),
`{ "column", "as": "string" | "hash64" | "u64" | "i64" | "u32" }`, or `{ "geo": [lat, lng], "bits", "name"? }`.
A file is `row-json/1` (one row per key; two rows with one key are an error) or `row-json-group/1` with a
`primaryKey` (rows that share a key become one record).

## Structured content: models and collections

The same package checks the models (`models/<name>.json`) and collections (`collections/<name>.json`) of
structured content and computes their records, as
[docs/contracts/structured-content.md](../../docs/contracts/structured-content.md) specifies. The engine does not
read these folders yet.

| Part | What |
|---|---|
| `parseModel`, `parseCollection` | one file each: strict, refusals with the file and JSON path (`$.fields[2].pattern`) |
| `checkCollectionSite` | the models and collections of one site together: models exist, refs, public output fields, P4 |
| `compilePattern` | a field's `pattern`: RE2 syntax, whole-value match in linear time ([re2js](https://github.com/le0pard/re2js) 2.11.0) |
| `project` | the public values of an entity for an explicit field list and a language |
| `collectionVersion`, `rulesBlob`, `mappingBlob`, `derivationRecord` | collection versions and their digests |
| `usesOfEntity`, `usesOfCollection`, `entityBinding`, `keepsBinding` | uses records with child rows, bindings, the keep rule |

The golden vectors are in [vectors/structured](vectors/structured).
