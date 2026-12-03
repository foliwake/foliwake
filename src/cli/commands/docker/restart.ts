import { Args } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerRestart extends DockerCommand {
  static description = 'Restart the containers of an instance';

  static examples = ['<%= config.bin %> docker restart', '<%= config.bin %> docker restart staging'];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerRestart);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name);
    const { runLifecycle } = await import('../../../docker/lifecycle.js');
    process.exitCode = await runLifecycle(ctx, instance, 'restart');
  }
}
