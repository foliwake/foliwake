import { existsSync } from 'node:fs';
import path from 'node:path';

import { Flags } from '@oclif/core';

import type { FindingKind } from '../../../server/backup/remote/check.js';
import { BackupCommand } from '../../backup-command.js';

const WORDS: Record<FindingKind, string> = {
  ok: 'ok     ',
  warning: 'WARNING',
  unknown: 'unknown',
};

export default class DataBackupCheck extends BackupCommand {
  static description =
    'Try the settings of `data backup-send`: the public keys, and the bucket and its key with a small encrypted ' +
    'object, which stays there. Refuses the storage of a site, of this server or another one, and a service that ' +
    'ignores the condition of a write. Says whether the lock of the bucket can be seen, and what cannot be known ' +
    'from here. Exit code 1: a backup would fail';

  static examples = ['<%= config.bin %> data backup-check --settings /secrets/backup.env --data /data'];

  static enableJsonFlag = true;

  static flags = {
    settings: Flags.string({ description: 'backup.env: the bucket, its key, the public keys (0600)', required: true }),
    data: Flags.string({
      description: 'the data folder whose storages the bucket must not be (default: $FOLIWAKE_DATA_DIR, else /data)',
    }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataBackupCheck);
    const { DataBackupError } = await import('../../../server/backup/data-files.js');
    const { checkBackup } = await import('../../../server/backup/remote/check.js');
    const { CONFIG_FILE } = await import('../../../server/one-port/first-start.js');
    const { untilSignal } = await import('../../stop-on-signal.js');
    const asked = path.resolve(flags.data ?? process.env.FOLIWAKE_DATA_DIR ?? '/data');
    // One that was named must be that of a server; without one here the comparison is told as not made.
    const isNamed = flags.data !== undefined;
    const dataDir = isNamed || existsSync(path.join(asked, CONFIG_FILE)) ? asked : null;
    const settingsFile = path.resolve(flags.settings);
    try {
      const findings = await untilSignal((signal) => checkBackup({ settingsFile, dataDir, patience: { signal } }));
      this.log(findings.map(({ kind, text }) => `${WORDS[kind]}  ${text}`).join('\n'));
      const warnings = findings.filter(({ kind }) => kind !== 'ok').map(({ text }) => text);
      return { findings, warnings };
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}
