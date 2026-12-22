import { DirectCommand } from '../../DirectCommand.js';

export default class CollectionCheck extends DirectCommand {
  static summary = "Check the site code's models and collections, and derive each collection from its table";

  static description =
    'Reads models/ and collections/ of the working tree and checks them as `code prepare` does. Each collection is ' +
    "then derived from its table: a working folder's file, or the raw table of the source's selected snapshot. " +
    'Prints the version each collection gives, or why it gives none. Reads nothing upstream and writes nothing. ' +
    'Exits 1 when a file or a table is refused.';

  static examples = ['<%= config.bin %> collection check', '<%= config.bin %> collection check --site showroom'];

  static enableJsonFlag = true;

  static flags = { ...DirectCommand.siteFlags };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(CollectionCheck);
    const { loadProject } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    const { inspectCollections } = await import('../../../collections/inspect.js');
    const { checkLines, inspectionJson } = await import('../../render/collection.js');
    const site = chooseSite(await loadProject(flags.config), flags.site);
    const inspection = await inspectCollections(site);
    for (const line of checkLines(inspection)) this.log(line);
    const failed = inspection.codeProblem !== null || inspection.collections.some((c) => c.problem !== null);
    if (failed) process.exitCode = 1;
    return inspectionJson(inspection);
  }
}
