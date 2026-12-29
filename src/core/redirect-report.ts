import { z } from 'zod';
import type { RedirectReport } from '../publish/redirect-steps.js';
import type { Scrub } from './scrub.js';

const position = z.object({
  source: z.string(),
  path: z.string(),
  tab: z.string().nullable(),
  row: z.number(),
});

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

/** Expose the cell to fix, never its contents. A failed reader may have included private text in its advice. */
export function safeReport(report: RedirectReport, scrub: Scrub) {
  const location = ({ source, path, tab, row }: z.output<typeof position>) => ({
    source: scrub(source),
    path: scrub(path),
    tab: tab && scrub(tab),
    row,
  });
  const examples = report.examples.map(({ code, at, column, fix, related }) => ({
    code,
    at: location(at),
    column,
    fix: scrub(fix),
    ...(related ? { related: location(related) } : {}),
  }));
  return { ...report, examples, ...(report.message ? { message: scrub(report.message) } : {}) };
}
