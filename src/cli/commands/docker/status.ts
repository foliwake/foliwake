import { Args } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerStatus extends DockerCommand {
  static description = 'State, health, image, ports, address, traces and data of an instance; secrets only as "set"';

  static examples = ['<%= config.bin %> docker status', '<%= config.bin %> docker status staging --json'];

  static enableJsonFlag = true;

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(DockerStatus);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name, { allowDataOnly: true });
    const { instanceStatus, statusLines } = await import('../../../docker/report.js');
    const status = await instanceStatus(ctx, instance);
    for (const line of statusLines(status)) this.log(line);
    return status;
  }
}
