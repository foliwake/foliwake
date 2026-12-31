import { z } from 'zod';
import type { RollbackChanges } from '../../operations/rollback-changes.js';
import { readReleaseRedirects } from '../../redirects/object.js';
import type { Store } from '../../store/types.js';
import type { Scrub } from '../scrub.js';
import { type Paging, totals, windowOf } from './page.js';
import { changeSchema, differences, openPath, showChange } from './rows.js';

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
  const { current, target, live, to, facts } = plan;
  const changes = current.redirects?.digest !== target.redirects?.digest;
  const open = (path: string) => facts.every((side) => openPath(side, path));
  const pages = plan.pages.map((page) => {
    if (open(page.path) && (!page.livePath || open(page.livePath))) return page;
    return { ...page, id: '<hidden>', path: '<hidden>', livePath: null, title: null };
  });
  if (!current.redirects && !target.redirects && !input.cursor) return { pages };
  // A damaged current table must not prevent restoring a healthy release.
  const read = async (release: typeof current) => {
    if (!allowed) return null;
    try {
      return (await readReleaseRedirects(store, '', release))?.rules ?? new Map();
    } catch {
      return null;
    }
  };
  const before = await read(current);
  const after = await read(target);
  const complete = !!before && !!after;
  const items = before && after ? differences(before, after) : [];
  const pin = ['rollback', input.site, live, to, complete];
  const { page, ...counts } = windowOf(items, input, pin);
  const rows = page.map((change) => showChange(change, facts, scrub));
  return { pages, redirects: { changes, complete, rows, ...counts } };
}
