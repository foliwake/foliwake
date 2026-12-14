# @foliwake/tabular-core

Rows of a table into records of an indexed file (`.fwix`, see [@foliwake/indexed-file](../indexed-file)), under
one **public-projection policy**. `foliwake index build` uses it; the planned `tabular` source plugin will use the
same module and the same dataset document, so neither has a way around the rules.

| Part | What |
|---|---|
| `parseDatasetDocument` | the dataset document `tabular-dataset/1`: strict, refusals with JSON paths |
| `planDataset` | the policy on the document, before any row is read (below); the meta of each file |
| `requireAcceptedSchema`, `schemaDigest` | P8: the exported schema's SHA-256 must be the accepted one |
| `RowProjector` | one row → its record: publicness (P2), typed columns, JSON projection (P3), secrets (P6) |
| `CsvParser`, `JsonlParser` | streaming parsers (text in, rows out) with the row and field limits |

The policy:

- **P1** every exported column is authorized: key parts, geo inputs, rename sources, payload columns;
- **P2** publicness is stated: a predicate checked on every row, or `"every row of <dataset> is public"`;
- **P3** a `json` column keeps only its listed JSON pointers, or is acknowledged whole;
- **P4** a name that looks personal (source, renamed, JSON path segment) needs `acknowledgePersonal`. It is a
  warning against accidents; it cannot detect personal data in values;
- **P5** opaque `bytes` payloads are not built from rows;
- **P6** every normalized value, nested values and object keys included, is checked for credential values before
  serialization, through a `leaksSecret` callback the caller owns (the engine's secret set);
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
