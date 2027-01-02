// Refusals of the tabular layer. A message names a rule, a JSON path of the dataset document, a column name or
// a row ordinal; never a cell value, a key or a sample (policy P7).

export type TabularErrorCode =
  | 'SOURCE_CONFIG_INVALID'
  | 'SCHEMA_NOT_ACCEPTED'
  | 'INPUT_INVALID'
  | 'ROW_INVALID'
  | 'SECRET_IN_ROW'
  | 'LIMIT_EXCEEDED'
  | 'COLLECTION_CONFIG_INVALID'
  | 'COLLECTION_NOT_PUBLIC'
  | 'COLLECTION_KEY_DUPLICATE'
  | 'COLLECTION_HEADER'
  | 'COLLECTION_NEEDS_SYNC'
  | 'COLLECTION_TOO_LARGE'
  | 'LOOKUP_TEXT_MISSING'
  | 'LOOKUP_REFUSED';

export class TabularError extends Error {
  readonly code: TabularErrorCode;
  /** The JSON path of the refused part, for refusals of a model or collection file (`$.fields[2].pattern`). */
  readonly path: string | null;

  constructor(code: TabularErrorCode, message: string, path: string | null = null) {
    super(message);
    this.name = 'TabularError';
    this.code = code;
    this.path = path;
  }
}

export function configInvalid(path: string, message: string): TabularError {
  return new TabularError('SOURCE_CONFIG_INVALID', `${path}: ${message}`);
}

/** A row-level refusal; `ordinal` is the 1-based data row of the input, never its content. */
export function rowInvalid(ordinal: number, message: string): TabularError {
  return new TabularError('ROW_INVALID', `row ${ordinal}: ${message}`);
}
