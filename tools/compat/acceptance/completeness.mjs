// Whether a run is the acceptance of container-blocks §6.1 or a partial one (`--partial`). The acceptance
// compiles at least four sites from the manifest and the engine fixtures, sees every shape of block HTML that
// §6.1 names in both engines, and gets a code release from every site the manifest marks `"release": true`.
// Fixtures that are meant to fail stay supported: only the marked sites must build a release.
import { SHAPES } from './fields.mjs';

/** Gaiare lessons, the Gaiare lessons site, the showroom and the café (§6.1). */
export const REQUIRED_SITES = 4;

/** Each shape of §6.1 summed over the sites of a snapshot. */
export function shapeTotals(snapshot) {
  const totals = Object.fromEntries(SHAPES.map((shape) => [shape, 0]));
  for (const site of Object.values(snapshot.sites)) {
    for (const [shape, count] of Object.entries(site.seen ?? {})) totals[shape] = (totals[shape] ?? 0) + count;
  }
  return totals;
}

function siteProblems(sites) {
  const problems = [];
  const external = sites.filter((site) => !site.engine).length;
  if (external < REQUIRED_SITES) {
    problems.push(`${external} site(s) from the manifest; the acceptance needs at least ${REQUIRED_SITES}`);
  }
  if (!sites.some((site) => site.engine)) problems.push('the engine fixtures are left out ("engineFixtures": false)');
  return problems;
}

function snapshotProblems(side, snapshot, sites) {
  const problems = [];
  for (const [shape, count] of Object.entries(shapeTotals(snapshot))) {
    if (count === 0) problems.push(`${side}: no site has a ${shape}`);
  }
  for (const site of sites.filter((candidate) => candidate.release)) {
    const release = snapshot.sites[site.name]?.release;
    if (!release?.id) problems.push(`${side}: ${site.name} builds no code release: ${release?.problems.join('; ')}`);
  }
  return problems;
}

/** Why the run is not the full acceptance; empty when it is. */
export function completenessProblems({ sites, snapshots }) {
  const problems = siteProblems(sites);
  for (const [side, snapshot] of Object.entries(snapshots)) problems.push(...snapshotProblems(side, snapshot, sites));
  return problems;
}
