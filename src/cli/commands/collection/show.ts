import { Args } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class CollectionShow extends DirectCommand {
  static summary = 'Show one collection: its model, its mapping and the version its table gives';

  static description =
    'Derives the collection as `collection check` does and prints its fields (type, public, required), the column ' +
    'each field reads, and the version: ID, row count, rules, mapping and table digests. It never prints a value ' +
    'or a key of a row: the table is the private input of the collection.';

  static examples = ['<%= config.bin %> collection show events'];

  static enableJsonFlag = true;

  static args = { name: Args.string({ description: 'the collection (collections/<name>.json)', required: true }) };

  static flags = { ...DirectCommand.siteFlags };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(CollectionShow);
    const { loadProject } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    const { CollectionProblem, inspectCollections } = await import('../../../collections/inspect.js');
    const { showJson, showLines } = await import('../../render/collection.js');
    const site = chooseSite(await loadProject(flags.config), flags.site);
    try {
      const inspection = await inspectCollections(site, args.name);
      for (const line of showLines(inspection)) this.log(line);
      if (inspection.codeProblem !== null || inspection.collections[0]?.problem) process.exitCode = 1;
      return showJson(inspection);
    } catch (error) {
      if (error instanceof CollectionProblem) this.error(`${error.code}: ${error.message}`, { exit: 1 });
      throw error;
    }
  }
}
