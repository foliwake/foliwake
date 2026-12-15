// One error type for every refusal. Messages name the rule and the place (a section, an entry number, a byte
// offset); they never contain a key or a payload, because both are row values.

export type IndexedFileErrorCode =
  'NOT_FWIX' | 'UNSUPPORTED_VERSION' | 'INCOMPATIBLE_TAG' | 'DAMAGED' | 'INVALID_INPUT';

export class IndexedFileError extends Error {
  readonly code: IndexedFileErrorCode;

  constructor(code: IndexedFileErrorCode, message: string) {
    super(message);
    this.name = 'IndexedFileError';
    this.code = code;
  }
}

/** A file that breaks a rule of the format. */
export function damaged(message: string): IndexedFileError {
  return new IndexedFileError('DAMAGED', message);
}

/** Input a writer or an encoder refuses (a caller's mistake, not a damaged file). */
export function invalidInput(message: string): IndexedFileError {
  return new IndexedFileError('INVALID_INPUT', message);
}
