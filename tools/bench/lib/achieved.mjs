// The achieved workload of a finished build, from its final checkpoint's verified walk and its series. The
// build records it at its end; `measure` records it again, so a build killed between publishing the final
// checkpoint and completing run.json is completed before anything is measured.
import { updateManifest } from './manifest.mjs';
import { readLines } from './series.mjs';

/** The achieved workload; refuses a series that does not hold every operation before the checkpoint. */
export function achievedFrom(final, series) {
  const records = series.filter((record) => record.type === 'op' && record.index < final.index);
  if (records.length !== final.index) {
    throw new Error(`the series holds ${records.length} operation(s), the final checkpoint ${final.index}`);
  }
  const kinds = {};
  for (const record of records) kinds[record.kind] = (kinds[record.kind] ?? 0) + 1;
  const { live, store, databases } = final.walk;
  return {
    depth: live.depth,
    releasesByKind: live.kinds,
    operationsByKind: kinds,
    noOps: records.filter((record) => record.movedLive && record.depthAfter === record.depthBefore).length,
    pagesInHead: live.head.pages,
    mediaEver: live.mediaEver,
    storeObjects: store.objects,
    storeBytes: store.bytes,
    databases,
  };
}

/** Writes the achieved workload and the final snapshot's checksums into run.json. */
export async function completeManifest(ctx, final) {
  const achieved = achievedFrom(final, await readLines(ctx.files.series));
  await updateManifest(ctx.run.dir, (manifest) => {
    manifest.achieved = achieved;
    manifest.snapshot = { checkpoint: final.index, ...final.files };
  });
  return achieved;
}
