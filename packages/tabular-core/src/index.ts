// @foliwake/tabular-core: the dataset document, the public-projection policy, typed columns and the projection
// of rows into records. Shared by `foliwake index build` and, later, the `tabular` source plugin. Also models and
// collections of structured content (docs/contracts/structured-content.md): their validators, `project`, and the
// records and digests of collection versions and entity bindings.
export { CsvParser, type CsvDelimiter } from './csv.js';
export {
  COLUMN_TYPES,
  fileEntry,
  parseDatasetDocument,
  type ColumnType,
  type Dataset,
  type DatasetColumn,
  type DatasetDocument,
  type DatasetFile,
  type KeyPart,
  type Publicness,
} from './dataset.js';
export { configInvalid, rowInvalid, TabularError, type TabularErrorCode } from './errors.js';
export { JsonlParser } from './jsonl.js';
export { exactNumber, JsonNumber, scanJsonText } from './json-text.js';
export { LIMITS } from './limits.js';
export { normalizeValue, type SourceValue } from './normalize.js';
export { looksPersonal } from './personal.js';
export { planDataset, type FilePlan } from './policy.js';
export { RowProjector, type LeaksSecret, type ProjectedRow, type SourceRow } from './projector.js';
export { acceptedPlans, describeSchema, schemaDigest, type AcceptedFilePlan } from './schema.js';
export { entityBinding, type EntityBinding, keepsBinding, type KeepQuestion, rulesFit } from './structured/binding.js';
export {
  type Collection,
  type CollectionSource,
  parseCollection,
  type RowRule,
  type Scope,
} from './structured/collection.js';
export {
  COLLECTION_ENTITIES,
  COLLECTION_ROWS_BYTES,
  columnRequests,
  derive,
  type Derived,
  type DeriveOptions,
} from './structured/derive.js';
export {
  diffIndexes,
  type DiffSide,
  diffVersions,
  type EntityId,
  entityHash,
  type IndexRow,
  type VersionDiff,
} from './structured/diff.js';
export { type Display, displayFields, displayText } from './structured/display.js';
export type { DocumentHeading, DocumentMapping } from './structured/document-config.js';
export { type DocumentRow, readDocumentRows } from './structured/document-rows.js';
export {
  CODE_PICTURE_EXTENSIONS,
  extensionOf,
  fileValueProblem,
  isRelativeFilePath,
  urlValueProblem,
} from './structured/file-values.js';
export { isLookupAddress, type LookupOutput, lookupOf } from './structured/lookup-output.js';
export { type LookupRecords, lookupRecords } from './structured/lookup-records.js';
export { FIELD_TYPES, type FieldType, type ModelField } from './structured/model-field.js';
export { fieldOf, type Model, parseModel } from './structured/model.js';
export { KEY, RESERVED_COLLECTIONS } from './structured/names.js';
export type { Output, OutputKeyPart } from './structured/outputs.js';
export { compilePattern, type Pattern, PatternProblem } from './structured/pattern.js';
export {
  cutJson,
  type EntityRow,
  pickLanguage,
  project,
  type Projected,
  type ProjectOptions,
} from './structured/project.js';
export {
  bytesDigest,
  collectionVersion,
  type CollectionVersion,
  derivationRecord,
  type Digest,
  digestOf,
  mappingBlob,
  NORMALIZER,
  rulesBlob,
} from './structured/records.js';
export { fieldsMadePrivate, reuseRefusal } from './structured/reuse.js';
export { publicTexts, type PublicTexts, versionPublicTexts } from './structured/public-texts.js';
export { checkCollectionSite, type CollectionSite } from './structured/site.js';
export {
  CHECKPOINT_ROWS,
  type ColumnRequest,
  parseRawTable,
  type RawRow,
  type RawTable,
  readTable,
  TABLE_FORMATS,
  TABLE_LIMITS,
  tableBytes,
  tableDigest,
  type TableFormat,
  tableFormatOf,
  type TableLimits,
  type WorkOptions,
} from './structured/table.js';
export {
  columnLetters,
  parseSheetTable,
  readSheetTable,
  SHEET_CELLS,
  SHEET_COLUMNS,
  SHEET_TABLE_SCHEMA,
  type SheetCell,
  sheetColumnIndexes,
  sheetGridProblem,
  type SheetTable,
  sheetTableBytes,
} from './structured/sheet-table.js';
export { plainDecimal } from './structured/sheet-cells.js';
export { serialDate, serialDatetime } from './structured/sheet-dates.js';
export {
  type EntityUse,
  type FileDigests,
  type RefTarget,
  tookOfEntity,
  usesOfCollection,
  usesOfEntity,
  usesRecordBytes,
} from './structured/uses.js';
