import { z } from 'zod';
import { isPattern } from '@foliwake/release-formats/redirects';
import { type Inspected, coverage } from './coverage.js';
import type { Visibility } from './access.js';
import { position, safePosition } from '../redirect-report.js';
import type { Scrub } from '../scrub.js';

export const matchSchema = z.object({
  source: z.string(),
  at: position,
  pattern: z.string().optional(),
});
export const rowSchema = matchSchema.extend({
  coverage: coverage.optional(),
  destination: z.string().nullable(),
  status: z.number(),
  exactOnly: z.boolean(),
});
export const changeSchema = z.object({
  change: z.enum(['added', 'replaced', 'removed']),
  before: rowSchema.optional(),
  after: rowSchema.optional(),
  withheld: z.boolean(),
});

export function matchOf({ source, at, pattern }: Inspected, scrub: Scrub) {
  const origin = pattern ?? (isPattern(source) ? source : undefined);
  const row = { source: scrub(source), at: safePosition(at, scrub) };
  return origin ? { ...row, pattern: scrub(origin) } : row;
}

export function rowOf(rule: Inspected, scrub: Scrub) {
  const destination = rule.destination && scrub(rule.destination);
  const row = { ...matchOf(rule, scrub), destination, status: rule.status, exactOnly: !!rule.exactOnly };
  return rule.coverage ? { ...row, coverage: rule.coverage } : row;
}

export type Rules = ReadonlyMap<string, Inspected>;

export function differences(before: Rules, after: Rules) {
  const sources = new Set([...before.keys(), ...after.keys()]);
  const changes = [];
  for (const source of [...sources].sort()) {
    const old = before.get(source);
    const next = after.get(source);
    if (
      old &&
      next &&
      old.destination === next.destination &&
      old.status === next.status &&
      !!old.exactOnly === !!next.exactOnly &&
      JSON.stringify(old.coverage) === JSON.stringify(next.coverage)
    )
      continue;
    const change = !old ? ('added' as const) : !next ? ('removed' as const) : ('replaced' as const);
    changes.push({ change, before: old, after: next });
  }
  return changes;
}

export type Difference = ReturnType<typeof differences>[number];

export async function showChange(row: Difference, access: Visibility, scrub: Scrub) {
  // A replacement can disclose a closed address through the other half of the comparison.
  const hidden = async (rule?: Inspected) => !!rule && !(await access.visible(rule));
  const withheld = (await hidden(row.before)) || (await hidden(row.after));
  return {
    change: row.change,
    withheld,
    ...(row.before && !withheld ? { before: rowOf(row.before, scrub) } : {}),
    ...(row.after && !withheld ? { after: rowOf(row.after, scrub) } : {}),
  };
}
