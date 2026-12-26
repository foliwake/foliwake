// `asset import --plan`: the inventory of the folder set against the site as it is now. Reads only.
import { itemOfCreate, newRequestId, requestTime } from '../catalog/index.js';
import type { Inventory, Picture } from './inventory.js';
import { type ImportRow, PLAN_SCHEMA, type PlanBody, type Problem, sealed } from './plan.js';
import type { CatalogRow, ImportServer, NamedNow } from './server.js';

/** Where the inventory was taken. */
export interface ContentPlace {
  source: string;
  commit: string | null;
  dirty: boolean;
}

/** SHA-256 → the paths that show it: the pictures of the plan and the items of the catalog. */
function pathsByBytes(pictures: readonly Picture[], items: readonly CatalogRow[]): Map<string, string[]> {
  const shown = new Map<string, Set<string>>();
  const add = (sha256: string, path: string) => shown.set(sha256, (shown.get(sha256) ?? new Set()).add(path));
  for (const { sha256, to } of pictures) add(sha256, to);
  for (const { current, path } of items) add(current.sha256, path);
  return new Map([...shown].map(([sha256, paths]) => [sha256, [...paths].sort()]));
}

/** The row of a picture whose path is free, or shows this very picture already; else why there is none. */
function rowOf(site: string, made: Date, picture: Picture, there: NamedNow['item'], hasTwin: boolean) {
  const { to, sha256, ext } = picture;
  if (there === null) {
    const request = newRequestId(requestTime(made));
    return { ...picture, request, item: itemOfCreate(site, request), allowDuplicate: hasTwin };
  }
  if (there.current.sha256 === sha256 && there.current.ext === ext) {
    return { ...picture, request: null, item: there.id, allowDuplicate: hasTwin };
  }
  return { code: 'PATH_TAKEN', message: `"${to}" names another picture in the media catalog (${there.id}).` };
}

/** The pages against live: what is imported has to be what the live site shows. */
async function liveProblems(server: ImportServer, { sourceDigests }: Inventory) {
  const { release, pages } = await server.pages('live', [...sourceDigests.keys()]);
  const differs = pages.filter(({ path, page }) => page !== null && page.sourceDigest !== sourceDigests.get(path));
  const problems: Problem[] = differs.map(({ path }) => ({
    code: 'PAGE_NOT_AS_LIVE',
    message: `${path} is not the page that is live. Publish it as it is here first, or check out what is live.`,
  }));
  return { live: release, problems, notLive: pages.filter(({ page }) => page === null).map(({ path }) => path) };
}

export async function makePlan(server: ImportServer, inventory: Inventory, place: ContentPlace, made = new Date()) {
  const { pictures, uses, manifests, pages, digest } = inventory;
  const named = await server.resolve(pictures.map(({ to }) => to));
  const byBytes = pathsByBytes(pictures, await server.items());
  const twins = (sha256: string) => byBytes.get(sha256)!;
  const answers = pictures.map((picture, at) =>
    rowOf(server.site, made, picture, named[at]!.item, twins(picture.sha256).length > 1),
  );
  const rows = answers.filter((answer): answer is ImportRow => 'item' in answer);
  const taken = answers.filter((answer): answer is Problem => 'code' in answer);
  const live = await liveProblems(server, inventory);
  const planned = new Set(pictures.map(({ sha256 }) => sha256));
  const body: PlanBody = {
    schema: PLAN_SCHEMA,
    made: made.toISOString(),
    server: server.origin,
    site: server.site,
    live: live.live,
    content: { ...place, folder: inventory.root, ...manifests, pages, digest },
    rows,
    uses,
    blocked: [...inventory.problems, ...taken, ...live.problems],
    report: {
      unused: inventory.unused,
      sameBytes: [...planned].map(twins).filter((paths) => paths.length > 1),
      otherFiles: inventory.otherFiles,
      notLive: live.notLive,
    },
  };
  return sealed(body);
}
