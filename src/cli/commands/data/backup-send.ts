import path from 'node:path';

import { Flags } from '@oclif/core';

import type { SendSummary } from '../../../server/backup/remote/send.js';
import { BackupCommand } from '../../backup-command.js';

export default class DataBackupSend extends BackupCommand {
  static description =
    'Encrypt an archive of `data backup --instance` with `age`, for public keys alone, and upload it to a bucket of ' +
    'its own under a name that never repeats; the first good one of a month also below monthly/. The object is then ' +
    'read back and compared: only then the copy counts as good, and <instance>/last-good.json in the bucket names ' +
    'it. Nothing in the bucket is ever deleted, and no copy is written over. The storage of a site is refused. The ' +
    'settings are in a private file of their own, never in the .env of the server. Exit code 1: there is no good ' +
    'copy, or there is one and it could not be recorded, or the one of this month could not be made: the message ' +
    'tells which';

  static examples = [
    '<%= config.bin %> data backup-send --from /backup/foliwake.tar.gz --settings /secrets/backup.env --state /state',
  ];

  static enableJsonFlag = true;

  static flags = {
    from: Flags.string({ description: 'the archive that `data backup --instance` wrote', required: true }),
    settings: Flags.string({ description: 'backup.env: the bucket, its key, the public keys (0600)', required: true }),
    state: Flags.string({ description: 'a folder for backup-state.json, which `data backup-status` reads' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataBackupSend);
    const { DataBackupError } = await import('../../../server/backup/data-files.js');
    const { sendBackup } = await import('../../../server/backup/remote/send.js');
    const { untilSignal } = await import('../../stop-on-signal.js');
    const request = {
      archive: path.resolve(flags.from),
      settingsFile: path.resolve(flags.settings),
      stateDir: flags.state === undefined ? null : path.resolve(flags.state),
      log: (line: string) => this.logToStderr(line),
      warn: this.tell,
    };
    try {
      const summary = await untilSignal((signal) => sendBackup({ ...request, patience: { signal } }));
      this.log(linesOf(summary).join('\n'));
      return { ...summary, warnings: this.warnings };
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}

function linesOf({ copy, monthly }: SendSummary): string[] {
  const lines = [`Good copy: ${copy.object}, uploaded and read back (${copy.bytes} bytes, SHA-256 ${copy.sha256}).`];
  if (monthly) lines.push(`This month's copy: ${monthly.object}, uploaded and read back.`);
  return [...lines, 'No server was restored from it: only a rehearsal shows that.'];
}
