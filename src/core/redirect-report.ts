import { z } from 'zod';
import type { RedirectReport } from '../publish/redirect-steps.js';
import type { Scrub } from './scrub.js';

/** One configured input: a CSV file, or a tab of a Sheet. */
export const table = z.object({
  source: z.string(),
  path: z.string(),
  tab: z.string().nullable(),
});

export const position = table.extend({ row: z.number() });

export const redirectReportSchema = z.object({
  accepted: z.boolean(),
  message: z.string().optional(),
  rows: z.number(),
  omitted: z.number(),
  errors: z.number(),
  notes: z.number(),
  examples: z.array(
    z.object({
      code: z.string(),
      at: position,
      column: z.string().nullable(),
      fix: z.string(),
      related: position.optional(),
    }),
  ),
});

export function safeTable({ source, path, tab }: z.output<typeof table>, scrub: Scrub) {
  return { source: scrub(source), path: scrub(path), tab: tab && scrub(tab) };
}

export function safePosition(at: z.output<typeof position>, scrub: Scrub) {
  return { ...safeTable(at, scrub), row: at.row };
}

/** Expose the cell to fix, never its contents. A failed reader may have included private text in its advice. */
export function safeProblem({ code, at, column, fix, related }: RedirectReport['examples'][number], scrub: Scrub) {
  return {
    code,
    at: safePosition(at, scrub),
    column,
    fix: scrub(fix),
    ...(related ? { related: safePosition(related, scrub) } : {}),
  };
}

export function safeReport(report: RedirectReport, scrub: Scrub) {
  const examples = report.examples.map((item) => safeProblem(item, scrub));
  return { ...report, examples, ...(report.message ? { message: scrub(report.message) } : {}) };
}
