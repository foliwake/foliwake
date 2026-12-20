import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class CollectionShow extends DirectCommand {
  static summary = 'Show one collection: its model, its mapping and the version its table gives';

  static description =
    'Derives the collection as `collection check` does and prints its fields (type, public, required), the column ' +
    'each field reads, and the version: ID, rows, rules, mapping and table digests. `--rows` also prints the rows ' +
    'of the version, every field: they are the private input of the collection, so keep the output private.';

  static examples = ['<%= config.bin %> collection show events', '<%= config.bin %> collection show events --rows'];

  static enableJsonFlag = true;

  static args = { name: Args.string({ description: 'the collection (collections/<name>.json)', required: true }) };

  static flags = {
    ...DirectCommand.siteFlags,
    rows: Flags.boolean({ description: 'print the rows of the version too (private data)' }),
  };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(CollectionShow);
    const { loadProject } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    const { CollectionProblem, inspectCollections } = await import('../../../collections/inspect.js');
    const { showJson, showLines } = await import('../../render/collection.js');
    const site = chooseSite(await loadProject(flags.config), flags.site);
    try {
      const inspection = await inspectCollections(site, args.name);
      for (const line of showLines(inspection, flags.rows)) this.log(line);
      if (inspection.codeProblem !== null || inspection.collections[0]?.problem) process.exitCode = 1;
      return showJson(inspection, flags.rows);
    } catch (error) {
      if (error instanceof CollectionProblem) this.error(`${error.code}: ${error.message}`, { exit: 1 });
      throw error;
    }
  }
}
