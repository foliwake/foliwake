// The contract of `sources.add`: one new source entry written into a site's entry (its file or the
// site database), at the revision the caller saw. Idempotent by content: the same entry again is
// `unchanged`; another entry under a used id is refused.
//
// What the fields can hold: the site and source ids, plugin and owned paths as written (checked by
// the loader); the revision written by the engine; next steps written by the engine (they may name
// the service account's e-mail address, which is not secret).
import { z } from 'zod';

import { candidateSchema } from './probe-schema.js';

export const addInput = z.strictObject({
  site: z.string().min(1),
  entry: candidateSchema,
  /** The revision of the site entry the caller saw (`sources.probe` answers it). */
  expect: z.strictObject({ revision: z.string().min(1) }),
});

export const addSchema = z.object({
  site: z.string(),
  /** The site entry's revision after the write (or now, when nothing changed). */
  revision: z.string(),
  /** The same entry was there already: nothing was written. */
  unchanged: z.boolean(),
  source: z.object({ id: z.string(), plugin: z.string(), owns: z.array(z.string()), mappings: z.number() }),
  nextSteps: z.array(z.string()),
});

export type AddInput = z.output<typeof addInput>;
export type AddAnswer = z.output<typeof addSchema>;
