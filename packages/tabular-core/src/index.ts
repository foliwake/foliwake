// @foliwake/tabular-core: the dataset document, the public-projection policy, typed columns and the projection
// of rows into records. Shared by `foliwake index build` and, later, the `tabular` source plugin.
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
export { configInvalid, type InputFault, rowInvalid, TabularError, type TabularErrorCode } from './errors.js';
export { JsonlParser } from './jsonl.js';
export { exactNumber, JsonNumber, scanJsonText } from './json-text.js';
export { LIMITS } from './limits.js';
export { MissingValue, normalizeValue, type SourceValue } from './normalize.js';
export { looksPersonal } from './personal.js';
export { planDataset, type FilePlan } from './policy.js';
export { RowProjector, type LeaksSecret, type ProjectedRow, type SourceRow } from './projector.js';
export { acceptedPlans, describeSchema, schemaDigest, type AcceptedFilePlan } from './schema.js';
