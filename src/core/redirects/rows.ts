import { z } from 'zod';
import { isOpenPath } from '@foliwake/release-formats/access';
import { parts } from '@foliwake/release-formats/redirects';
import type { StoredRule } from '@foliwake/release-formats/redirect-object';
import type { CodeFacts } from '../../operations/release-diff/code-facts.js';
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

export function openPath({ access }: CodeFacts, path: string) {
  return !access || isOpenPath(access.config, path);
}

export function visible(facts: CodeFacts, rule: StoredRule) {
  const { source, destination } = rule;
  return (
    openPath(facts, source) &&
    openPath(facts, source.replace(/\/$/, '') || '/') &&
    (!destination || openPath(facts, parts(destination).path))
  );
}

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

export function showChange(row: Difference, facts: CodeFacts[], scrub: Scrub) {
  // A replacement can disclose a closed address through the other half of the comparison.
  const hidden = (rule: StoredRule | undefined) => rule && facts.some((side) => !visible(side, rule));
  const withheld = !!(hidden(row.before) || hidden(row.after));
  return {
    change: row.change,
    withheld,
    ...(row.before && !withheld ? { before: rowOf(row.before, scrub) } : {}),
    ...(row.after && !withheld ? { after: rowOf(row.after, scrub) } : {}),
  };
}
