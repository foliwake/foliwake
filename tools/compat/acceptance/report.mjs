// What the acceptance harness prints: what each site gave to compare, what was seen of the shapes §6.1 asks
// the run to cover, the excepted kit changes, and every difference the allowlist does not allow.

/** Failing differences printed in full; the rest are counted (all are in the JSON report). */
const PRINTED = 40;

function countRoots(fields) {
  return Object.values(fields ?? {}).reduce((total, roots) => total + roots.length, 0);
}

/** One line per site of the after snapshot: what it gave to compare. */
export function coverageLines(snapshot) {
  return Object.entries(snapshot.sites).map(([name, site]) => {
    const pages = Object.values(site.pages);
    const bodies = pages.filter((page) => page.body !== null).length;
    const diagnostics = pages.reduce((total, page) => total + page.diagnostics.length, 0) + site.diagnostics.length;
    const blocks = Object.keys(site.blocks.signatures).length;
    const release = site.release.id ?? `refused (${site.release.problems.length} problems)`;
    return (
      `  ${name}: ${pages.length} pages (${bodies} with a body), ${diagnostics} diagnostics, ${blocks} blocks, ` +
      `${countRoots(site.fields)} block roots read, release ${release}`
    );
  });
}

/** The shapes of 6.1 summed over every site; a shape no site has is reported as not covered. */
export function shapeTotals(snapshot) {
  const totals = {};
  for (const site of Object.values(snapshot.sites)) {
    for (const [shape, count] of Object.entries(site.seen ?? {})) totals[shape] = (totals[shape] ?? 0) + count;
  }
  return totals;
}

function shapeLines(totals) {
  return Object.entries(totals).map(([shape, count]) => `  ${count > 0 ? 'seen' : 'NOT COVERED'}: ${shape} (${count})`);
}

const show = (value) => JSON.stringify(value)?.slice(0, 400);

function describe(difference) {
  const code = difference.code ? ` ${difference.code}` : '';
  const lines = [`${difference.kind} ${difference.site} ${difference.key}${code}: ${difference.change}`];
  if ('value' in difference) lines.push(`      ${show(difference.value)}`);
  if ('before' in difference) lines.push(`      before: ${show(difference.before)}`);
  if ('after' in difference) lines.push(`      after:  ${show(difference.after)}`);
  return lines;
}

function differenceLines(title, differences) {
  if (differences.length === 0) return [];
  const shown = differences.slice(0, PRINTED).flatMap((difference) => describe(difference).map((line) => `  ${line}`));
  const rest = differences.length > PRINTED ? [`  … and ${differences.length - PRINTED} more`] : [];
  return [title, ...shown, ...rest];
}

/** The printed report of a run. */
export function reportLines({ before, after, result, unused, totals }) {
  const { allowed, failing, excepted } = result;
  return [
    `before: ${before.engine.root}`,
    `after:  ${after.engine.root}`,
    'sites (after):',
    ...coverageLines(after),
    'shapes of container-blocks 6.1 (after):',
    ...shapeLines(totals),
    `excepted (the kit's digest and the release ID): ${excepted.length}`,
    `allowed by the allowlist: ${allowed.length}`,
    ...allowed.map((difference) => `  ${difference.kind} ${difference.site} ${difference.key}: ${difference.reason}`),
    ...differenceLines(`DIFFERENCES not on the allowlist: ${failing.length}`, failing),
    ...unused.map((entry) => `UNUSED allowlist entry: ${JSON.stringify(entry)}`),
    failing.length === 0 && unused.length === 0 ? 'result: PASS' : 'result: FAIL',
  ];
}
