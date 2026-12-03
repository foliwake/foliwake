import { Flags } from '@oclif/core';

import { DirectCommand } from '../DirectCommand.js';

export default class Admin extends DirectCommand {
  static summary = 'Local configuration dashboard on 127.0.0.1 (default port 8099)';

  static description = 'A server process, not a core operation: the dashboard for one configuration file, on loopback only, with sign-in by account, until Ctrl+C. The dashboard itself calls core.';

  static examples = ['<%= config.bin %> admin --config foliwake.config.json', '<%= config.bin %> admin --config new.config.json --create --port 0'];

  static flags = {
    ...DirectCommand.configFlag,
    port: Flags.integer({ min: 0, max: 65535, description: 'port to listen on (default 8099; 0 picks a free one)' }),
    create: Flags.boolean({ description: 'allow a configuration file that does not exist yet (the first saved site creates it)' }),
    'history-port': Flags.integer({ min: 0, max: 65535, description: 'loopback port of the read-only website history listener (default 8097; 0 picks a free one)' }),
    'history-domain': Flags.string({ description: 'local override of the history host domain (default addresses.historyDomain, else history.localhost)' }),
    'drafts-dir': Flags.string({ description: 'where unfinished "Add site" setups are kept (default $FOLIWAKE_ADMIN_DRAFTS_DIR, else .<config file name>.admin-drafts next to the configuration; created 0700)' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Admin);
    const { startAdmin } = await import('../process/admin.js');
    await startAdmin({ config: flags.config, port: flags.port, create: flags.create, historyPort: flags['history-port'], historyDomain: flags['history-domain'], draftsDir: flags['drafts-dir'] }, (line) => this.log(line), (stop) => this.stopOnSignal(stop));
  }
}
