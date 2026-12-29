import { Flags } from '@oclif/core';

import type { GcReport, KeptReason } from '../../../sources/snapshot-gc.js';
import type { InForce, SnapshotRetention } from '../../../sources/snapshot-retention.js';
import { DirectCommand } from '../../DirectCommand.js';

function reasonTexts({ keepDays, keepLast }: SnapshotRetention): Record<KeptReason, string> {
  const days = keepDays.value === 'forever' ? 'everything else: keepDays is forever' : null;
  return {
    selected: 'selected: what the next preview is built from',
    operations: 'operations: an operation that has not finished may need it',
    preview: 'preview: the newest preview was built from it',
    retired: 'retired: its source was removed for good; it goes a week later, once a new preview was compared',
    recent: `recent: among the last ${keepLast.value} used of its source`,
    young: `young: ${days ?? `used in the last ${keepDays.value} day(s)`}`,
  };
}

const settingText = (name: string, { value, from }: InForce<number | string>): string =>
  `${name} ${value} (${from === 'site' ? 'set for this site' : 'the default'})`;

const UNKNOWN_SELECTION = 'the state database does not know its current selection. Sync the source first.';

const megabytes = (bytes = 0): string => `${(bytes / 1024 ** 2).toFixed(1)} MB`;

/** The setting in force; what goes and how much space it frees; then what stays, why, and how much it holds. */
function reportLines({ dryRun, retention, removed, kept, skipped, objects, bytes }: GcReport): string[] {
  const verb = dryRun ? 'Would remove' : 'Removed';
  const { keepDays, keepLast } = retention;
  const texts = Object.entries(reasonTexts(retention)) as Array<[KeptReason, string]>;
  return [
    `Setting "snapshots": ${settingText('keepDays', keepDays)}, ${settingText('keepLast', keepLast)}.`,
    ...removed.map(({ source, snapshot }) => `${verb} ${source}/${snapshot}`),
    `${verb} ${removed.length} snapshot(s) and ${objects.removed} object(s): ${megabytes(bytes?.removed)}.`,
    'Kept, each snapshot under its first reason:',
    ...texts.map(([reason, text]) => `  ${kept[reason]} (${megabytes(bytes?.[reason])}) ${text}`),
    ...skipped.map((source) => `Nothing of ${source} is removed: ${UNKNOWN_SELECTION}`),
    'A file that several snapshots share counts once, for the first of them.',
  ];
}

export default class SourceGc extends DirectCommand {
  static summary = 'Remove old local source snapshots, and the bytes only they held (a dry run unless --apply)';

  static description =
    'Keeps, per source: the selected snapshot, those an operation that has not finished may need, those the newest ' +
    'preview was built from, the last 3 used ones and those used in the last 30 days. The site setting `snapshots` ' +
    'changes the two numbers: keepLast (1 to 1000) and keepDays (7 to 3650, or "forever"). Prints the values in ' +
    'force and how many bytes each reason holds. The files of a source removed for good go a week after its removal, ' +
    'once a preview without it was made. The same runs for one source after every sync that selected a new ' +
    'snapshot of it. Never touches the store: live pages, history and rollback do not need old snapshots.';

  static examples = ['<%= config.bin %> source gc', '<%= config.bin %> source gc --apply'];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.siteFlags,
    apply: Flags.boolean({ description: 'remove them (default: only list what would be removed)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(SourceGc);
    const { loadProject } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    const { runSnapshotGc } = await import('../../../sources/snapshot-gc.js');
    // Without the storage keys: the store is not read.
    const site = chooseSite(await loadProject(flags.config), flags.site);
    const report = await runSnapshotGc(site, { dryRun: !flags.apply });
    for (const line of reportLines(report)) this.log(line);
    if (report.dryRun && report.removed.length > 0) this.log('Run again with --apply to remove them.');
    return report;
  }
}
