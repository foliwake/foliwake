import path from 'node:path';

import { Args, Flags } from '@oclif/core';

import type { FetchSummary } from '../../../server/backup/remote/fetch.js';
import { BackupCommand } from '../../backup-command.js';

export default class DataBackupFetch extends BackupCommand {
  static description =
    'Fetch a copy that `data backup-send` made to a new private file. With --identity, the file of a private key of ' +
    '`age`, it is decrypted; do that on the computer where the server is brought back, never on the server that is ' +
    'backed up. Without it the encrypted file is kept, and the command says how to decrypt it';

  static examples = [
    '<%= config.bin %> data backup-fetch latest --settings backup.env --out foliwake.tar.gz --identity key.txt',
    '<%= config.bin %> data backup-fetch latest --settings backup.env --out foliwake.tar.gz.age',
  ];

  static enableJsonFlag = true;

  static args = {
    object: Args.string({ description: 'latest: the last good copy; or a name in the bucket', required: true }),
  };

  static flags = {
    settings: Flags.string({ description: 'backup.env: the bucket and a key that reads (0600)', required: true }),
    out: Flags.string({ description: 'the new file', required: true }),
    identity: Flags.string({ description: 'the file of the private key; only the program age reads it' }),
  };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(DataBackupFetch);
    const { DataBackupError } = await import('../../../server/backup/data-files.js');
    const { fetchBackup } = await import('../../../server/backup/remote/fetch.js');
    const { untilSignal } = await import('../../stop-on-signal.js');
    const request = {
      object: args.object,
      settingsFile: path.resolve(flags.settings),
      outFile: path.resolve(flags.out),
      identityFile: flags.identity === undefined ? null : path.resolve(flags.identity),
      warn: this.tell,
    };
    try {
      const summary = await untilSignal((signal) => fetchBackup({ ...request, patience: { signal } }));
      this.log(linesOf(summary, flags.out).join('\n'));
      return { ...summary, warnings: this.warnings };
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}

/** A path as one word of a shell. */
const word = (text: string): string => (/^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

function linesOf({ object, isDecrypted, isAsRecorded }: FetchSummary, out: string): string[] {
  const compared = isAsRecorded ? 'It is the file that was read back when it was sent.' : 'No hash is recorded for it.';
  const fetched = `Fetched ${object} → ${out}. ${compared}`;
  if (isDecrypted) {
    return [
      fetched,
      `It is decrypted and holds the server's secrets: keep it private, and delete it when the server is back.`,
      `Next: foliwake data restore --from ${word(out)} --data <empty folder> --settings <new folder>`,
    ];
  }
  return [fetched, 'It is encrypted. On a computer that has the private key:', ...howToDecrypt(out)];
}

/** Into a file in a folder that is new: nothing there is written over, and nobody else can read it. */
function howToDecrypt(out: string): string[] {
  const folder = `${out}.decrypted`;
  const plain = path.join(folder, path.basename(out).replace(/\.age$/, '') || 'archive');
  const decrypt = 'age --decrypt --identity <file of the private key>';
  return [
    `  (umask 077 && mkdir ${word(folder)} && ${decrypt} --output ${word(plain)} ${word(out)})`,
    `If age fails, delete ${folder}: what is in it is not the whole archive, and holds secrets all the same.`,
  ];
}
