// `sites.delete`: input and answer.
import { z } from 'zod';

export const siteDeleteInput = z.strictObject({
  site: z.string().min(1).max(64),
  /** The site id again, typed by the person who deletes it. */
  confirm: z.string().max(64),
  /** Delete a site whose live release has pages (they stop being served by this server). */
  force: z.boolean().optional(),
});
export type SiteDeleteInput = z.output<typeof siteDeleteInput>;

export const siteDeleteSchema = z.object({
  site: z.string(),
  org: z.string(),
  /** Pages of the live release when it was deleted (only with `force` above 0). */
  livePages: z.number().int().min(0),
  /** The state folder and code checkout were renamed beside themselves (`<folder>.deleted-<time>`), not removed. */
  foldersSetAside: z.number().int().min(0),
  /** The bucket and its objects are never touched: the installation's operator empties or deletes it. */
  bucket: z.literal('kept'),
});
export type SiteDeleteResult = z.output<typeof siteDeleteSchema>;
