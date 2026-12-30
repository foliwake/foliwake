// Run as a child process (detail-removal-large.test.js), so that the limit of its memory is its own:
//   node --max-old-space-size=<MB> detail-removal-measure.mjs <configuration file>
// Prints the report of the first site, with the highest memory of the process.
import { reportSite } from '../../dist/operations/detail-removal/site-report.js';
import { readProjectReadOnly } from '../../dist/sites/read-only-project.js';

const project = await readProjectReadOnly(process.argv[2]);
const [site] = project.sites.values();
const before = process.resourceUsage().maxRSS;
const report = await reportSite(site);
const megabytes = (kilobytes) => Math.round(kilobytes / 1024);
const peak = process.resourceUsage().maxRSS;
console.log(JSON.stringify({ report, startMB: megabytes(before), peakMB: megabytes(peak) }));
