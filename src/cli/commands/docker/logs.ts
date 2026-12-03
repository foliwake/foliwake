import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerLogs extends DockerCommand {
  static description = 'The log of an instance\'s server (or its Jaeger); it holds one-time sign-in links, so keep it private';

  static examples = ['<%= config.bin %> docker logs', '<%= config.bin %> docker logs staging -f --since 10m', '<%= config.bin %> docker logs --service jaeger'];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  static flags = {
    follow: Flags.boolean({ char: 'f', description: 'keep printing new lines' }),
    since: Flags.string({ description: 'only lines since a time or duration (e.g. 10m, 2026-11-13T10:00:00)' }),
    tail: Flags.string({ description: 'only the last N lines' }),
    service: Flags.string({ options: ['foliwake', 'jaeger'], description: 'which service (default foliwake)' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerLogs);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name);
    const { runLogs } = await import('../../../docker/lifecycle.js');
    process.exitCode = await runLogs(ctx, instance, { follow: flags.follow, since: flags.since, tail: flags.tail, service: flags.service });
  }
}
