// `asset import --verify`: the proof, and the only one. For every use of the plan, the item a page gets for the new name
// is the one the plan names, and it shows the bytes the old reference did: as the catalog answers now, or, for a
// preview of the rewritten pages, as each page of it was really built. Which variant a page had is in the plan's use
// and in the item it leads to (readPlan refuses a plan where the two differ).
import { ImportError, type ImportRow, type Plan, type UseRow, requireApplicable } from './plan.js';
import type { ImportServer, PageNow } from './server.js';

export interface Difference {
  page: string;
  occ: string;
  /** The picture the plan has there: `<key> (<variant>)`. */
  picture: string;
  why: string;
}

export interface Verdict {
  uses: number;
  differences: Difference[];
  /** The preview release that was compared; null: the catalog as it is now. */
  preview: string | null;
}

interface Shown {
  item: string;
  sha256: string;
}

function whyNot({ item, sha256 }: ImportRow, shown: Shown): string | null {
  if (shown.item !== item) return `it shows the item ${shown.item}, not ${item}`;
  if (shown.sha256 !== sha256) return `it shows other bytes of ${item} (${shown.sha256.slice(0, 12)}…)`;
  return null;
}

const nowhere = ({ to }: ImportRow) => `"${to}" names no item in the media catalog`;

async function catalogAnswers(server: ImportServer, plan: Plan): Promise<(use: UseRow) => string | null> {
  const named = await server.resolve(plan.rows.map(({ to }) => to));
  const answers = plan.rows.map((row, at): [string, string | null] => {
    const now = named[at]!.item;
    return [row.to, now === null ? nowhere(row) : whyNot(row, { item: now.id, sha256: now.current.sha256 })];
  });
  const byTarget = new Map(answers);
  return ({ to }) => byTarget.get(to)!;
}

function usedOn(page: PageNow | undefined, { occ }: UseRow, row: ImportRow): string | null {
  if (!page?.page) return 'the preview has no such page';
  const { uses } = page.page;
  if (uses === null) return 'the storage no longer has the record of what the page shows';
  const use = uses.find((each) => each.occ === occ);
  if (use === undefined) return 'the page names no item of the media catalog there';
  if (use.item === null || use.sha256 === null) return 'you may not read the item the page shows';
  return whyNot(row, { item: use.item, sha256: use.sha256 });
}

async function previewAnswers(server: ImportServer, plan: Plan) {
  const { release, pages } = await server.pages('preview', [...new Set(plan.uses.map(({ page }) => page))]);
  if (release === null) throw new ImportError('The site has no preview.');
  const byPath = new Map(pages.map((page) => [page.path, page]));
  const rows = new Map(plan.rows.map((row) => [row.to, row]));
  return { release, answer: (use: UseRow) => usedOn(byPath.get(use.page), use, rows.get(use.to)!) };
}

export async function verifyPlan(server: ImportServer, plan: Plan, { preview = false } = {}): Promise<Verdict> {
  requireApplicable(plan);
  if (server.origin !== plan.server || server.site !== plan.site) {
    throw new ImportError(`The plan is for the site ${plan.site} on ${plan.server}.`);
  }
  const { release, answer } = preview
    ? await previewAnswers(server, plan)
    : { release: null, answer: await catalogAnswers(server, plan) };
  const differences = plan.uses.flatMap((use) => {
    const why = answer(use);
    if (why === null) return [];
    return [{ page: use.page, occ: use.occ, picture: `${use.key} (${use.variant})`, why }];
  });
  return { uses: plan.uses.length, differences, preview: release };
}
