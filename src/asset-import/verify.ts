// `asset import --verify`: the proof, and the only one. For every use of the plan, the item a page gets for the new
// name is the one the plan names, and it shows the bytes the old reference did, as the catalog is now. For a preview
// of the rewritten pages it is asked of what they were built from, and before that every page of the source, art keys
// or not, has to be the very HTML that was live: the same picture in the same place gives the same bytes, since a
// variant's address is the hash of its content.
import { ImportError, type ImportRow, type Plan, type UseRow, requireApplicable } from './plan.js';
import type { ImportServer, NamedNow, PageNow } from './server.js';

export interface Difference {
  page: string;
  /** The use that differs, and the picture the plan has there, `<key> (<variant>)`; null: the page itself. */
  use: { occ: string; picture: string } | null;
  why: string;
}

export interface Verdict {
  pages: number;
  uses: number;
  differences: Difference[];
  /** The preview release that was compared; null: the catalog as it is now. */
  preview: string | null;
}

const pageDiffers = (page: string, why: string): Difference => ({ page, use: null, why });

function usesThatDiffer({ uses }: Plan, answer: (use: UseRow) => string | null): Difference[] {
  return uses.flatMap((use) => {
    const why = answer(use);
    if (why === null) return [];
    return [{ page: use.page, use: { occ: use.occ, picture: `${use.key} (${use.variant})` }, why }];
  });
}

function whyNot({ item, sha256 }: ImportRow, shown: { item: string; sha256: string }): string | null {
  if (shown.item !== item) return `it shows the item ${shown.item}, not ${item}`;
  if (shown.sha256 !== sha256) return `it shows other bytes of ${item} (${shown.sha256.slice(0, 12)}…)`;
  return null;
}

const READINGS = 6;

/** What an item is at a reading: a change of an item is another revision. */
const stateOf = (named: readonly NamedNow[]) => JSON.stringify(named.map(({ item }) => item && [item.id, item.rev]));

/**
 * What the names mean at one state of the catalog. Many names take several questions, between which people may change
 * items; two readings in a row that agree on every revision were both true at the moment between them.
 */
async function oneState(server: ImportServer, names: readonly string[]): Promise<NamedNow[]> {
  let last = await server.resolve(names);
  for (let reading = 2; reading <= READINGS; reading += 1) {
    const now = await server.resolve(names);
    if (stateOf(now) === stateOf(last)) return now;
    last = now;
  }
  throw new ImportError('The media catalog kept changing while it was read. Run this again when nobody edits it.');
}

async function catalogDifferences(server: ImportServer, plan: Plan): Promise<Difference[]> {
  const targets = plan.rows.map(({ to }) => to);
  const named = await oneState(server, targets);
  const byTarget = new Map(
    plan.rows.map((row, at): [string, string | null] => {
      const now = named[at]!.item;
      if (now === null) return [row.to, `"${row.to}" names no item in the media catalog`];
      return [row.to, whyNot(row, { item: now.id, sha256: now.current.sha256 })];
    }),
  );
  return usesThatDiffer(plan, ({ to }) => byTarget.get(to)!);
}

/** The pages that are not what was live. */
function pagesThatDiffer(plan: Plan, now: readonly PageNow[]): Difference[] {
  const byId = new Map(now.map((page) => [page.id, page]));
  const known = new Set(plan.pages.map(({ id }) => id));
  const old = plan.pages.flatMap(({ id, path, body }) => {
    const page = byId.get(id);
    if (page === undefined) return [pageDiffers(path, 'the preview has no such page')];
    if (page.path !== path) return [pageDiffers(path, `it is at ${page.path} in the preview`)];
    return page.body === body ? [] : [pageDiffers(path, 'its HTML is not what was live')];
  });
  const added = now.filter(({ id }) => !known.has(id)).map(({ path }) => pageDiffers(path, 'the page is new'));
  return [...old, ...added];
}

function usedOn(page: PageNow | undefined, { occ }: UseRow, row: ImportRow): string | null {
  if (page === undefined) return 'the preview has no such page';
  if (page.uses === null) return 'the storage no longer has the record of what the page shows';
  const use = page.uses.find((each) => each.occ === occ);
  if (use === undefined) return 'the page names no item of the media catalog there';
  if (use.item === null || use.sha256 === null) return 'you may not read the item the page shows';
  return whyNot(row, { item: use.item, sha256: use.sha256 });
}

export async function verifyPlan(server: ImportServer, plan: Plan, { preview = false } = {}): Promise<Verdict> {
  requireApplicable(plan);
  if (server.origin !== plan.server || server.site !== plan.site) {
    throw new ImportError(`The plan is for the site ${plan.site} on ${plan.server}.`);
  }
  const checked = { uses: plan.uses.length, pages: plan.pages.length };
  if (!preview) return { ...checked, differences: await catalogDifferences(server, plan), preview: null };
  const { release, pages } = await server.pages('preview', plan.content.source);
  if (release === null) throw new ImportError('The site has no preview.');
  const byPath = new Map(pages.map((page) => [page.path, page]));
  const rows = new Map(plan.rows.map((row) => [row.to, row]));
  const uses = usesThatDiffer(plan, (use) => usedOn(byPath.get(use.page), use, rows.get(use.to)!));
  return { ...checked, differences: [...pagesThatDiffer(plan, pages), ...uses], preview: release };
}
