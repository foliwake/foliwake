// @foliwake/indexed-file: format 2 of the Foliwake indexed file (.fwix). The spec: docs/contracts/indexed-file.md.
// Numbers only: the gzip header bytes stay inside the package, so no caller can change what is written or read.
export {
  DEFAULT_BLOCK_SIZE,
  FORMAT_NAME,
  FORMAT_VERSION,
  gzipBound,
  HEADER_BYTES,
  MAX_BLOCK_INFLATED,
  MAX_BLOCK_MEMBER,
  MAX_BLOCK_SIZE,
  MAX_KEY_BYTES,
  MAX_KEY_COMPONENTS,
  MAX_KEY_WIDTH,
  MAX_META_BYTES,
  MAX_RECORD_BYTES,
  MAX_ROOT_INFLATED,
  MIN_BLOCK_SIZE,
  OPEN_WINDOW,
} from './constants.js';
export { IndexedFileError, type IndexedFileErrorCode } from './errors.js';
export { canonicalJson, canonicalJsonBytes, parseCanonicalJson, type JsonValue } from './canonical-json.js';
export { crc32 } from './crc32.js';
export { decodeHeader, encodeHeader, type Header } from './header.js';
export { geoCell } from './geo.js';
export { gzipMember, gunzipMember, DEFLATE_LEVEL, DEFLATE_MEMORY, storedDeflate } from './gzip.js';
export { encodeBlockEntry, encodeLeafEntry, encodePage, type BlockEntry, type LeafEntry } from './index-pages.js';
export { compareBytes, encodeKey, type GeoPoint, type KeyValue } from './keys.js';
export {
  checkMeta,
  COLUMN_TYPES,
  GEO_SCHEME,
  keyWidth,
  metaBytes,
  nameProblem,
  PAYLOAD_KINDS,
  type Column,
  type ColumnType,
  type KeyComponent,
  type Meta,
  type PayloadKind,
} from './meta.js';
export { encodeRecord, type FileRecord } from './records.js';
export { IndexedFile, openIndexedFile, type FoundRecord, type ScanOptions } from './reader.js';
export { checkIndexedHead, type OpenOptions, type RangeSource } from './open.js';
export {
  checkRow,
  checkRowPayload,
  encodeGroup,
  encodeRow,
  fitsColumnType,
  isDate,
  isDatetime,
  isDecimal,
  primaryKeyBytes,
  rowKey,
  type Row,
} from './rows.js';
export { encodeVarint, readVarint, varintLength } from './varint.js';
export { ASSIGNED_RANGES, PINNED_UNICODE } from './unicode-assigned.js';
export { verifyIndexedFile, type VerifyOptions, type VerifyReport } from './verify.js';
export {
  IndexedFileWriter,
  writeIndexedFile,
  WRITER_PROFILE,
  type MetaInput,
  type RecordSource,
  type Sink,
  type WriterOptions,
  type WriterResult,
} from './writer.js';
