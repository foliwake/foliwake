import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../DirectCommand.js';

export default class Serve extends DirectCommand {
  static summary = 'Serve published content: live (8080), preview (8081) or all';

  static description = 'A server process, not a core operation: every configured site on the shared live and preview listeners, read from their stores, until Ctrl+C. Preview needs the preview token; beyond loopback it needs TLS.';

  static examples = ['<%= config.bin %> serve live', '<%= config.bin %> serve preview', '<%= config.bin %> serve all', '<%= config.bin %> serve all --live-port 9080 --preview-port 9081'];

  static args = { target: Args.string({ description: 'which listeners', options: ['live', 'preview', 'all'], required: true }) };

  static flags = {
    ...DirectCommand.configFlag,
    port: Flags.integer({ min: 0, max: 65535, description: 'port to listen on (`serve live` or `serve preview`)' }),
    'live-port': Flags.integer({ min: 0, max: 65535, description: 'live port for `serve all` (default 8080)' }),
    'preview-port': Flags.integer({ min: 0, max: 65535, description: 'preview port for `serve all` (default 8081)' }),
    'preview-host': Flags.string({ description: 'bind preview beyond loopback (requires --tls-cert, --tls-key and a preview token)' }),
    'tls-cert': Flags.string({ description: 'PEM certificate for HTTPS preview' }),
    'tls-key': Flags.string({ description: 'PEM private key for HTTPS preview' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(Serve);
    const { startServe } = await import('../process/serve.js');
    const target = args.target === 'live' || args.target === 'preview' ? args.target : 'all';
    await startServe(
      { target, config: flags.config, port: flags.port, livePort: flags['live-port'], previewPort: flags['preview-port'], previewHost: flags['preview-host'], tlsCert: flags['tls-cert'], tlsKey: flags['tls-key'] },
      { log: (line) => this.log(line), warn: (line) => this.logToStderr(line), onStop: (stop) => this.stopOnSignal(stop) },
    );
  }
}
