import { Flags } from '@oclif/core';

import { DirectCommand } from '../DirectCommand.js';
import { collectionFlag, contentFlags, outputFlags, runContentCommand, timingsFlag } from '../content-command.js';

export default class Preview extends DirectCommand {
  static summary = 'Save drafts to the protected preview (default: all valid pages)';

  static description = 'Not on core yet: it calls the engine directly until it moves onto core (channels.preview).';

  static examples = ['<%= config.bin %> preview', '<%= config.bin %> preview help', '<%= config.bin %> preview --code cd_…   # compile against prepared code', '<%= config.bin %> preview lesson-1 --sync   # sync and preview this page only'];

  static strict = false;

  static flags = {
    ...DirectCommand.siteFlags,
    ...contentFlags,
    code: Flags.string({ description: 'an already prepared code release to compile against instead of live code' }),
    ...collectionFlag(
      'renew the lookup of this collection (several allowed) with the named pages, or alone; other lookups stay. ' +
        'A preview of all pages renews every one',
    ),
    sync: Flags.boolean({ description: 'first sync the named pages from their sources (only their files are read again; other changed files are read too, unchanged ones kept), then preview only them' }),
    ...outputFlags,
    ...timingsFlag,
  };

  async run(): Promise<void> {
    const { flags, argv } = await this.parse(Preview);
    await runContentCommand('preview', argv.map(String), flags);
  }
}
