// Run as a child process (detail-removal-large.test.js), so that the limit of its memory is its own:
//   node --max-old-space-size=<MB> detail-removal-measure.mjs <configuration file> [apply]
// Prints the report of the first site, with the highest memory of the process; with `apply` it then removes the lists,
// and also prints the result, how long that took, and when the first and the last batch were written.
import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';
import { inspectSite } from '../../dist/operations/detail-removal/site-report.js';
import { readProjectReadOnly } from '../../dist/sites/read-only-project.js';

const project = await readProjectReadOnly(process.argv[2]);
const [site] = project.sites.values();
const before = process.resourceUsage().maxRSS;
const { report, candidates } = await inspectSite(site);
const started = performance.now();
const isApplied = process.argv[3] === 'apply';
let firstBatchAt = null;
let lastBatchAt = null;
function onCommit(name, when) {
  if (name !== 'batch') return;
  if (when === 'before') firstBatchAt ??= Date.now();
  else lastBatchAt = Date.now();
}
const cleaning = isApplied ? await cleanSite({ site, shown: report, candidates, by: 'operator:test', onCommit }) : null;
const cleaningMs = Math.round(performance.now() - started);
const megabytes = (kilobytes) => Math.round(kilobytes / 1024);
const peak = process.resourceUsage().maxRSS;
console.log(
  JSON.stringify({
    report,
    cleaning,
    cleaningMs,
    firstBatchAt,
    lastBatchAt,
    startMB: megabytes(before),
    peakMB: megabytes(peak),
  }),
);
