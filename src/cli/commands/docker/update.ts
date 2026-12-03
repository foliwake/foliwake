import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerUpdate extends DockerCommand {
  static description = [
    'Pull the instance\'s image; when it changed, back up the data volume (`docker backup`), recreate the server and',
    'drop every site\'s cached HTML. The data volume stays. Prints the command that rolls back.',
    'Needs the instance\'s settings on this computer (~/.config/foliwake/docker/<name>/).',
  ].join('\n');

  static examples = [
    '<%= config.bin %> docker update',
    '<%= config.bin %> docker update staging --image ghcr.io/foliwake/foliwake:sha-1a2b3c4',
    '<%= config.bin %> docker update --image sha256:3f1a… --pull missing',
  ];

  static args = { name: Args.string({ description: 'instance name (default: the only one; asked in a terminal when there are several)' }) };

  static flags = {
    backup: Flags.boolean({
      allowNo: true,
      default: true,
      description: 'back up the data volume before the switch (default; --no-backup skips it)',
    }),
    image: Flags.string({ description: 'pin another image (tag, digest, or the id of a local build), kept in the settings' }),
    pull: Flags.string({
      options: ['always', 'missing'],
      description:
        'always (default): pull, a failed pull stops the update; missing: use the image if it is on this ' +
        'engine already (e.g. the id of a local build to roll back to)',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerUpdate);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name);
    const { runUpdate } = await import('../../../docker/update.js');
    const pull = flags.pull as 'always' | 'missing' | undefined;
    process.exitCode = await runUpdate(ctx, instance, flags.image, pull, { backup: flags.backup });
  }
}
