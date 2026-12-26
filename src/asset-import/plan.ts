// The plan of the migration tool `foliwake asset import`: one JSON file, written once. It holds the request id of every
// item to create, and so the id the server will give it, before a first request is sent: a stopped run needs no record
// of its own to know which items are its work.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

import { crockford } from '../catalog/index.js';

export const PLAN_SCHEMA = 'foliwake-asset-import/1';

/** One picture some page names, and the item it becomes; `to` is the item's path. */
export interface ImportRow {
  to: string;
  key: string;
  variant: string;
  /** The picture, below the pages folder. */
  file: string;
  sha256: string;
  bytes: number;
  ext: string;
  item: string;
  /** The request that creates the item; null: it was at the path already, with these bytes. */
  request: string | null;
}

/** One page file with art keys. */
export interface PageFile {
  source: string;
  sha256: string;
  /** The SHA-256 of the file once it is rewritten. */
  rewritten: string;
  /** Its keys → the paths of their items: a key is one picture on a page, by the page's country. */
  names: Record<string, string>;
}

export interface Plan {
  schema: typeof PLAN_SCHEMA;
  made: string;
  server: string;
  site: string;
  source: string;
  folder: string;
  library: string | null;
  manifests: [string | null, string | null];
  /** The dialect of pages that name none, by the site code. */
  authoring: string | null;
  rows: ImportRow[];
  pages: PageFile[];
  /** Why the plan cannot be used; empty: it can. */
  blocked: string[];
  /** Manifest entries no page names: `<key> (<variant>)`. */
  unused: string[];
  /** Paths that show the same bytes. */
  sameBytes: string[][];
}

/** What the tool refuses; the message says what to do. */
export class ImportError extends Error {}

export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The id of the item a create request makes, as the server derives it (docs/contracts/media-catalog.md §11). */
export function itemOfCreate(site: string, request: string): string {
  const digest = createHash('sha256').update(JSON.stringify(['catalog-item/1', site, request]));
  return `as_${crockford(digest.digest(), 20)}`;
}

export async function writePlan(file: string, plan: Plan): Promise<void> {
  await writeFile(file, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    throw new ImportError(`${file} exists. A plan is never changed: name a new file.`);
  });
}

/** The plan of a file, when nothing blocks it. */
export async function readPlan(file: string): Promise<Plan> {
  const plan = JSON.parse(await readFile(file, 'utf8')) as Plan;
  if (plan.schema !== PLAN_SCHEMA) throw new ImportError(`${file} is no plan of this tool.`);
  if (plan.blocked.length === 0) return plan;
  throw new ImportError(`This plan cannot be used:\n- ${plan.blocked.join('\n- ')}\nPut this right and plan again.`);
}
