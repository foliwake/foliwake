// The contract of `sites.list`: where a site answers and whether its bucket is
// bound. Its bucket, state and folders stay out; the configuration holds them.
//
// What the fields can hold: written in the configuration and checked when it loads:
// IDs, hosts, addresses. Free text, scrubbed in read-list.ts: `repository`.
import { z } from 'zod';

const site = z.object({
  id: z.string(),
  org: z.string(),
  liveHosts: z.array(z.string()),
  previewBaseHost: z.string(),
  liveUrl: z.string(),
  previewUrl: z.string(),
  branchUrls: z.string(),
  addresses: z.string(),
  repository: z.string(),
  binding: z.string(),
});

export const siteListSchema = z.object({ sites: z.array(site) });

export type SiteList = z.output<typeof siteListSchema>;
