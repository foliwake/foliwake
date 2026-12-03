import { Args } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerStart extends DockerCommand {
  static description = 'Start the containers of a stopped instance';

  static examples = ['<%= config.bin %> docker start', '<%= config.bin %> docker start staging'];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerStart);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name);
    const { runLifecycle } = await import('../../../docker/lifecycle.js');
    process.exitCode = await runLifecycle(ctx, instance, 'start');
  }
}
