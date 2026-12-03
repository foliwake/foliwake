# Authors API

Authoring clients call the engine's plain tRPC HTTP API under `/api/rpc/`, using a bearer sign-in key.
The [author extension guide](../../website/guide/author-extension.md) describes sign-in, the key's procedure
allowlist, and the existing `authors.locate`, `authors.view`, `authors.viewMedia` and `authors.previewPage` calls.
The generated `core-contract/` schemas and types describe the wire shapes.

## `authors.editorFile` (query)

Reads one opaque file inside `editor/` of the site's **current live code release**, through the engine's storage
connection. No request goes to the site's live or preview host, so their outer authentication gates do not
interfere. This neither prepares nor publishes code and does not interpret the file's contents.

Send `GET /api/rpc/authors.editorFile?input=<URL-encoded JSON>` with `Authorization: Bearer fwk_…`:

```json
{ "site": "lessons", "path": "labels/en/1.2.png" }
```

The tRPC `result.data` is:

```json
{
  "release": "cd_<64 hex>",
  "path": "labels/en/1.2.png",
  "mediaType": "image/png",
  "bytes": "<base64 of the original file bytes>"
}
```

- Access is the same `preview` site permission as `authors.view`: author accounts may read; a grant without
  preview permission (such as `ci`) cannot. There is no viewer account role in the current engine.
  The grant must cover the requested site. Extension sign-in keys include this query in their allowlist;
  account permissions are checked on every call. Missing sign-in is `unauthorized`, denied access is `forbidden`.
- `path` is relative to `editor/`, 1–1024 characters. Each segment starts with a letter, digit, `_` or `-`;
  subsequent characters may also include `.`. Empty segments, `..` anywhere, leading `/`, backslashes,
  percent escapes, queries, fragments and control characters are invalid. Extensions are lowercase code-file
  extensions: `.js`, `.css`, `.json`, `.woff2`, `.woff`, `.ttf`, `.otf`, `.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`,
  `.avif`, `.gif`. Invalid input is `invalid` / `INVALID_INPUT`.
- The live reference selects the site release and its code release. Prepared releases, preview branches and the
  latest code upload do not select the result. Promotion and rollback are visible on the next request.
- No live code is `not_found` / `EDITOR_NO_LIVE_CODE`. A file absent from the manifest or storage is `not_found` /
  `EDITOR_FILE_MISSING`. A damaged code manifest or mismatched file digest is an `internal` error.
- Files of at most **2 MiB (2,097,152 bytes)** are accepted. Larger files are `refused` / `EDITOR_FILE_TOO_LARGE`.
  This is a raw-byte limit, before base64 expansion. The storage interface buffers the object before this check;
  it is a response limit, not a streaming download limit.
- `mediaType` comes from the engine's code-file extension mapping. `bytes` preserves binary content exactly.
- Clients may cache by server, site, `release` and `path`. Each response identifies the selected release; there
  is no conditional or `unchanged` response and no extra HTTP cache-header contract. Access still requires a
  current grant when fetching again.
