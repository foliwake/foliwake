// The contract of `sources.disable` and `sources.enable`: one source of a site switched off or on in
// its entry (its file or the site database). A disabled source is not synced and takes no part in
// a preview's fetch; its selected snapshot stays the one preview and publish read, its published
// pages and its owned paths are kept. Idempotent: a source already in that state is `unchanged`.
//
// What the fields can hold: the site and source ids as configured (checked by the loader); the
// revision and the snapshot id written by the engine.
import { z } from 'zod';

export const enabledInput = z.strictObject({
  site: z.string().min(1),
  source: z.string().min(1),
  /** The revision of the site entry the caller saw; default: the one read just before the change. */
  expect: z.strictObject({ revision: z.string().min(1) }).optional(),
});

export const enabledSchema = z.object({
  site: z.string(),
  source: z.string(),
  enabled: z.boolean(),
  /** The site entry's revision after the write (or now, when nothing changed). */
  revision: z.string(),
  /** The source was in that state already: nothing was written. */
  unchanged: z.boolean(),
  /** The snapshot preview and publish keep reading for this source; null: none was ever selected. */
  selected: z.string().nullable(),
});

export type EnabledInput = z.output<typeof enabledInput>;
export type EnabledAnswer = z.output<typeof enabledSchema>;
