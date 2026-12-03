import path from 'node:path';

import { Command, Flags } from '@oclif/core';

export default class DataBackup extends Command {
  static description =
    'Back up the data folder of `foliwake server` into one .tar.gz: consistent copies of its databases, ' +
    "its other files, no caches. It holds the server's secrets: keep it private (`foliwake docker backup` runs this)";

  static examples = ['<%= config.bin %> data backup --data /data --out /backup/foliwake.tar.gz'];

  static enableJsonFlag = true;

  static flags = {
    data: Flags.string({ description: 'the data folder (default: $FOLIWAKE_DATA_DIR, else /data)' }),
    out: Flags.string({ description: 'the archive to write (.tar.gz)', required: true }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataBackup);
    const { DataBackupError, backupDataDir } = await import('../../../server/data-backup.js');
    const data = path.resolve(flags.data ?? process.env.FOLIWAKE_DATA_DIR ?? '/data');
    try {
      const summary = await backupDataDir(data, path.resolve(flags.out));
      this.log(`Backed up ${data}: ${summary.databases} databases, ${summary.files} other files → ${flags.out}`);
      return summary;
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}
