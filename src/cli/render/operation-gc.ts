// The report of `foliwake operation gc` as text (src/operations/detail-removal/site-report.ts).
import type { Blocker, Group, KeptReason } from '../../operations/detail-removal/rule.js';
import type { Amount, SiteDetailReport } from '../../operations/detail-removal/site-report.js';

export const NOT_REMOVED_YET = 'Removing them is not there yet: this command only shows what could go.';

const megabytes = (bytes: number): string => `${(bytes / 1024 ** 2).toFixed(1)} MB`;

const amountText = ({ operations, bytes }: Amount, one: string, many: string): string =>
  `${operations} ${operations === 1 ? one : many} (${megabytes(bytes)})`;

const GROUPS: ReadonlyArray<[Group, string, string]> = [
  ['previews', 'preview', 'previews'],
  ['publications', 'publication', 'publications'],
  ['syncs', 'sync', 'syncs'],
];

const keptTexts = (keepDays: number): ReadonlyArray<[KeptReason, string]> => [
  ['unclear', 'not finished, or in a state this version does not know'],
  ['young', `younger than ${keepDays} days`],
  ['refresh', 'a cache refresh is pending'],
  ['newest', 'made the newest release of live or preview'],
];

const STAYS: Record<keyof SiteDetailReport['stays'], string> = {
  results: 'results of syncs and other work',
  intents: 'previews and publications',
  purgeLists: 'lists of refreshed addresses',
  branchOperations: 'branch operations',
};

function staysText(stays: SiteDetailReport['stays']): string {
  const largestFirst = Object.entries(stays).sort(([, a], [, b]) => b - a) as Array<[keyof typeof STAYS, number]>;
  return largestFirst.map(([name, bytes]) => `${STAYS[name]} ${megabytes(bytes)}`).join(', ');
}

function blockerLine({ operation, detail }: Blocker): string {
  return operation === null ? `    ${detail}` : `    ${JSON.stringify(operation)}: ${detail}`;
}

/** `text` as one word of a shell command. */
const shellWord = (text: string): string =>
  /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/** The configuration that the report is of. */
export interface ReportConfig {
  file: string;
  /** Named by the person (`--config`, FOLIWAKE_CONFIG), not found in the folder. */
  isNamed: boolean;
}

/**
 * The same configuration again: another one could be another installation, where recovery would change live. One that
 * was found in the folder gets no command: with `--config` the engine would not ask whether it is trusted.
 */
function recoverAdvice(site: string, { file, isNamed }: ReportConfig): string[] {
  const command = isNamed
    ? `For this configuration it is:\n      foliwake operation recover --config ${shellWord(file)} --site ${site}`
    : `Look at\n    ${file} first; then run \`operation recover\` for site ${site} with it.`;
  return [
    '    When the process of an unfinished operation is gone, recovery finds out what happened to it. It can bring an',
    `    interrupted publication LIVE, and it does not settle everything. ${command}`,
  ];
}

function blockedLines({ site, blocked }: SiteDetailReport, config: ReportConfig): string[] {
  if (blocked === null) return [];
  const { total, first } = blocked;
  const more = total > first.length ? [`    and ${total - first.length} more`] : [];
  const isUnfinished = first.some(({ reason, operation }) => reason === 'unfinished' && operation !== null);
  return [
    '  BLOCKED: as it is now, nothing of this site would go, whatever the sizes below say:',
    ...first.map(blockerLine),
    ...more,
    ...(isUnfinished ? recoverAdvice(site, config) : []),
  ];
}

function sizeLines(report: SiteDetailReport, { bytes, reusableBytes }: { bytes: number; reusableBytes: number }) {
  const { byAge, removable, kept, keepDays, withoutLists, stays } = report;
  const ages = byAge.map((age) => `${age.days} days ${megabytes(age.bytes)}`).join(', ');
  const groups = GROUPS.map(([group, one, many]) => amountText(removable[group], one, many)).join(', ');
  return [
    `  Database: ${megabytes(bytes)}, of it ${megabytes(reusableBytes)} free inside for new rows.`,
    `  Lists that could go, by age: ${ages}.`,
    `  With ${keepDays} days (the default; there is no setting yet): ${groups}.`,
    '  Kept, each operation under its first reason:',
    ...keptTexts(keepDays).map(
      ([reason, text]) => `    ${kept[reason].operations} (${megabytes(kept[reason].bytes)}) ${text}`,
    ),
    `  Without lists worth removing: ${withoutLists} operation(s).`,
    `  What stays, largest first: ${staysText(stays)}.`,
  ];
}

function siteLines(report: SiteDetailReport, config: ReportConfig): string[] {
  const { database, blocked, scannedAt, scanMs } = report;
  const sizes = database === null ? [] : sizeLines(report, database);
  const nothing = database === null && blocked === null ? ['  No operations yet.'] : [];
  const scan = `  Read at ${scannedAt}, in ${(scanMs / 1000).toFixed(1)} s.`;
  return [`Site ${report.site}`, ...blockedLines(report, config), ...nothing, ...sizes, scan];
}

/** The sites of the configuration one after the other, then what holds for all of them. */
export function detailReportLines(reports: readonly SiteDetailReport[], config: ReportConfig): string[] {
  return [
    ...reports.flatMap((report) => [...siteLines(report, config), '']),
    'The operations themselves stay in the list. The file would not get smaller: the space is used again.',
    NOT_REMOVED_YET,
  ];
}
