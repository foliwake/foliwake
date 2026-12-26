// `asset import --plan`: the inventory of the folder set against the site as it is now. Reads only.
import { itemOfCreate, newRequestId, requestTime } from '../catalog/index.js';
import type { PlannedFile } from '../core/media/schemas.js';
import type { SourceConfig } from '../sources/config.js';
import { readBaseline } from './baseline.js';
import type { Inventory, Picture } from './inventory.js';
import { type ImportRow, PLAN_SCHEMA, type Plan, type Problem, sealed } from './plan.js';
import type { ImportServer } from './server.js';

/** The row of a picture by what the server says a create would meet; or why there is none. */
function rowOf(site: string, made: Date, picture: Picture, planned: PlannedFile): ImportRow | Problem {
  const { to, file } = picture;
  switch (planned.outcome) {
    case 'refused': {
      const { code, message } = planned.problem!;
      return { code: 'PICTURE_REFUSED', message: `${file}: ${message} (${code})` };
    }
    case 'taken':
      return { code: 'PATH_TAKEN', message: `"${to}" names another picture in the media catalog.` };
    case 'unchanged':
      return { ...picture, request: null, item: planned.item!.id };
    default: {
      const request = newRequestId(requestTime(made));
      return { ...picture, request, item: itemOfCreate(site, request) };
    }
  }
}

/** Names that show the same bytes: pictures of the plan, and the item the server named beside each. */
function sameBytes(pictures: readonly Picture[], planned: readonly PlannedFile[]): string[][] {
  const names = new Map<string, Set<string>>();
  pictures.forEach(({ sha256, to }, at) => {
    const { outcome, item } = planned[at]!;
    const twin = outcome === 'duplicate' ? [item?.path ?? 'an item you may not read'] : [];
    names.set(sha256, new Set([...(names.get(sha256) ?? []), to, ...twin]));
  });
  return [...names.values()].filter(({ size }) => size > 1).map((same) => [...same].sort());
}

export async function makePlan(
  server: ImportServer,
  source: SourceConfig,
  inventory: Inventory,
  made = new Date(),
): Promise<Plan> {
  const { pictures, uses, manifests, digest, root, authoring } = inventory;
  const files = pictures.map(({ to, sha256, bytes, ext }) => ({ path: to, file: { sha256, bytes, ext } }));
  const planned = await server.planned(files);
  const answers = pictures.map((picture, at) => rowOf(server.site, made, picture, planned[at]!));
  const { live, preview, revision, pages, problems } = await readBaseline(server, source, inventory);
  return sealed({
    schema: PLAN_SCHEMA,
    made: made.toISOString(),
    server: server.origin,
    site: server.site,
    live,
    preview,
    content: { source: source.id, folder: root, revision, authoring, ...manifests, digest },
    pages,
    files: inventory.pages.map(({ source: file, sha256, rewritten }) => ({ source: file, sha256, rewritten })),
    rows: answers.filter((answer): answer is ImportRow => 'item' in answer),
    uses,
    blocked: [...inventory.problems, ...answers.filter((answer): answer is Problem => 'code' in answer), ...problems],
    report: {
      unused: inventory.unused,
      sameBytes: sameBytes(pictures, planned),
      otherFiles: inventory.otherFiles,
    },
  });
}
