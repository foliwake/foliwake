import { z } from 'zod';
import { readCodeFacts } from '../../operations/release-diff/code-facts.js';
import type { RollbackChanges } from '../../operations/rollback-changes.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import type { Store } from '../../store/types.js';
import { fieldScrubberFor } from '../scrub.js';
import type { SitePrivateValues } from '../runtime.js';
import { visibleRows } from './list-cache.js';
import { totals } from './page.js';
import { coverageFor } from './coverage.js';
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
  privateValues: SitePrivateValues,
  allowed: boolean,
) {
  const { current, target } = plan;
  const scrub = fieldScrubberFor(privateValues);
  const changedTable = current.redirects?.digest !== target.redirects?.digest;
  const { entry, add } = visibleRows<z.output<typeof changeSchema>>();
  // The page comparison stands on its own. A damaged release must not block its own rollback.
  async function read() {
    if (!allowed) return null;
    try {
      const facts = [await readCodeFacts(store, current.code_release)];
      if (plan.code.changes) facts.push(await readCodeFacts(store, target.code_release));
      const before = await readReleaseRedirects(store, '', current);
      const after = await readReleaseRedirects(store, '', target);
      const access = visibility(facts);
      const inspect = coverageFor(access, privateValues);
      const old = await inspect(before?.rules, plan.beforeEntries, facts[0], current.content_release);
      const next = await inspect(after?.rules, plan.afterEntries, facts.at(-1)!, target.content_release);
      return { items: differences(old, next), access };
    } catch {
      return null;
    }
  }
  const comparison = await read();
  const complete = comparison !== null;
  if (comparison) {
    for (const change of comparison.items) {
      await comparison.access.pause();
      add(await showChange(change, comparison.access, scrub));
    }
  }
  const changes = changedTable || entry.rows.length > 0;
  return { ...entry, complete, changes };
}
