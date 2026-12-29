// The contracts of `sources.removePlan` and `sources.remove`: a disabled source with a remote upstream taken out of a
// site for good. The plan says what would happen, or what is left to do, and changes nothing. The removal goes on
// from what it finds, so it is called again after an interruption and after the new preview.
//
// What the fields can hold: IDs, counts, sizes and times written by the engine; page IDs and page paths of this site;
// names of credentials; fixed texts of the engine, with IDs in them.
import { z } from 'zod';

export const removePlanInput = z.strictObject({
  site: z.string().min(1),
  /** Also one that the settings do not name any more: the plan then says what is left to do. */
  source: z.string().min(1),
});

export const removeInput = removePlanInput.extend({
  /** What the caller saw in the plan: refused when any of it changed since. */
  expect: z.strictObject({
    revision: z.string().min(1),
    preview: z.string().min(1).nullable(),
    repair: z.array(z.string().min(1)),
  }),
});

const page = z.object({ id: z.string(), path: z.string() });

export const removeSchema = z.object({
  site: z.string(),
  source: z.string(),
  plugin: z.string(),
  /**
   * What to do next. `blocked`: what `refusals` say; `remove`: call `sources.remove` with `expect`; `preview`: make a
   * preview of every page, then ask for the plan again; `wait`: nothing, the ordinary cleanup removes the files after
   * `files.removableAfter`; `done`: nothing is left.
   */
  next: z.enum(['blocked', 'remove', 'preview', 'wait', 'done']),
  /**
   * What `sources.remove` takes as its `expect`. `repair`: the lost removals it would write back, and nothing else;
   * empty: it would take this source out, or go on with that.
   */
  expect: z.object({ revision: z.string(), preview: z.string().nullable(), repair: z.array(z.string()) }),
  /** When and by whom it was taken out; absent: it is not yet. */
  retired: z.object({ at: z.string(), by: z.string() }).optional(),
  /** The settings still name it. */
  inSettings: z.boolean(),
  /** Its page IDs: those live, those only in the preview (they leave it), and all it ever had (never used again). */
  pages: z.object({ live: z.number(), previewOnly: z.number(), owned: z.number() }),
  /**
   * After the removal: the preview against the pages of the other sources and of live. `checked`: this was recorded,
   * and the files may go; else `sources.remove` records it when `problem` is null. Absent before the removal.
   */
  preview: z
    .object({ release: z.string().nullable(), problem: z.string().nullable(), checked: z.boolean() })
    .optional(),
  /** What it holds on the disk; other sources may share some of the bytes. */
  files: z.object({ snapshots: z.number(), bytes: z.number(), removableAfter: z.string().nullable() }),
  /** Credentials only this source uses: they are kept, and can be removed by hand afterwards. */
  credentials: z.array(z.string()),
  refusals: z.array(z.object({ code: z.string(), message: z.string(), pages: z.array(page), more: z.number() })),
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
});

export type RemovePlanInput = z.output<typeof removePlanInput>;
export type RemoveInput = z.output<typeof removeInput>;
export type RemoveAnswer = z.output<typeof removeSchema>;
