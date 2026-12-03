import { Args, Flags } from '@oclif/core';

import { DockerCommand } from '../../DockerCommand.js';

export default class DockerBackup extends DockerCommand {
  static description = [
    "Back up an instance's data volume to one .tar.gz on this computer: consistent copies of its databases,",
    "its other files, no caches. The server may keep running. The archive holds the server's secrets (0600).",
  ].join('\n');

  static examples = [
    '<%= config.bin %> docker backup',
    '<%= config.bin %> docker backup staging --out ./staging.tar.gz',
  ];

  static args = {
    name: Args.string({
      description: 'instance name (default: the only one; asked in a terminal when there are several)',
    }),
  };

  static flags = {
    out: Flags.string({
      description: 'the archive to write (default: ~/.config/foliwake/docker/<name>/backups/<name>-<time>.tar.gz)',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DockerBackup);
    const ctx = await this.dockerContext(flags.interactive);
    const instance = await this.instance(ctx, args.name, { allowDataOnly: true });
    const { runBackup } = await import('../../../docker/backup.js');
    process.exitCode = await runBackup(ctx, instance, flags.out);
  }
}
