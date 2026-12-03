// The contract of `sources.probe`: a candidate source (or a saved one) checked without writing
// anything: its settings, its credentials (set or not, never a value), the connection, the files
// it would read and the page addresses they would get.
//
// What the fields can hold: field names, codes, states, counts and rule labels written by the
// engine; the candidate's id, plugin and owned paths as submitted (checked by the loader's rules);
// free text, scrubbed in the helper: problem messages, fixes, the connection target, document
// paths, titles and editor names (display only, from the upstream); the e-mail address and project
// of a Google service-account key (not secret: the folder is shared with that address).
import { z } from 'zod';

import { ruleCoverageRow } from './mappings-coverage.js';

/** A source entry as the configuration writes it; the loader checks every key (src/sources/config.ts). */
export const candidateSchema = z.looseObject({
  id: z.string().min(1).max(40),
  plugin: z.string().min(1).max(100),
});

export const probeInput = z
  .strictObject({
    site: z.string().min(1),
    /** A source of the site as saved. */
    source: z.string().min(1).optional(),
    /** A new source entry, not saved. */
    candidate: candidateSchema.optional(),
    /** Also list the files and their page addresses (slower: a full discovery); absent: connection only. */
    listing: z.strictObject({ max: z.number().int().min(1).max(5000).optional() }).optional(),
  })
  .refine((input) => (input.source === undefined) !== (input.candidate === undefined), {
    message: 'Give either "source" (a saved source) or "candidate" (a new one).',
  });

const problem = z.object({ code: z.string(), message: z.string(), fix: z.string().nullable() });

const credential = z.object({
  field: z.string(),
  name: z.string(),
  set: z.boolean(),
  serviceAccount: z.object({ clientEmail: z.string(), projectId: z.string().nullable() }).nullable(),
});

const connection = z.object({
  ok: z.boolean(),
  target: z.string(),
  binding: z.string().nullable(),
  problems: z.array(problem.extend({ severity: z.enum(['error', 'warning']) })),
});

const listing = z.object({
  ok: z.boolean(),
  problem: problem.nullable(),
  /** Every file the discovery found; `items` holds the first `max`. */
  total: z.number(),
  truncated: z.boolean(),
  items: z.array(
    z.object({
      document: z.string().nullable(),
      title: z.string().nullable(),
      modifiedAt: z.string().nullable(),
      modifiedBy: z.string().nullable(),
    }),
  ),
});

const layout = z.object({
  rows: z.array(
    z.object({
      document: z.string(),
      pagePath: z.string().nullable(),
      outcome: z.enum(['page', 'file', 'ignored', 'unmapped', 'invalid']),
      rule: z.string().nullable(),
      problem: z.string().nullable(),
    }),
  ),
  unmatched: z.number(),
  duplicates: z.array(z.object({ pagePath: z.string(), documents: z.array(z.string()) })),
  coverage: z.array(ruleCoverageRow),
});

export const probeSchema = z.object({
  site: z.string(),
  /** The revision of the site's settings now, for `sources.add`; null: this server cannot change them. */
  revision: z.string().nullable(),
  source: z.string(),
  plugin: z.string(),
  /** Problems of the entry by field (`sources.<id>.owns`); with any, nothing was contacted. */
  fields: z.record(z.string(), z.string()),
  credentials: z.array(credential),
  connection: connection.nullable(),
  listing: listing.nullable(),
  layout: layout.nullable(),
  suggestions: z.object({
    owns: z.array(z.string()),
    overlaps: z.array(z.object({ source: z.string(), path: z.string() })),
  }),
  checkedAt: z.string(),
});

export type ProbeInput = z.output<typeof probeInput>;
export type ProbeAnswer = z.output<typeof probeSchema>;
