// Why a model is not shown, in words for the person who opened it. Whatever else is thrown while a file is read means
// that the file is damaged: what a library says of it is for the console.

export class ModelProblem extends Error {
  override name = 'ModelProblem';
}

export const DAMAGED = 'The file is damaged, or it is no GLB of version 2.';

export const damaged = (): ModelProblem => new ModelProblem(DAMAGED);

const traceOf = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));

/**
 * Tells a developer what went wrong, as text: the console keeps an error that it is given, and an error keeps what the
 * code that threw it worked with, which is the whole model.
 */
export function logProblem(what: string, error: unknown): void {
  const cause = error instanceof Error && error.cause !== undefined ? `\nCaused by: ${traceOf(error.cause)}` : '';
  console.warn(`${what} ${traceOf(error)}${cause}`);
}
