# @foliwake/indexed-file

Format 2 of the Foliwake indexed file (`.fwix`): many records sorted by key in one static file, read with HTTP
Range requests. **The format spec is [docs/contracts/indexed-file.md](../../docs/contracts/indexed-file.md)
(draft).**

Pure TypeScript, no platform APIs beyond `TextEncoder` and `TextDecoder`; no network or file code. One runtime
dependency, `fflate` 0.8.3 (MIT), the pinned compressor of writer profile `fwix-writer/1`.

| Part          | Exports                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------- |
| Writer        | `IndexedFileWriter` (records in key order; bounded memory), `writeIndexedFile` (in memory)          |
| Reader        | `openIndexedFile(source)` → `get(key)`, `scan({ from, to, limit })` over a `RangeSource`            |
| Whole check   | `verifyIndexedFile(source)`: every page, block and payload, in one pass                             |
| Head check    | `checkIndexedHead(head, size)`: header, meta and root index of the first 64 KiB; nothing after them |
| Keys and rows | `encodeKey`, `rowKey`, `encodeRow`, `encodeGroup`, `checkRowPayload`, `geoCell`                     |
| Low level     | header, varint, gzip member, canonical JSON and page encoders (tests and other builders)            |

Every refusal is an `IndexedFileError` with a code (`NOT_FWIX`, `UNSUPPORTED_VERSION`, `INCOMPATIBLE_TAG`,
`DAMAGED`, `INVALID_INPUT`). Messages never contain a key or a payload.

```ts
import { encodeKey, type MetaInput, openIndexedFile, writeIndexedFile } from '@foliwake/indexed-file';

const meta: MetaInput = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'example/1' };
const bytes = await writeIndexedFile(meta, [{ key: encodeKey(meta.key, ['a']), payload: new Uint8Array([1]) }]);
const file = await openIndexedFile({ size: bytes.length, read: async (o, n) => bytes.subarray(o, o + n) });
const record = await file.get(encodeKey(meta.key, ['a']));
```

## Golden vectors

`vectors/` holds the inputs (`inputs.mjs`), the files the writer makes from them, `vectors.json` (hashes and
record digests) and `fwix2_decode.py`, an independent decoder in Python. `test/indexed-file/vectors.test.js`
rebuilds every file and compares the bytes; a change of the writer profile is the only reason to run
`node packages/indexed-file/vectors/build-vectors.mjs` again.
