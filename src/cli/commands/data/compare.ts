import path from 'node:path';

import { Flags } from '@oclif/core';

import type { ChannelComparison, SiteComparison, Verdict } from '../../../server/backup/compare-storage.js';
import { DirectCommand } from '../../DirectCommand.js';

const VERDICTS: Record<Verdict, string> = {
  same: 'the same',
  'bucket-newer': 'the bucket is NEWER: it has releases that this state does not know',
  'bucket-older': 'the bucket is OLDER than this state',
  different: 'the bucket has ANOTHER release',
};

const ADVICE = [
  'Visitors get what the bucket has. Where it is newer, a sync, a preview or a publication of the site can be refused',
  '(SOURCE_STATE_STALE): a newer backup of this state helps, if there is one. `foliwake operation recover` refreshes',
  'the caches for releases that this state does not know.',
].join('\n');

export default class DataCompare extends DirectCommand {
  static description =
    'Compare what the state of each site knows with its bucket: the live and the preview release. For a server that ' +
    'was restored from a backup, before it is started. It only reads. Exit code 1: something differs or cannot be read';

  static examples = ['<%= config.bin %> data compare --data /data'];

  static enableJsonFlag = true;

  static flags = {
    data: Flags.string({ description: 'the data folder (default: $FOLIWAKE_DATA_DIR, else /data)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataCompare);
    const { DataBackupError } = await import('../../../server/backup/data-files.js');
    const { compareStorage } = await import('../../../server/backup/compare-storage.js');
    const data = path.resolve(flags.data ?? process.env.FOLIWAKE_DATA_DIR ?? '/data');
    try {
      const sites = await compareStorage(data);
      this.log(sites.length > 0 ? sites.flatMap(linesOf).join('\n') : 'This server has no sites.');
      const isDifferent = sites.some(({ channels }) => channels.some(({ verdict }) => verdict !== 'same'));
      if (isDifferent) this.log(ADVICE);
      if (isDifferent || sites.some(({ problem }) => problem !== null)) process.exitCode = 1;
      return { sites };
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }
}

const shown = (known: ChannelComparison['state']): string => {
  if (known === null) return 'none';
  return known.generation === null ? known.release : `${known.release} (generation ${known.generation})`;
};

function linesOf({ site, channels, problem }: SiteComparison): string[] {
  if (problem !== null) return [`${site}: not compared. ${problem}`];
  return channels.map(({ channel, state, bucket, verdict }) => {
    if (verdict === 'same') return `${site} ${channel}: ${VERDICTS.same}, ${shown(bucket)}`;
    return `${site} ${channel}: ${VERDICTS[verdict]}: state ${shown(state)}, bucket ${shown(bucket)}`;
  });
}
