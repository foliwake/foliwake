import path from 'node:path';

import { Flags } from '@oclif/core';

import type { BackupStatus } from '../../../server/backup/remote/status.js';
import { BackupCommand } from '../../backup-command.js';

export default class DataBackupStatus extends BackupCommand {
  static description =
    'The last good copy that `data backup-send` made: its age, its size, and which copies were uploaded, read back ' +
    'and restored in a rehearsal. From the state file, or with --settings from the bucket itself, where it is asked ' +
    'whether the copy is there and has its size, not whether its bytes are the same: only `data backup-fetch` reads ' +
    'them. Exit code 1: there is no good copy, it is too old, or the record cannot be read';

  static examples = [
    '<%= config.bin %> data backup-status --state /state',
    '<%= config.bin %> data backup-status --settings /secrets/backup.env --max-age 48 --json',
  ];

  static enableJsonFlag = true;

  static flags = {
    state: Flags.string({
      description: 'the folder of backup-state.json, as `data backup-send --state` has it',
      exactlyOne: ['state', 'settings'],
    }),
    settings: Flags.string({ description: 'backup.env: ask the bucket' }),
    'max-age': Flags.integer({ description: 'the hours after which a copy is too old', default: 30, min: 1 }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataBackupStatus);
    const { DataBackupError } = await import('../../../server/backup/data-files.js');
    const { backupStatus } = await import('../../../server/backup/remote/status.js');
    const placeOf = (given: string | undefined) => (given === undefined ? null : path.resolve(given));
    try {
      const status = await backupStatus({
        stateDir: placeOf(flags.state),
        settingsFile: placeOf(flags.settings),
        maxAgeHours: flags['max-age'],
      });
      this.log(linesOf(status).join('\n'));
      if (status.verdict !== 'good') process.exitCode = 1;
      return { ...status, warnings: status.verdict === 'good' ? [] : [verdictLine(status)] };
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}

const sizeOf = (bytes: number): string => (bytes < 1e6 ? `${bytes} bytes` : `${(bytes / 1e6).toFixed(1)} MB`);

function verdictLine({ verdict, readBack, from, maxAgeHours, ageHours }: BackupStatus): string {
  if (readBack === null) {
    const place = from === 'bucket' ? 'The bucket' : 'The state file';
    return `NO GOOD COPY. ${place} names none that was read back.`;
  }
  const about = `${readBack.object}, ${sizeOf(readBack.bytes)}, of ${readBack.madeAt} (${ageHours} hours ago)`;
  if (verdict === 'old') return `TOO OLD: the last good copy is ${about}; the limit is ${maxAgeHours} hours.`;
  if (verdict === 'future') return `WRONG CLOCK: the last good copy is of a time that is not yet: ${readBack.madeAt}.`;
  if (verdict === 'gone')
    return `GONE: the bucket does not have the last good copy any more, or not as it was: ${about}.`;
  return `Good: ${about}.`;
}

function linesOf(status: BackupStatus): string[] {
  const { uploaded, readBack, rehearsed, monthly } = status;
  const named = (copy: BackupStatus['readBack']) => (copy ? `${copy.object}, ${copy.at}` : 'never');
  return [
    verdictLine(status),
    `  uploaded:                 ${named(uploaded)}`,
    `  read back:                ${named(readBack)}`,
    `  restored in a rehearsal:  ${named(rehearsed)}`,
    `  the last monthly one:     ${named(monthly)}`,
  ];
}
