import { DockerCommand } from '../../DockerCommand.js';

export default class DockerList extends DockerCommand {
  static description = 'Foliwake instances on this Docker engine, found by their labels (removed ones whose data was kept: "data only")';

  static examples = ['<%= config.bin %> docker list', '<%= config.bin %> docker list --json'];

  static enableJsonFlag = true;

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DockerList);
    const ctx = await this.dockerContext(flags.interactive);
    const { discoverInstances } = await import('../../../docker/instance.js');
    const { listLines, summarize } = await import('../../../docker/report.js');
    const summaries = (await discoverInstances(ctx)).map(summarize);
    for (const line of listLines(summaries)) this.log(line);
    return { instances: summaries };
  }
}
