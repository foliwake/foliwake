import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class IntegrationServe extends DirectCommand {
  static summary = 'Editor integration API and review route (Drupal editor; 127.0.0.1:8095 by default)';

  static description = 'A server process, not a core operation: the editor integration API and its review route, until Ctrl+C. It calls core as the integration service.';

  static examples = ['<%= config.bin %> integration serve --config foliwake.config.json --connections integration.json', '<%= config.bin %> integration serve --config foliwake.config.json --connections integration.json --port 0'];

  static flags = {
    ...DirectCommand.configFlag,
    connections: Flags.string({ required: true, description: 'editor integration connections file (environment variable NAMES only)' }),
    port: Flags.integer({ min: 0, max: 65535, description: 'port to listen on (default 8095; 0 picks a free one)' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(IntegrationServe);
    const { startIntegration } = await import('../../process/admin.js');
    await startIntegration({ config: flags.config, connections: flags.connections, port: flags.port }, (line) => this.log(line), (stop) => this.stopOnSignal(stop));
  }
}
