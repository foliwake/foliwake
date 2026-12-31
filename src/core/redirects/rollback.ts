import { z } from 'zod';
import { readCodeFacts } from '../../operations/release-diff/code-facts.js';
import type { RollbackChanges } from '../../operations/rollback-changes.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import type { Store } from '../../store/types.js';
import type { Scrub } from '../scrub.js';
import { type Paging, totals, windowOf } from './page.js';
import { inspectRules } from './coverage.js';
import { visibility } from './access.js';
import { changeSchema, differences, showChange } from './rows.js';

export const rollbackRedirects = z.object({
  changes: z.boolean(),
  complete: z.boolean(),
  rows: z.array(changeSchema),
  ...totals,
});

export async function compareRollback(
  store: Store,
  plan: RollbackChanges,
  input: Paging & { site: string },
  scrub: Scrub,
  allowed: boolean,
) {
  const { current, target, live, to } = plan;
  const changedTable = current.redirects?.digest !== target.redirects?.digest;
  if (!current.redirects && !target.redirects && !input.cursor) return {};
  // The page comparison stands on its own. A damaged release must not block its own rollback.
  async function read() {
    if (!allowed) return null;
    try {
      const facts = [await readCodeFacts(store, current.code_release)];
      if (plan.code.changes) facts.push(await readCodeFacts(store, target.code_release));
      const before = await readReleaseRedirects(store, '', current);
      const after = await readReleaseRedirects(store, '', target);
      const access = visibility(facts);
      const old = await inspectRules(before?.rules, plan.beforeEntries, facts[0], access, scrub);
      const next = await inspectRules(after?.rules, plan.afterEntries, facts.at(-1)!, access, scrub);
      return { items: differences(old, next), access };
    } catch {
      return null;
    }
  }
  const comparison = await read();
  const complete = comparison !== null;
  const pin = ['rollback', input.site, live, to, complete];
  const { page, ...counts } = windowOf(comparison?.items ?? [], input, pin);
  const rows = [];
  if (comparison) {
    for (const change of page) rows.push(await showChange(change, comparison.access, scrub));
  }
  const changes = changedTable || counts.total > 0;
  return { redirects: { changes, complete, rows, ...counts } };
}
