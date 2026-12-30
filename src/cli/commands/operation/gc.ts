import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class OperationGc extends DirectCommand {
  static summary = 'Show how much the long lists of old operations hold, and what of them could go';

  static description =
    'Only reads: removing them is not there yet. An old sync keeps a list of its items. An old preview or ' +
    'publication keeps the details of the pages it prepared; those could go, the IDs of its pages stay. Shows how ' +
    'much of that is older than 7, 14, 30 and 90 days, what stays and why, and what blocks a site. Reads the state ' +
    'databases on this computer, never the store. SQLite may make its files `-wal` and `-shm` beside them.';

  static examples = ['<%= config.bin %> operation gc', '<%= config.bin %> operation gc --site my-site --json'];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.configFlag,
    site: Flags.string({ description: 'only this site (default: every site of the configuration)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(OperationGc);
    const { requireConfigChoice } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    // Not the usual loader: it would make or migrate the database of sites.
    const { readProjectReadOnly } = await import('../../../sites/read-only-project.js');
    const { reportSite } = await import('../../../operations/detail-removal/site-report.js');
    const { detailReportLines } = await import('../../render/operation-gc.js');
    const config = requireConfigChoice(flags.config);
    const project = await readProjectReadOnly(config.file);
    const sites = flags.site === undefined ? [...project.sites.values()] : [chooseSite(project, flags.site)];
    const reports = [];
    for (const site of sites) reports.push(await reportSite(site));
    const isNamed = config.source !== 'folder';
    for (const line of detailReportLines(reports, { file: project.file, isNamed })) this.log(line);
    return { dryRun: true, sites: reports };
  }
}
