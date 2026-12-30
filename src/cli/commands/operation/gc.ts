import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class OperationGc extends DirectCommand {
  static summary = 'Show how much the long lists of old operations hold, and what of them could go';

  static description =
    'Only reads: removing them is not there yet. An old sync keeps the list of its items, a preview or ' +
    'publication the list of its pages. The report says how much of that is older than 7, 14, 30 and 90 days, what ' +
    'would stay and why, and which unfinished or unreadable operation blocks a site. It reads the state database on ' +
    'this computer, each site in one go, and never the store. SQLite may make its files `-wal` and `-shm` beside a ' +
    'database.';

  static examples = ['<%= config.bin %> operation gc', '<%= config.bin %> operation gc --site my-site --json'];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.configFlag,
    site: Flags.string({ description: 'only this site (default: every site of the configuration)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(OperationGc);
    const { requireConfig } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    // Not the usual loader: it would make or migrate the database of sites.
    const { readProjectReadOnly } = await import('../../../sites/read-only-project.js');
    const { reportSite } = await import('../../../operations/detail-removal/site-report.js');
    const { detailReportLines } = await import('../../render/operation-gc.js');
    const project = await readProjectReadOnly(requireConfig(flags.config));
    const sites = flags.site === undefined ? [...project.sites.values()] : [chooseSite(project, flags.site)];
    const reports = [];
    for (const site of sites) reports.push(await reportSite(site));
    for (const line of detailReportLines(reports)) this.log(line);
    return { dryRun: true, sites: reports };
  }
}
