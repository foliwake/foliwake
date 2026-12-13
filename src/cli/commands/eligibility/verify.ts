import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class EligibilityVerify extends DirectCommand {
  static summary = "Check the eligibility index of a site's current release against its whole history";

  static description =
    'Reads the whole committed history of the channel and every piece of the current index, and lists members the ' +
    'index has and the history does not (wrong positives), members it lacks, and missing or damaged pieces. ' +
    'Writes nothing. Exits non-zero on any problem, an incomplete history included.';

  static examples = [
    '<%= config.bin %> eligibility verify',
    '<%= config.bin %> eligibility verify --channel preview --json',
  ];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.siteFlags,
    channel: Flags.string({ options: ['live', 'preview'], default: 'live', description: 'the channel to check' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(EligibilityVerify);
    const { openEligibilitySite } = await import('../../../eligibility/site.js');
    const { verifyEligibility, verifyLines } = await import('../../../eligibility/verify.js');
    const opened = await openEligibilitySite(flags.config, flags.site, { readOnly: true });
    try {
      const report = await verifyEligibility({
        store: opened.store,
        site: opened.site.id,
        boundToSite: opened.boundToSite,
        channel: flags.channel as 'live' | 'preview',
      });
      for (const line of verifyLines(report)) this.log(line);
      if (!report.ok) process.exitCode = 1;
      return report;
    } finally {
      opened.close();
    }
  }
}
