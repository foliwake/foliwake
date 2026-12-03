import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerRestore extends DockerCommand {
  static description = [
    "Restore a `docker backup` archive into an instance's data volume. The instance must be stopped.",
    'An empty volume takes it as it is; one with data needs --replace (its data is deleted first: the name is',
    'typed to confirm, or --yes without a terminal).',
  ].join('\n');

  static examples = [
    '<%= config.bin %> docker restore staging --from ./staging.tar.gz',
    '<%= config.bin %> docker restore staging --from ./staging.tar.gz --replace --yes',
  ];

  static args = {
    name: Args.string({
      description: 'instance name (default: the only one; asked in a terminal when there are several)',
    }),
  };

  static flags = {
    from: Flags.string({ description: 'the archive `docker backup` wrote', required: true }),
    replace: Flags.boolean({ description: 'delete the data the volume holds first (cannot be undone)' }),
    yes: Flags.boolean({ description: 'do not ask before --replace; required without a terminal' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerRestore);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name, { allowDataOnly: true });
    const { confirmReplace, runRestore } = await import('../../../docker/backup.js');
    if (flags.replace && !(await confirmReplace(ctx, instance.name, flags.yes))) {
      process.exitCode = 130;
      return;
    }
    process.exitCode = await runRestore(ctx, instance, { from: flags.from, replace: flags.replace });
  }
}
