import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class EligibilityBackfill extends DirectCommand {
  static summary = "Write the eligibility index of a site's current release when it carries none";

  static description =
    'Reads the whole committed history of the channel from the store and writes the index and a head record ' +
    '(eligibility/heads/<release>.json), create-only. Origins and Workers do not read the index yet; ' +
    'the next publish builds on it. ' +
    'Exits non-zero when the history cannot be read whole, does not fit, or keeps moving.';

  static examples = [
    '<%= config.bin %> eligibility backfill',
    '<%= config.bin %> eligibility backfill --channel preview',
  ];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.siteFlags,
    channel: Flags.string({ options: ['live', 'preview'], default: 'live', description: 'the channel to index' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(EligibilityBackfill);
    const { openEligibilitySite } = await import('../../../eligibility/site.js');
    const { backfillEligibility } = await import('../../../eligibility/backfill.js');
    const { fencedWrites } = await import('../../../eligibility/fence.js');
    const channel = flags.channel as 'live' | 'preview';
    const opened = await openEligibilitySite(flags.config, flags.site);
    try {
      const fenced = fencedWrites(opened.site, 'eligibility backfill');
      const report = await backfillEligibility({
        store: opened.store,
        site: opened.site.id,
        channel,
        fenced,
        adopted: opened.adopted,
      });
      this.log(backfillLine(report));
      if (report.state === 'lagging' || report.state === 'diverged') process.exitCode = 1;
      return report;
    } finally {
      opened.close();
    }
  }
}

function backfillLine(report: {
  state: string;
  head: string | null;
  root: string | null;
  epoch: number | null;
  behind: number;
}): string {
  if (report.state === 'no_history') return 'Nothing to index: the channel has no release.';
  if (report.state === 'already_indexed') return `${report.head} already names its index (${report.root}).`;
  const written = `Indexed ${report.head} (root ${report.root}, epoch ${report.epoch}).`;
  if (report.state === 'written') return written;
  if (report.state === 'diverged')
    return `${written} The head moved to a history that does not contain it; run the command again.`;
  return `${written} The head moved ${report.behind} release(s) ahead meanwhile; run the command again.`;
}
