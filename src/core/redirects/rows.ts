import { z } from 'zod';
import type { StoredRule } from '@foliwake/release-formats/redirect-object';
import type { Visibility } from './access.js';
import { position, safePosition } from '../redirect-report.js';
import type { Scrub } from '../scrub.js';

export const matchSchema = z.object({ source: z.string(), at: position, pattern: z.string().optional() });
export const rowSchema = matchSchema.extend({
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

export function matchOf({ source, at }: StoredRule, scrub: Scrub) {
  return { source: scrub(source), at: safePosition(at, scrub) };
}

export function rowOf(rule: StoredRule, scrub: Scrub) {
  const destination = rule.destination && scrub(rule.destination);
  return { ...matchOf(rule, scrub), destination, status: rule.status, exactOnly: !!rule.exactOnly };
}

export type Rules = ReadonlyMap<string, StoredRule>;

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
      !!old.exactOnly === !!next.exactOnly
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
  const hidden = async (rule?: StoredRule) => !!rule && !(await access.visible(rule));
  const withheld = (await hidden(row.before)) || (await hidden(row.after));
  return {
    change: row.change,
    withheld,
    ...(row.before && !withheld ? { before: rowOf(row.before, scrub) } : {}),
    ...(row.after && !withheld ? { after: rowOf(row.after, scrub) } : {}),
  };
}
