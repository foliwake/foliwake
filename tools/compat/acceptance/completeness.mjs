// Whether a run is the acceptance of container-blocks §6.1 or a partial one (`--partial`). The acceptance
// compiles at least four sites from the manifest and the engine fixtures, every listed site in both engines,
// sees every shape of block HTML that §6.1 names in both, gets a code release from every site the manifest marks
// `"release": true`, and finds the diagnostics an acceptance fixture expects (its expected.json). Fixtures that
// are meant to fail stay supported: only the marked sites must build a release.
import { SHAPES } from './fields.mjs';

/** The four real sites §6.1 lists; the manifest names their local copies (repeated targets are refused). */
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

/** The diagnostic codes of a compiled page, sorted; null when the page is missing. */
function codesOf(site, source) {
  const page = site?.pages[source];
  return page === undefined ? null : page.diagnostics.map((diagnostic) => diagnostic.code).sort();
}

function expectedProblems(side, snapshot, site) {
  const problems = [];
  for (const [source, codes] of Object.entries(site.expected ?? {})) {
    const found = codesOf(snapshot.sites[site.name], source);
    if (JSON.stringify(found) !== JSON.stringify([...codes].sort())) {
      problems.push(
        `${side}: ${site.name} ${source} has diagnostics ${JSON.stringify(found)}, expected ${JSON.stringify(codes)}`,
      );
    }
  }
  return problems;
}

function snapshotProblems(side, snapshot, sites) {
  const problems = [];
  for (const site of sites) {
    if (!Object.hasOwn(snapshot.sites, site.name)) problems.push(`${side}: ${site.name} was not compiled`);
    else problems.push(...expectedProblems(side, snapshot, site));
  }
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
