import { z } from 'zod';
import { PREVIEW_PREFIX } from '../../publish/records.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import type { Store } from '../../store/types.js';
import type { PinnedPair } from './release-facts.js';

export const redirectChangesSchema = z.object({
  added: z.number(),
  removed: z.number(),
  changed: z.number(),
  live: z.number(),
  preview: z.number(),
});

/** Count explicit rows. Moving a row to another file or line changes its provenance alone. */
export async function redirectChanges(store: Store, { live, preview }: PinnedPair) {
  const old = live?.sr;
  const next = preview.sr;
  if (!old?.redirects && !next.redirects) return {};
  const before = old && (await readReleaseRedirects(store, '', old))?.rules;
  const after = (await readReleaseRedirects(store, PREVIEW_PREFIX, next))?.rules;
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [source, rule] of after ?? []) {
    const previous = before?.get(source);
    if (!previous) added++;
    else if (
      previous.status !== rule.status ||
      previous.destination !== rule.destination ||
      previous.exactOnly !== rule.exactOnly
    )
      changed++;
  }
  for (const source of before?.keys() ?? []) {
    if (!after?.has(source)) removed++;
  }
  return { redirects: { added, removed, changed, live: before?.size ?? 0, preview: after?.size ?? 0 } };
}
