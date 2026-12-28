// Why a model is not shown, in words for the person who opened it. Whatever else is thrown while a file is read means
// that the file is damaged: what a library says of it is for the console.

export class ModelProblem extends Error {
  override name = 'ModelProblem';
}

export const DAMAGED = 'The file is damaged, or it is no GLB of version 2.';

export const damaged = (): ModelProblem => new ModelProblem(DAMAGED);
