import { Flags } from '@oclif/core';

import type { GcReport, KeptReason } from '../../../sources/snapshot-gc.js';
import { DirectCommand } from '../../DirectCommand.js';

const REASONS: Readonly<Record<KeptReason, string>> = {
  selected: 'selected: what the next preview is built from',
  live: 'live: a page that is live now was prepared from it',
  preview: 'preview: a page of the current preview was prepared from it',
  operations: 'operations: an operation that has not finished names it',
  recent: 'recent: among the last 3 used of its source',
  young: 'young: used in the last 7 days',
};

const megabytes = (bytes = 0): string => `${(bytes / 1024 ** 2).toFixed(1)} MB`;

/** What goes and how much space it frees, then what stays, why, and how much it holds. */
function reportLines({ dryRun, removed, kept, objects, bytes }: GcReport): string[] {
  const verb = dryRun ? 'Would remove' : 'Removed';
  const reasons = Object.keys(REASONS) as KeptReason[];
  return [
    ...removed.map(({ source, snapshot }) => `${verb} ${source}/${snapshot}`),
    `${verb} ${removed.length} snapshot(s) and ${objects.removed} object(s): ${megabytes(bytes?.removed)}.`,
    'Kept, each snapshot under its first reason:',
    ...reasons.map((reason) => `  ${kept[reason]} (${megabytes(bytes?.[reason])}) ${REASONS[reason]}`),
    'A file that several snapshots share counts once, for the first of them.',
  ];
}

export default class SourceGc extends DirectCommand {
  static summary =
    'Remove local source snapshots nothing needs any more, and the bytes only they held (a dry run unless --apply)';

  static description =
    'Keeps, per source: the selected snapshot, those the pages of live and of the current preview were prepared from, ' +
    'those an operation that has not finished names, the last 3 used ones and those used in the last 7 days. An old ' +
    'finished preview or publication keeps nothing. Says how many bytes each group holds. The same runs for one source ' +
    'after every accepted sync of it. Never touches the store.';

  static examples = ['<%= config.bin %> source gc', '<%= config.bin %> source gc --apply'];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.siteFlags,
    apply: Flags.boolean({ description: 'remove them (default: only list what would be removed)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(SourceGc);
    const { loadProject } = await import('../../config-file.js');
    const { selectSite } = await import('../../../sites/config.js');
    const { runSnapshotGc } = await import('../../../sources/snapshot-gc.js');
    const site = selectSite(await loadProject(flags.config), flags.site);
    const report = await runSnapshotGc(site, { dryRun: !flags.apply });
    for (const line of reportLines(report)) this.log(line);
    if (report.dryRun && report.removed.length > 0) this.log('Run again with --apply to remove them.');
    return report;
  }
}
