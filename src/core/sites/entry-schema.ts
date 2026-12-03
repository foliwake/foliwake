// The contract of `sites.get`, `sites.update` and `sites.history`: a site's stored
// entry, by revision. Shaped for the admin screens
// of organisation admins: the server's own fields (where the site's code, state
// and bucket are) are shown and changed only with installation authority.
import { z } from 'zod';

import { SITE_ID } from '../../sites/config.js';

const siteId = z.string().regex(SITE_ID);
const entry = z.record(z.string(), z.unknown());

export const siteGetInput = z.object({ site: siteId });

export const siteEntrySchema = z.object({
  site: z.string(),
  org: z.string(),
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  /** The entry as stored; without the server's fields when `serverFields` is 'hidden'. */
  entry,
  serverFields: z.enum(['shown', 'hidden']),
});

export const siteUpdateInput = z.object({
  site: siteId,
  /** The revision the caller read; refused (SITE_CONFLICT) when the site is at another one. */
  expect: z.object({ revision: z.number().int().positive() }),
  /** The whole new entry. Without installation authority the server's fields may be left out; they stay. */
  entry,
});

export const siteUpdateSchema = z.object({ site: z.string(), revision: z.number().int().positive() });

export const siteHistoryInput = z.object({ site: siteId, limit: z.number().int().min(1).max(100).default(20) });

export const siteHistorySchema = z.object({
  site: z.string(),
  revisions: z.array(z.object({ revision: z.number().int(), at: z.string(), actor: z.string(), action: z.enum(['create', 'update']), changed: z.array(z.string()) })),
});

export type SiteEntry = z.output<typeof siteEntrySchema>;
export type SiteHistory = z.output<typeof siteHistorySchema>;
