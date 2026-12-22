import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class CollectionDiff extends DirectCommand {
  static summary = 'Compare the versions of a collection that pages are bound to with its version now';

  static description =
    "Compares each version the preview's (or live's) pages are bound to with the version derived now from the " +
    'selected tables, through their indexes: added, removed and changed entities, a reorder, a change of rules. ' +
    'An entity is named by the short hash of its key, never by its key or a value, with how many pages use it. ' +
    '--from and --to name stored versions (cv_…) instead.';

  static examples = [
    '<%= config.bin %> collection diff events',
    '<%= config.bin %> collection diff events --from cv_9f2c… --to cv_11ab…',
  ];

  static enableJsonFlag = true;

  static args = { name: Args.string({ description: 'the collection (collections/<name>.json)', required: true }) };

  static flags = {
    ...DirectCommand.siteFlags,
    channel: Flags.string({
      options: ['preview', 'live'],
      default: 'preview',
      description: 'the pages of this channel',
    }),
    from: Flags.string({ description: 'a stored version to compare from (default: each version pages are bound to)' }),
    to: Flags.string({ description: 'a stored version to compare to (default: the version derived now)' }),
  };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(CollectionDiff);
    const { loadProject } = await import('../../config-file.js');
    const { selectSite } = await import('../../../sites/config.js');
    const { openStore } = await import('../../../store/index.js');
    const { siteReading } = await import('../../../collections/reading.js');
    const { collectionDiffs } = await import('../../../collections/collection-diff.js');
    const { CollectionProblem } = await import('../../../collections/table-source.js');
    const { VersionUnavailable } = await import('../../../collections/stored-versions.js');
    const { diffLines } = await import('../../render/collection-status.js');
    const site = selectSite(await loadProject(flags.config), flags.site);
    const reading = site.collections === true ? siteReading(site) : null;
    const channel = flags.channel as 'preview' | 'live';
    try {
      const diffs = await collectionDiffs(reading, openStore(site.store), channel, args.name, flags);
      if (diffs.length === 0) this.log(`No ${channel} page is bound to ${args.name}; name a version with --from.`);
      for (const diff of diffs) for (const line of diffLines(diff)) this.log(line);
      return diffs;
    } catch (error) {
      if (error instanceof CollectionProblem) this.error(`${error.code}: ${error.message}`, { exit: 1 });
      if (error instanceof VersionUnavailable) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}
