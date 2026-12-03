// The questions of `foliwake docker` in a terminal, drawn by @clack/prompts as in `foliwake create`
// (src/create/prompts.ts). Secrets use the hidden `password` prompt and are never echoed.
// Ctrl+C or Escape throws DockerCancelled.
import { confirm, intro, isCancel, password, select, text } from '@clack/prompts';

import { type Asker, type DockerContext, DockerCancelled, type PromptStreams } from './context.js';

function answered<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new DockerCancelled();
  return value as Exclude<T, symbol>;
}

export function clackAsker(io: PromptStreams): Asker {
  return {
    intro: (title) => intro(title, io),
    text: async (message, { initial, validate } = {}) => {
      // An empty answer takes the initial value; it is validated as that value.
      const defaults = initial !== undefined ? { placeholder: initial, defaultValue: initial } : {};
      const check = (typed: string | undefined) => validate?.(typed || initial || '');
      const value = answered(await text({ ...io, message, ...defaults, validate: check }));
      return value === '' && initial !== undefined ? initial : value;
    },
    secret: async (message, { optional = false } = {}) => {
      const check = (typed: string | undefined) => (optional || typed ? undefined : 'Required');
      return answered(await password({ ...io, message, validate: check }));
    },
    select: async (message, choices, initial) => {
      const options = choices.map((choice) => ({ ...choice })) as never;
      const value = answered(await select({ ...io, message, initialValue: initial, options }));
      return value as typeof initial;
    },
    confirm: async (message, initial) => answered(await confirm({ ...io, message, initialValue: initial })),
  };
}

/** The context's questions (clack on its streams unless a test gave its own). */
export const askerOf = (ctx: DockerContext): Asker => ctx.asker ?? clackAsker(ctx.prompts);
