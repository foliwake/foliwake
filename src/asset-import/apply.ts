// `--apply`: one picture after the other, its bytes and then its item. What is done is read from the catalog: an item
// of a planned id exists only when the plan's own request made it. So a run that was stopped anywhere is run again,
// and a finished one does nothing. The server takes a request id for 24 hours; a new plan then finds what is there.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { timeOfRequestId } from '../catalog/index.js';
import { type ImportRow, type Plan, sha256Of } from './plan.js';
import { type ImportServer, type ItemNow, RowRefused } from './server.js';

const REQUEST_LIVES_MS = 24 * 60 * 60 * 1000;

/** Makes the item of a row, or says why not. */
async function make(server: ImportServer, folder: string, row: ImportRow, there: ItemNow): Promise<void> {
  const { to, file, item, request, sha256, bytes, ext } = row;
  if (there !== null) throw new RowRefused(`the path names another item (${there.id})`);
  if (request === null) throw new RowRefused('the item the plan found there is gone');
  if (Date.now() - Date.parse(timeOfRequestId(request)!) > REQUEST_LIVES_MS) {
    throw new RowRefused('the plan is more than 24 hours old; make a new one');
  }
  const content = await readFile(path.join(folder, ...file.split('/')));
  if (sha256Of(content) !== sha256) throw new RowRefused(`${file} changed since the plan`);
  await server.upload({ sha256, bytes, ext }, content);
  const change = await server.create({ request, path: to, file: { sha256, bytes, ext } });
  if (change.item.id !== item) throw new RowRefused(`the path names another item (${change.item.id})`);
}

/** Creates what is missing; answers how many of the rows are there now. */
export async function applyPlan(server: ImportServer, plan: Plan, say: (line: string) => void): Promise<number> {
  const { rows, folder } = plan;
  const own = await server.resolve(rows.map(({ item }) => `~${item}`));
  const atPath = await server.resolve(rows.map(({ to }) => to));
  let done = 0;
  for (const [at, row] of rows.entries()) {
    const isThere = own[at] !== null || atPath[at]?.id === row.item;
    const step = `[${at + 1}/${rows.length}]`;
    try {
      if (!isThere) await make(server, folder, row, atPath[at]!);
      say(`${step} ${isThere ? 'there  ' : 'created'} ${row.to}`);
      done += 1;
    } catch (error) {
      if (!(error instanceof RowRefused)) throw error;
      say(`${step} skipped ${row.to}: ${error.message}`);
    }
  }
  return done;
}

/** The rows whose path does not name the planned item, or whose item shows other bytes now. */
export async function rowsNotThere(server: ImportServer, { rows }: Plan): Promise<string[]> {
  const items = await server.resolve(rows.map(({ to }) => to));
  return rows.flatMap(({ to, item, sha256 }, at) => {
    const now = items[at] ?? null;
    if (now === null) return [`${to}: no such item`];
    if (now.id !== item) return [`${to}: another item (${now.id})`];
    return now.current.sha256 === sha256 ? [] : [`${to}: the item shows other bytes`];
  });
}
