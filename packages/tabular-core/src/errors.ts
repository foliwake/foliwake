// Refusals of the tabular layer. A message names a rule, a JSON path of the dataset document, a column name or
// a row ordinal; never a cell value, a key or a sample (policy P7).

export type TabularErrorCode =
  | 'SOURCE_CONFIG_INVALID'
  | 'SCHEMA_NOT_ACCEPTED'
  | 'INPUT_INVALID'
  | 'ROW_INVALID'
  | 'SECRET_IN_ROW'
  | 'LIMIT_EXCEEDED';

/**
 * What is wrong with the input, for a caller that says it in words of its own (src/tabular/key-messages.ts). `rows` are
 * 1-based data rows over all inputs; `record` is a record of one CSV file, whose header is record 1.
 */
export type InputFault =
  | { kind: 'same-key'; rows: [number, number] }
  | { kind: 'empty' | 'secret'; rows: [number]; column: string }
  | { kind: 'row'; rows: [number]; rule: string }
  | { kind: 'width'; record: number; fields: number; columns: number }
  | { kind: 'csv'; record: number; rule: string };

export class TabularError extends Error {
  readonly code: TabularErrorCode;
  readonly fault: InputFault | null;

  constructor(code: TabularErrorCode, message: string, fault: InputFault | null = null) {
    super(message);
    this.name = 'TabularError';
    this.code = code;
    this.fault = fault;
  }
}

export function configInvalid(path: string, message: string): TabularError {
  return new TabularError('SOURCE_CONFIG_INVALID', `${path}: ${message}`);
}

/** A row-level refusal; `ordinal` is the 1-based data row of the input, never its content. */
export function rowInvalid(ordinal: number, message: string): TabularError {
  return new TabularError('ROW_INVALID', `row ${ordinal}: ${message}`, { kind: 'row', rows: [ordinal], rule: message });
}
