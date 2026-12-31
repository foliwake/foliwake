import path from 'node:path';

import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class DataBackup extends DirectCommand {
  static description =
    'Back up the data folder of `foliwake server` into one .tar.gz: consistent copies of its databases, ' +
    "its other files, no caches. It holds the server's secrets: keep it private (`foliwake docker backup` runs this). " +
    "With --instance also the instance's .env and compose.yaml, what --include names and a manifest: all that brings a " +
    'lost server back. The server keeps running: a copy during which an operation ran or anything changed is made ' +
    'again, at most 5 times within an hour, then the command fails';

  static examples = [
    '<%= config.bin %> data backup --data /data --out /backup/foliwake.tar.gz',
    '<%= config.bin %> data backup --out /backup/foliwake.tar.gz --instance /instance --include /proxy/Caddyfile',
  ];

  static enableJsonFlag = true;

  static flags = {
    data: Flags.string({ description: 'the data folder (default: $FOLIWAKE_DATA_DIR, else /data)' }),
    out: Flags.string({ description: 'the archive to write (.tar.gz); with --instance a new file', required: true }),
    instance: Flags.string({
      description: "the folder with the instance's .env and compose.yaml, to archive them too",
    }),
    include: Flags.string({
      description: 'a file to archive too, for example a proxy configuration or a dump of a CMS (repeatable)',
      multiple: true,
      multipleNonGreedy: true,
      dependsOn: ['instance'],
    }),
    image: Flags.string({ description: 'the image the server runs, for the manifest', dependsOn: ['instance'] }),
    'image-digest': Flags.string({ description: "that image's digest, for the manifest", dependsOn: ['instance'] }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataBackup);
    const { DataBackupError, backupDataDir, backupInstance } = await import('../../../server/data-backup.js');
    const dataDir = path.resolve(flags.data ?? process.env.FOLIWAKE_DATA_DIR ?? '/data');
    const outFile = path.resolve(flags.out);
    try {
      if (flags.instance === undefined) {
        const summary = await backupDataDir(dataDir, outFile);
        this.log(`Backed up ${dataDir}: ${summary.databases} databases, ${summary.files} other files → ${flags.out}`);
        return summary;
      }
      const summary = await backupInstance({
        dataDir,
        outFile,
        instanceDir: path.resolve(flags.instance),
        include: flags.include ?? [],
        image: { ref: flags.image ?? null, digest: flags['image-digest'] ?? null },
        log: (line) => this.logToStderr(line),
      });
      const counts = `${summary.sites} sites, ${summary.databases} databases, ${summary.files} other files`;
      this.log(
        `Backed up the instance: ${counts}, its settings → ${flags.out} (private: it holds the server's secrets)`,
      );
      return summary;
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}
