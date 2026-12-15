// Parse limits shared by the plugin and the CLI (design §2.2). Each is checked while parsing; passing one rejects
// the build and names the limit. The CLI has no row-count or response-size limit: it reads any size from disk.

export const LIMITS = {
  /** Bytes of a dataset document. */
  documentBytes: 65_536,
  datasetsPerDocument: 8,
  /** Authorized columns, JSON paths included. */
  authorizedColumns: 64,
  filesPerDataset: 16,
  /** Fields of one input row (all of them, read or not). */
  fieldsPerRow: 256,
  /** UTF-8 bytes of one read field. */
  fieldBytes: 65_536,
  /** UTF-8 bytes of one normalized row (its canonical JSON). */
  rowBytes: 65_536,
  /** Nesting depth of a `json` value. */
  jsonDepth: 16,
  /** Bytes of one raw input record (a CSV record or a JSONL line). */
  recordBytes: 16 * 1_048_576,
} as const;
