// The plan of `foliwake asset import` (docs/contracts/media-catalog.md §13): one JSON file, written once and never
// changed. It holds the request id of every item to create, and so the id of the item (src/catalog/request-item.ts),
// before a first request is sent: a stopped run needs no record of its own to know which items are its work.
import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';

import { isItemIdOf, isPath, itemOfCreate, timeOfRequestId } from '../catalog/index.js';
import { type Digest, digestRecord } from '../shared/canonical.js';

export const PLAN_SCHEMA = 'foliwake-asset-import/1';

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const itemId = z.string().refine((id) => isItemIdOf('site', id));
const itemPath = z.string().refine(isPath);
const requestId = z.string().refine((id) => timeOfRequestId(id) !== null);
const inputFile = z.strictObject({ file: z.string(), sha256 });

/** One picture and the item it becomes or already is; `to` names the row. */
const importRow = z.strictObject({
  to: itemPath,
  key: z.string(),
  variant: z.string(),
  /** The picture, below the content folder. */
  file: z.string(),
  sha256,
  bytes: z.number().int().min(1),
  ext: z.string(),
  item: itemId,
  /** The request that creates the item; null: it was in the catalog when the plan was made. */
  request: requestId.nullable(),
});

/** One place of a page that names a picture. */
const useRow = z.strictObject({
  page: z.string(),
  source: z.string(),
  occ: z.string(),
  key: z.string(),
  /** The variant the engine shows on this page. */
  variant: z.string(),
  to: itemPath,
});

/** A page of the source as live has it: what the rewritten page has to be again. */
const pageRow = z.strictObject({ id: z.string(), path: z.string(), body: digest });

/** A page file of the folder: as planned, and with its art keys written as names (rewrite.ts). */
const fileRow = z.strictObject({
  source: z.string(),
  sha256,
  /** Null for a page without keys, or with one that cannot be rewritten to the character. */
  rewritten: sha256.nullable(),
});

const problem = z.strictObject({ code: z.string(), message: z.string() });

const planBody = z.strictObject({
  schema: z.literal(PLAN_SCHEMA),
  made: z.string(),
  server: z.string(),
  site: z.string(),
  /** The site release that was live, and the preview it was compared with; null: none. */
  live: z.string().nullable(),
  preview: z.string().nullable(),
  content: z.strictObject({
    source: z.string(),
    folder: z.string(),
    /** The commit the preview was made from, and the folder holds; null for a source without commits. */
    revision: z.string().nullable(),
    /** The dialect of pages that name none, by the site code the plan was made with. */
    authoring: z.string().nullable(),
    manifest: inputFile.nullable(),
    library: inputFile.nullable(),
    /** Over the pages, the manifests, the pictures and every use as resolved (inventory.ts). */
    digest,
  }),
  /** Every page of the source in that preview, art keys or not. */
  pages: z.array(pageRow),
  files: z.array(fileRow),
  rows: z.array(importRow),
  uses: z.array(useRow),
  /** Why the plan cannot be applied; empty: it can. */
  blocked: z.array(problem),
  report: z.strictObject({
    /** Entries no page uses: `<key> (<variant>)`. They are not imported. */
    unused: z.array(z.string()),
    /** Paths, planned or already in the catalog, that show the same bytes. */
    sameBytes: z.array(z.array(z.string())),
    /** Recordings and data files the pages link: this import takes pictures only. */
    otherFiles: z.array(z.string()),
  }),
});

const planFile = planBody.extend({ digest });

export type ImportRow = z.infer<typeof importRow>;
export type UseRow = z.infer<typeof useRow>;
export type Problem = z.infer<typeof problem>;
export type PlanBody = z.infer<typeof planBody>;
export type Plan = z.infer<typeof planFile>;

/** A plan or folder the command cannot work with; the message says what to do. */
export class ImportError extends Error {}

export const sealed = (body: PlanBody): Plan => ({ ...body, digest: digestRecord(body) as Digest });

/** Writes a new file; a plan is never written over. */
export async function writePlan(file: string, plan: Plan): Promise<void> {
  await writeFile(file, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    throw new ImportError(`${file} exists. A plan is never changed: name a new file.`);
  });
}

/** Whether every row makes the item it names, and every use shows the picture of its row. */
function isConsistent({ site, rows, uses }: Plan): boolean {
  const byTarget = new Map(rows.map((row) => [row.to, row]));
  const makesItsItem = ({ request, item }: ImportRow) => request === null || itemOfCreate(site, request) === item;
  const showsItsRow = ({ to, key, variant }: UseRow) => {
    const row = byTarget.get(to);
    return row !== undefined && row.key === key && row.variant === variant;
  };
  return byTarget.size === rows.length && rows.every(makesItsItem) && uses.every(showsItsRow);
}

export async function readPlan(file: string): Promise<Plan> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    throw new ImportError(`${file} cannot be read (${error.code ?? error.message}).`);
  });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ImportError(`${file} is no plan of \`asset import\`: it is not valid JSON.`);
  }
  const parsed = planFile.safeParse(raw);
  if (!parsed.success) throw new ImportError(`${file} is no plan of \`asset import\` that this version reads.`);
  const { digest: written, ...body } = parsed.data;
  if (sealed(body).digest !== written) {
    throw new ImportError(`${file} was changed after it was made. Make a new plan.`);
  }
  if (!isConsistent(parsed.data) && body.blocked.length === 0) {
    throw new ImportError(`${file} contradicts itself. Make a new plan.`);
  }
  return parsed.data;
}

/** The plan, when nothing blocks it. */
export function requireApplicable(plan: Plan): void {
  if (plan.blocked.length === 0) return;
  const reasons = plan.blocked.map(({ message }) => `- ${message}`).join('\n');
  throw new ImportError(`This plan cannot be used:\n${reasons}\nPut this right, then make a new plan.`);
}
