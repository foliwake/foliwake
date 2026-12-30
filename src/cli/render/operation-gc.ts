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

function blockedLines({ site, blocked }: SiteDetailReport): string[] {
  if (blocked === null) return [];
  const { total, first } = blocked;
  const more = total > first.length ? [`    and ${total - first.length} more`] : [];
  const recover = `\`foliwake operation recover --site ${site}\``;
  const canRecover = first.some(({ reason }) => reason === 'unfinished');
  const advice = canRecover ? [`    If one that is not finished has stopped, ${recover} settles it.`] : [];
  return ['  BLOCKED: as it is now, nothing of this site would go, whatever the sizes below say:'].concat(
    first.map(blockerLine),
    more,
    advice,
  );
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

function siteLines(report: SiteDetailReport): string[] {
  const { database, blocked, scannedAt, scanMs } = report;
  const sizes = database === null ? [] : sizeLines(report, database);
  const nothing = database === null && blocked === null ? ['  No operations yet.'] : [];
  const scan = `  Read at ${scannedAt}, in ${(scanMs / 1000).toFixed(1)} s.`;
  return [`Site ${report.site}`, ...blockedLines(report), ...nothing, ...sizes, scan];
}

/** The sites one after the other, then what holds for all of them. */
export function detailReportLines(reports: readonly SiteDetailReport[]): string[] {
  return [
    ...reports.flatMap((report) => [...siteLines(report), '']),
    'The operations themselves stay in the list. The file would not get smaller: the space is used again.',
    NOT_REMOVED_YET,
  ];
}
