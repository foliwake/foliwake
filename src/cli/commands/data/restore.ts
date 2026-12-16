import path from 'node:path';

import { Command, Flags } from '@oclif/core';

export default class DataRestore extends Command {
  static description =
    'Restore a `data backup` archive into an empty data folder (or replace its data), the server stopped ' +
    '(`foliwake docker restore` runs this)';

  static examples = ['<%= config.bin %> data restore --data /data --from /backup/foliwake.tar.gz'];

  static enableJsonFlag = true;

  static flags = {
    data: Flags.string({ description: 'the data folder, empty (default: $FOLIWAKE_DATA_DIR, else /data)' }),
    from: Flags.string({ description: 'the archive `data backup` wrote', required: true }),
    replace: Flags.boolean({
      description: 'replace what the data folder holds; the old data is deleted once the new data is in its place',
    }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataRestore);
    const { DataBackupError, restoreDataDir } = await import('../../../server/data-backup.js');
    const data = path.resolve(flags.data ?? process.env.FOLIWAKE_DATA_DIR ?? '/data');
    try {
      const summary = await restoreDataDir(data, path.resolve(flags.from), { replace: flags.replace });
      this.log(`Restored ${flags.from} into ${data}: ${summary.databases} databases, ${summary.files} other files.`);
      return summary;
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}
