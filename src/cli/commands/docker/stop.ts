import { Args } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerStop extends DockerCommand {
  static description = 'Stop the containers of an instance (data and settings stay)';

  static examples = ['<%= config.bin %> docker stop', '<%= config.bin %> docker stop staging'];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerStop);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name);
    const { runLifecycle } = await import('../../../docker/lifecycle.js');
    process.exitCode = await runLifecycle(ctx, instance, 'stop');
  }
}
