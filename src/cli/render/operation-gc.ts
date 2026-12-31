// The report of `foliwake operation gc` as text (src/operations/detail-removal/site-report.ts).
import type { CleaningResult } from '../../operations/detail-removal/cleaning.js';
import { type Cleaning, type Counts, isApproved } from '../../operations/detail-removal/records.js';
import type { KeepDays } from '../../operations/detail-removal/retention.js';
import type { Blocker, Group, KeptReason } from '../../operations/detail-removal/rule.js';
import type { Amount, SiteDetailReport } from '../../operations/detail-removal/site-report.js';

const megabytes = (bytes: number): string => `${(bytes / 1024 ** 2).toFixed(1)} MB`;

const amountText = ({ operations, bytes }: Amount, one: string, many: string): string =>
  `${operations} ${operations === 1 ? one : many} (${megabytes(bytes)})`;

const GROUPS: ReadonlyArray<[Group, string, string]> = [
  ['previews', 'preview', 'previews'],
  ['publications', 'publication', 'publications'],
  ['syncs', 'sync', 'syncs'],
];

const keptTexts = (keepDays: KeepDays): ReadonlyArray<[KeptReason, string]> => [
  ['unclear', 'not finished, or in a state this version does not know'],
  ['young', keepDays === 'forever' ? 'kept for ever, by the setting' : `younger than ${keepDays} days`],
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

const daysText = (keepDays: KeepDays): string => (keepDays === 'forever' ? '"forever"' : `${keepDays} days`);

function approvalText({ approval, keepDays }: SiteDetailReport): string {
  if (approval === null) return 'not approved yet';
  const approved = `${daysText(approval.keepDays)} approved by ${approval.by} on ${approval.at}`;
  const isCovered = keepDays.value === 'forever' || isApproved(approval, keepDays.value);
  return isCovered ? approved : `${approved}, which does not allow this setting`;
}

const removedCount = ({ previews, publications, syncs }: Counts): number => previews + publications + syncs;

function lastCleaningLines(last: Cleaning | null): string[] {
  if (last === null) return [];
  const removed = `${removedCount(last)} operation(s), ${megabytes(last.bytes)}`;
  const end = last.ended === null ? 'it still runs, or was stopped' : `ended: ${last.ended}`;
  return [`  Last cleaning: ${last.startedAt}, lists of ${removed}; ${end}.`];
}

type DatabaseSizes = NonNullable<SiteDetailReport['database']>;

const freeText = ({ bytes, reusableBytes }: DatabaseSizes): string =>
  `Database: ${megabytes(bytes)}, of it ${megabytes(reusableBytes)} free inside for new rows.`;

function sizeLines(report: SiteDetailReport, database: DatabaseSizes): string[] {
  const { byAge, removable, kept, keepDays, withoutLists, stays } = report;
  const ages = byAge.map((age) => `${age.days} days ${megabytes(age.bytes)}`).join(', ');
  const groups = GROUPS.map(([group, one, many]) => amountText(removable[group], one, many)).join(', ');
  const from = keepDays.from === 'site' ? 'set for this site' : 'the default';
  return [
    `  Setting "operationDetails": keepDays ${keepDays.value} (${from}); ${approvalText(report)}.`,
    `  ${freeText(database)}`,
    `  Lists that could go, by age: ${ages}.`,
    `  With ${daysText(keepDays.value)}: ${groups}.`,
    '  Kept, each operation under its first reason:',
    ...keptTexts(keepDays.value).map(
      ([reason, text]) => `    ${kept[reason].operations} (${megabytes(kept[reason].bytes)}) ${text}`,
    ),
    `  Without lists worth removing: ${withoutLists} operation(s).`,
    `  What stays, largest first: ${staysText(stays)}.`,
    ...lastCleaningLines(report.lastCleaning),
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
  ];
}

export const HOW_TO_APPLY =
  'Nothing was changed. `--site <id> --apply` removes the lists of one site, after a question.';

const LATER = [
  'It also allows the server to clean this site by itself later, by this setting, once it can do that. A shorter time,',
  'or an end of "forever", has to be approved again.',
];

/** What somebody has to know before the question. */
export function beforeApplyLines({ keepDays, scannedAt, cutOff }: SiteDetailReport): string[] {
  if (cutOff === null) {
    return ['The setting is "forever": nothing is removed, and nothing will be until another time is approved.'];
  }
  return [
    `The time of this computer is ${scannedAt}. With keepDays ${keepDays.value}, the lists of operations that ended`,
    `before ${cutOff} go. THIS CANNOT BE UNDONE. Make a backup first: \`foliwake docker backup\` for a server`,
    'in Docker, or `foliwake data backup --out <file>` where the engine itself runs.',
    ...LATER,
  ];
}

export function applyQuestion({ site, cutOff, removable }: SiteDetailReport): string {
  if (cutOff === null) return `Approve "forever" for site ${site}?`;
  const { previews, publications, syncs } = removable;
  const operations = previews.operations + publications.operations + syncs.operations;
  if (operations === 0) return `Nothing is old enough now. Approve this setting for site ${site}?`;
  const bytes = previews.bytes + publications.bytes + syncs.bytes;
  const lists = `the lists of ${operations} operation(s) of site ${site}, ${megabytes(bytes)}`;
  return `Remove ${lists}, for good, and approve this setting?`;
}

const ENDINGS: Record<Exclude<CleaningResult['ended'], 'done'>, string> = {
  stopped: 'Stopped before the end',
  busy: 'Not finished',
  blocked: 'Not finished',
  'setting-changed': 'Not finished',
  'approval-changed': 'Not finished',
  failed: 'Failed',
};

const groupsText = (removed: Counts): string =>
  GROUPS.map(([group, one, many]) => `${removed[group]} ${removed[group] === 1 ? one : many}`).join(', ');

/** What was removed, and why not all of it. `database`: its sizes afterwards. */
export function appliedLines(result: CleaningResult, database: SiteDetailReport['database']): string[] {
  const { approved, ended, reason, removed, blocked } = result;
  const done = `Removed the lists of ${groupsText(removed)}: ${megabytes(removed.bytes)}.`;
  const free = database === null ? [] : [freeText(database)];
  if (ended === 'done') return approved === 'forever' ? ['Approved: "forever". Nothing was removed.'] : [done, ...free];
  const ending = `${ENDINGS[ended]}: ${reason}.`;
  if (approved === null) return [ending, 'Nothing was approved or removed.'];
  return [
    ending,
    ...(blocked?.first ?? []).map(blockerLine),
    done,
    ...free,
    'What was removed is removed whole. Run the command again: it shows what is left, and goes on.',
  ];
}
