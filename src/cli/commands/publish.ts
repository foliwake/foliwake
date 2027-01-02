import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../DirectCommand.js';
import {
  collectionFlag,
  contentFlags,
  outputFlags,
  runContentCommand,
  timingsFlag,
  waitFlags,
} from '../content-command.js';

export default class Publish extends DirectCommand {
  static summary = 'Publish selected pages to the live site';

  static description = 'Not on core yet: it calls the engine directly until it moves onto core (channels.publish).';

  static examples = ['<%= config.bin %> publish help', '<%= config.bin %> publish home questions --wait', '<%= config.bin %> publish help --expect sr_0123456789abcdef0123456789abcdef'];

  static strict = false;

  static args = {
    pages: Args.string({ description: 'page IDs to publish (none only with --collection)', required: false }),
  };

  static flags = {
    ...DirectCommand.siteFlags,
    ...contentFlags,
    expect: Flags.string({ helpValue: 'preview-release', description: 'publish only if the reviewed preview (its sr_… release ID, printed by `preview` and `site status`; on a branch host, the X-Publish-Expect value sr_…@cd_…), its source snapshots and the live code are unchanged and are the pair you saw; required on sites with snapshot sources' }),
    ...collectionFlag(
      'publish the lookup of this collection (several allowed) as the reviewed preview has it, with the named ' +
        'pages or alone; needs --expect',
    ),
    ...waitFlags,
    ...outputFlags,
    ...timingsFlag,
  };

  async run(): Promise<void> {
    const { flags, argv } = await this.parse(Publish);
    if (argv.length === 0 && !flags.collection) {
      this.error('Name the pages to publish, or a collection with --collection.', { exit: 2 });
    }
    await runContentCommand('publish', argv.map(String), flags);
  }
}
