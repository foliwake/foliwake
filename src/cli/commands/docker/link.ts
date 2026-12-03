import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerLink extends DockerCommand {
  static description = 'A new one-time sign-in link (15 minutes) for the owner or another account of an instance';

  static examples = ['<%= config.bin %> docker link', '<%= config.bin %> docker link staging --email author@example.com'];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  static flags = { email: Flags.string({ description: 'the account\'s e-mail address (default: the owner of the instance)' }) };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerLink);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name);
    const { runLink } = await import('../../../docker/lifecycle.js');
    process.exitCode = await runLink(ctx, instance, flags.email);
  }
}
