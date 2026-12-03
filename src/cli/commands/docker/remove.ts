import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerRemove extends DockerCommand {
  static description = [
    'Stop and remove an instance\'s containers and network, and its settings on this computer. The data ' +
    'volume is kept unless --delete-data (then the name is typed to confirm, or --yes without a terminal).',
    'A kept volume shows in `docker list` as "data only"; `docker install <name>` offers to reuse it.',
  ].join('\n');

  static examples = [
    '<%= config.bin %> docker remove staging',
    '<%= config.bin %> docker remove staging --yes',
    '<%= config.bin %> docker remove staging --delete-data --yes',
  ];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  static flags = {
    'delete-data': Flags.boolean({ description: 'also delete its volumes: sites, accounts, storage (cannot be undone)' }),
    yes: Flags.boolean({ description: 'do not ask; required without a terminal' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerRemove);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name, { allowDataOnly: true });
    const { runRemove } = await import('../../../docker/remove.js');
    process.exitCode = await runRemove(ctx, instance, { deleteData: flags['delete-data'] ? true : undefined, yes: flags.yes });
  }
}
