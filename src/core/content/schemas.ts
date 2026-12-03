// The contracts of `content.validate` and `content.changes`.
//
// What the fields can hold: file names that never climb out of the site's code
// (src/core/content/page-files.ts), and page IDs and URL
// paths as the pages declare them: these say which page is meant. States and counts are
// written by the engine. Free text from page checks is scrubbed in the helpers, any
// absolute path included, so a page path in a diagnostic's message reads `<path>`.
import { z } from 'zod';

/** The files on disk are the runtime's; they never travel with a request. */
const workspace = z.strictObject({ kind: z.literal('workspace') });

export const validateInput = z.strictObject({ site: z.string().min(1), input: workspace });

export const diagnosticSchema = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  file: z.string(),
  line: z.number(),
  column: z.number(),
  component: z.string().nullable(),
  field: z.string().nullable(),
  message: z.string(),
  fix: z.string().nullable(),
});

export const validationSchema = z.object({
  pages: z.number(),
  errors: z.number(),
  warnings: z.number(),
  /** New page IDs are provisional here: the published pages were not consulted. */
  provisional: z.boolean(),
  diagnostics: z.array(diagnosticSchema),
});

export const changesInput = z.strictObject({
  site: z.string().min(1),
  input: workspace,
  /** Leave out the pages that match live. The counts always cover every page. */
  changedOnly: z.boolean().optional(),
});

const pageChange = z.object({
  id: z.string().nullable(),
  path: z.string().nullable(),
  file: z.string().nullable(),
  state: z.enum(['invalid', 'new', 'path changed', 'changed', 'unchanged', 'live only']),
  detail: z.string(),
});

export const changesSchema = z.object({
  live: z.object({ generation: z.number(), site_release: z.string(), operation: z.string(), committed_at: z.string() }).nullable(),
  pages: z.array(pageChange),
  counts: z.object({ changed: z.number(), new: z.number(), invalid: z.number(), liveOnly: z.number() }),
  provisional: z.boolean(),
});

export type Validation = z.output<typeof validationSchema>;
export type Changes = z.output<typeof changesSchema>;
export type PageChange = z.output<typeof pageChange>;
