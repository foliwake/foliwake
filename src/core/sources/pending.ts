// `sources.pending` (`foliwake source pending`): the edits waiting upstream that the selected
// snapshot does not have, by the same read-only check as the admin's Pages screen
// (src/sources/pending.ts). Nothing is stored: the check runs on each request. Editor names are display-only: scrubbed, never logged.
import { tmpdir } from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { loadRegistry } from '../../sources/registry.js';
import { findSource } from '../../sources/snapshots.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { credentialsOfRuntime } from '../credentials/uses.js';

export const pendingInput = z.strictObject({ site: z.string().min(1), source: z.string().min(1).optional() });

const counts = z.object({ changed: z.number(), new: z.number(), removed: z.number(), unknown: z.number() });
const change = z.object({
  nativeId: z.string(),
  pageId: z.string().nullable(),
  path: z.string(),
  kind: z.enum(['changed', 'new', 'removed', 'unknown']),
  modifiedAt: z.string().nullable(),
  modifiedBy: z.object({ name: z.string() }).nullable(),
  /** A table or a document that collections read, not a page. */
  table: z.literal(true).optional(),
});

export const pendingSchema = z.object({
  site: z.string(),
  checkedAt: z.string(),
  sources: z.array(
    z.object({
      source: z.string(),
      status: z.enum(['ok', 'busy', 'unavailable', 'unsupported']),
      code: z.string().nullable(),
      reason: z.string().nullable(),
      checkedAt: z.string(),
      retryAfterMs: z.number().nullable(),
      counts,
      changes: z.array(change),
    }),
  ),
});

export type PendingAnswer = z.output<typeof pendingSchema>;

export async function pendingEdits(runtime: CoreRuntime, site: CoreSite, input: z.output<typeof pendingInput>): Promise<PendingAnswer> {
  const config = await credentialedSite(runtime, site.id);
  const sources = input.source === undefined ? config.sources : [findSource(config, input.source)];
  const registry = await loadRegistry();
  const scrub = scrubberFor(site.privateValues);
  const scratchDir = path.join(tmpdir(), `foliwake-pending-${process.getuid?.() ?? 'user'}`);
  const { sourcePending } = await import('../../sources/pending.js');
  const checked = [];
  for (const source of sources) {
    const credentials = credentialsOfRuntime(runtime);
    const one = await sourcePending(config, source.id, { registry, scratchDir, cancelGraceMs: 2_000, credentials });
    checked.push({
      ...one,
      reason: one.reason === null ? null : messageScrub(scrub)(one.reason),
      changes: one.changes.map((c) => ({ ...c, path: scrub(c.path), modifiedBy: c.modifiedBy ? { name: scrub(c.modifiedBy.name) } : null })),
    });
  }
  return { site: config.id, checkedAt: new Date().toISOString(), sources: checked };
}
