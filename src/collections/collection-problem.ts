/** A refusal with its code; the message names files, rows and columns, never a value. */
export class CollectionProblem extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
