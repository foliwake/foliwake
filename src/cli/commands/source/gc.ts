import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class SourceGc extends DirectCommand {
  static summary = 'Remove local source snapshots nothing needs any more, and the bytes only they held (a dry run unless --apply)';

  static description =
    'Keeps, per source: the selected snapshot, every snapshot a preview or publication (or its history) names, the last ' +
    '3 used ones and those used in the last 7 days. The same runs after every accepted sync. Never touches the store.';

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
    const verb = report.dryRun ? 'Would remove' : 'Removed';
    for (const r of report.removed) this.log(`${verb} ${r.source}/${r.snapshot}`);
    const { selected, operations, recent, young } = report.kept;
    this.log(`${verb} ${report.removed.length} snapshot(s) and ${report.objects.removed} object(s), ${report.objects.bytes} bytes; kept ${selected} selected, ${operations} named by operations, ${recent} recent, ${young} younger than 7 days.`);
    if (report.dryRun && report.removed.length > 0) this.log('Run again with --apply to remove them.');
    return report;
  }
}
