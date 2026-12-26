// `asset import --apply`: one picture after the other, its bytes and then its item. It keeps no record of its own. The
// plan holds the id each item will have, and an item of that id exists only when this plan's request made it, so what
// is done is read from the catalog: a run that was stopped anywhere is simply run again, and a finished one does
// nothing.
//
// A request id is taken for 24 hours after the plan was made. After that a row that was not made is not made by this
// plan any more; those that were are still found by their ids, and a new plan names them as already there.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { timeOfRequestId } from '../catalog/index.js';
import type { Inventory } from './inventory.js';
import { sha256Of } from './manifests.js';
import { ImportError, type ImportRow, type Plan, requireApplicable } from './plan.js';
import { type ImportServer, type NamedNow, ServerRefusal } from './server.js';

/** `made`: by this run; `there`: by an earlier run, or before the plan. */
export type RowOutcome = { to: string; outcome: 'made' | 'there' } | { to: string; outcome: 'skipped'; why: string };

export interface ApplyOptions {
  onRow?(outcome: RowOutcome, done: number, of: number): void;
  now?(): number;
}

const REQUEST_LIVES_MS = 24 * 60 * 60 * 1000;

const EXPIRED = 'the plan is more than 24 hours old, and the server takes its requests no longer; make a new plan';

/** Refuses a site that was published since the plan: its pages are no longer what the plan compared. */
async function requireLive(plan: Plan, server: ImportServer, state: string): Promise<void> {
  if ((await server.release('live')) === plan.live) return;
  throw new ImportError(`The live site was published since the plan was made. ${state}. Make a new plan.`);
}

/** Refuses a folder or a site that is not the plan's any more. */
async function requireSame(plan: Plan, inventory: Inventory, server: ImportServer): Promise<void> {
  if (server.origin !== plan.server || server.site !== plan.site) {
    throw new ImportError(`The plan is for the site ${plan.site} on ${plan.server}.`);
  }
  if (inventory.digest !== plan.content.digest) {
    const what = 'its pages, their mappings, the art manifests or the pictures changed';
    throw new ImportError(`${inventory.root} is not what the plan was made from: ${what}. Make a new plan.`);
  }
  await requireLive(plan, server, 'Nothing was done');
}

/** The bytes of the row, read once more: they are sent only when they are the plan's. */
async function plannedBytes(folder: string, { file, sha256 }: ImportRow): Promise<Buffer> {
  const bytes = await readFile(path.join(folder, ...file.split('/')));
  if (sha256Of(bytes) === sha256) return bytes;
  throw new ServerRefusal('row', 'PICTURE_CHANGED', `${file} changed since the plan was made`);
}

/** Makes the item of a row; returns why it is not made, or null. */
async function make(server: ImportServer, folder: string, row: ImportRow, request: string): Promise<string | null> {
  const { to, item, sha256, bytes, ext } = row;
  const file = { sha256, bytes, ext };
  await server.upload(file, await plannedBytes(folder, row));
  const change = await server.create({ request, path: to, file });
  // The same picture at the same path is answered as unchanged, whoever put it there.
  return change.item.id === item ? null : takenBy(to, change.item.id);
}

const takenBy = (to: string, item: string) => `"${to}" is taken by another item now (${item})`;

interface RowNow {
  /** The item the plan names, when it exists. */
  own: NamedNow['item'];
  /** What the row's path means now. */
  atPath: NamedNow['item'];
}

async function rowsNow(server: ImportServer, rows: readonly ImportRow[]): Promise<RowNow[]> {
  const own = await server.resolve(rows.map(({ item }) => `~${item}`));
  const atPath = await server.resolve(rows.map(({ to }) => to));
  return rows.map((_row, at) => ({ own: own[at]!.item, atPath: atPath[at]!.item }));
}

function skippedWhy(row: ImportRow, { atPath }: RowNow, now: number): string | null {
  if (atPath !== null) return takenBy(row.to, atPath.id);
  if (row.request === null) return `the item the plan found there (${row.item}) is gone`;
  return now - Date.parse(timeOfRequestId(row.request)!) > REQUEST_LIVES_MS ? EXPIRED : null;
}

async function applyRow(
  server: ImportServer,
  folder: string,
  row: ImportRow,
  found: RowNow,
  now: number,
): Promise<RowOutcome> {
  const { to, request } = row;
  // Also when a person moved or edited it since, or another run made it just now: the plan's work on it is done.
  if (found.own !== null || found.atPath?.id === row.item) return { to, outcome: 'there' };
  const skipped = (why: string): RowOutcome => ({ to, outcome: 'skipped', why });
  const why = skippedWhy(row, found, now);
  if (why !== null) return skipped(why);
  try {
    const refused = await make(server, folder, row, request!);
    return refused === null ? { to, outcome: 'made' } : skipped(refused);
  } catch (error) {
    if (error instanceof ServerRefusal && error.about === 'row') return skipped(`${error.message} (${error.code})`);
    throw error;
  }
}

export async function applyPlan(
  server: ImportServer,
  plan: Plan,
  inventory: Inventory,
  { onRow, now = Date.now }: ApplyOptions = {},
): Promise<RowOutcome[]> {
  requireApplicable(plan);
  await requireSame(plan, inventory, server);
  const found = await rowsNow(server, plan.rows);
  const outcomes: RowOutcome[] = [];
  for (const [at, row] of plan.rows.entries()) {
    await requireLive(plan, server, `The import is not finished: ${at} of ${plan.rows.length} rows are done`);
    const outcome = await applyRow(server, inventory.root, row, found[at]!, now());
    outcomes.push(outcome);
    onRow?.(outcome, at + 1, plan.rows.length);
  }
  await requireLive(plan, server, 'The import is not finished, although every row was tried');
  return outcomes;
}
