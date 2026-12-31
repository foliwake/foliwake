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
function recoverCommand(site: string, { file, isNamed }: ReportConfig, flag = ''): string {
  const command = `foliwake operation recover${flag} --config ${shellWord(file)} --site ${site}`;
  return isNamed
    ? `For this configuration it is:\n      ${command}`
    : `Look at\n    ${file} first; then run \`operation recover${flag}\` for site ${site} with it.`;
}

const recoverAdvice = (site: string, config: ReportConfig): string[] => [
  '    When the process of an unfinished operation is gone, recovery finds out what happened to it. It can bring an',
  `    interrupted publication LIVE, and it does not settle everything. ${recoverCommand(site, config)}`,
];

const foreignLockAdvice = (site: string, config: ReportConfig): string[] => [
  '    That is another host name, as after a restored backup. ONLY when that process is surely gone, recovery can',
  '    remove its lock. It then also finishes what was interrupted, and can bring a publication LIVE.',
  `    ${recoverCommand(site, config, ' --break-lock')}`,
];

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

const HOLDS = [
  'That holds until somebody approves another time for the site, also after a storage reset. A restored backup brings',
  'back the approval that it has.',
];

/** The approval that a yes meets, and what becomes of it. */
function standingApproval({ site, approval, keepDays }: SiteDetailReport): string[] {
  if (approval === null) return [`Nothing is approved for site ${site} yet.`];
  const now = `Approved for site ${site} now: ${daysText(approval.keepDays)}, by ${approval.by} on ${approval.at}.`;
  if (approval.keepDays === keepDays.value) return [now, 'A yes approves the same again.'];
  const until = approval.keepDays === 'forever' ? ', which allowed no removal at all' : '';
  return [now, `A YES REPLACES THAT${until}. From then on ${daysText(keepDays.value)} is approved.`];
}

/** All that somebody has to know before the question; it stands beside it. */
export function beforeApplyLines(report: SiteDetailReport): string[] {
  const { site, keepDays, scannedAt, cutOff } = report;
  if (cutOff === null) {
    return [
      ...standingApproval(report),
      `A yes approves "forever" for site ${site}: nothing is removed now, and the server will not remove lists of this`,
      'site by itself later, whatever its setting says then.',
      ...HOLDS,
    ];
  }
  return [
    `The time of this computer is ${scannedAt}. With keepDays ${keepDays.value}, the lists of operations`,
    `of site ${site} that ended before ${cutOff} go: ${goingText(report)}.`,
    'No others go in this run. One of them that is needed when its turn comes keeps its lists, and what becomes old',
    'enough later waits for the next run.',
    'THIS CANNOT BE UNDONE. Make a backup first: `foliwake docker backup` for a server in Docker, or',
    '`foliwake data backup --data <data folder> --out <file>` where the engine itself runs.',
    ...standingApproval(report),
    `A yes also approves ${keepDays.value} days as the shortest time for this site: from then on the server removes`,
    'such lists by itself, when they are as old as the setting says then, and never when they are younger than this.',
    ...HOLDS,
  ];
}

const goingAmount = ({ removable }: SiteDetailReport): Amount => {
  const groups = Object.values(removable);
  const sum = (of: (amount: Amount) => number): number => groups.reduce((total, amount) => total + of(amount), 0);
  return { operations: sum(({ operations }) => operations), bytes: sum(({ bytes }) => bytes) };
};

const goingText = (report: SiteDetailReport): string => amountText(goingAmount(report), 'operation', 'operations');

export function applyQuestion(report: SiteDetailReport): string {
  const { site, cutOff, keepDays } = report;
  if (cutOff === null) return `Approve "forever" for site ${site}?`;
  const approval = `approve ${keepDays.value} days as the shortest time`;
  if (goingAmount(report).operations === 0) return `Nothing goes now. For site ${site}, ${approval}?`;
  return `Remove the lists of at most ${goingText(report)} of site ${site} for good, and ${approval}?`;
}

const ENDINGS: Record<Exclude<CleaningResult['ended'], 'done'>, string> = {
  stopped: 'Stopped before the end',
  busy: 'Not finished',
  blocked: 'Not finished',
  'setting-changed': 'Not finished',
  'approval-changed': 'Not finished',
  'clock-changed': 'Not finished',
  'not-allowed': 'Not finished',
  failed: 'Failed',
};

const groupsText = (removed: Counts): string =>
  GROUPS.map(([group, one, many]) => `${removed[group]} ${removed[group] === 1 ? one : many}`).join(', ');

/** The site that was cleaned; `database`: its sizes afterwards. */
export interface AppliedTo {
  site: string;
  database: SiteDetailReport['database'];
  config: ReportConfig;
}

/** What was removed, and why not all of it. */
export function appliedLines(result: CleaningResult, { site, database, config }: AppliedTo): string[] {
  const { approved, ended, reason, removed, blocked } = result;
  const done = `Removed the lists of ${groupsText(removed)}: ${megabytes(removed.bytes)}.`;
  const free = database === null ? [] : [freeText(database)];
  if (approved === 'forever') return ['Approved for this site: "forever". Nothing was removed.'];
  const lock = result.isLockForeign ? foreignLockAdvice(site, config) : [];
  const ending = ended === 'done' ? [] : [`${ENDINGS[ended]}: ${reason}.`, ...lock];
  if (approved === null) return [...ending, 'No approval was recorded, and nothing was removed.'];
  const recorded = `Approved for this site: ${daysText(approved)}, as the shortest time.`;
  if (ended === 'done') return [recorded, done, ...free];
  return [
    ...ending,
    recorded,
    ...(blocked?.first ?? []).map(blockerLine),
    done,
    ...free,
    'What was removed is removed whole. Run the command again: it shows what is left, and goes on.',
  ];
}
