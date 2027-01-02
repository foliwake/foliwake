// Collections in the requests and answers of `channels.*` and `sites.status` (releases-delivery.md §3.10).
import { z } from 'zod';

/** As a file of `collections/` is named. */
export const collectionName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/** The collections whose lookups a request renews or publishes. */
export const collectionNames = z.array(collectionName).min(1).max(100);

/** Records by `<scope>/<key>` or `<key>`: how many, and the first 50. Null: the stored versions cannot be read. */
const records = z.object({ count: z.number().int().nonnegative(), keys: z.array(z.string()) }).nullable();

/** What publishing the preview would change in the lookup of one collection. */
export const waitingCollection = z.object({
  name: z.string(),
  target: z.string(),
  /** The version of each channel; null: it has none. */
  live: z.string().nullable(),
  preview: z.string().nullable(),
  /** False: only private fields differ. */
  isPublic: z.boolean(),
  /** The version of the preview was withdrawn on live, so it cannot be published. */
  isWithdrawn: z.boolean(),
  added: records,
  removed: records,
  /** Changed in any field, also in a private one. */
  changed: records,
});

export const collectionOfSite = z.object({
  name: z.string(),
  target: z.string(),
  /** Current on live; null: none is. */
  version: z.string().nullable(),
  /** Its records in all scopes; null: none is current, or it cannot be read. */
  count: z.number().int().nonnegative().nullable(),
  /** How many versions were ever live, and how many of them are withdrawn; null: cannot be read. */
  versions: z.number().int().nonnegative().nullable(),
  withdrawn: z.number().int().nonnegative().nullable(),
  /** What waits in the preview; null: nothing. */
  waiting: waitingCollection.nullable(),
});
