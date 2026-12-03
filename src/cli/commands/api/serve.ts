
import { Command, Flags } from '@oclif/core';
import { setting } from '@foliwake/release-formats/brand';

export default class ApiServe extends Command {
  static description = 'Serve core over HTTP with account sign-in and CLI login (device code), on 127.0.0.1';

  static examples = [
    '<%= config.bin %> api serve --config foliwake.config.json',
    '<%= config.bin %> api serve --config /site/foliwake.config.json --public-origin https://foliwake.example --trust-proxy',
  ];

  static flags = {
    config: Flags.string({ description: 'project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder); sign-in state is kept beside it' }),
    port: Flags.integer({ description: 'loopback port (default 8098; 0 picks a free one)', min: 0, max: 65535 }),
    'public-origin': Flags.string({ description: 'where browsers and the CLI reach this listener, e.g. https://foliwake.example behind a gateway (default: $FOLIWAKE_PUBLIC_ORIGIN, else http://127.0.0.1:<port>)' }),
    'trust-proxy': Flags.boolean({ description: 'behind a gateway: rate limits use the last X-Forwarded-For entry as the client address' }),
    debug: Flags.boolean({ description: 'print failures with their paths on stderr' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(ApiServe);
    const { chooseConfig } = await import('../../config-file.js');
    const absoluteConfig = chooseConfig(flags.config)?.file;
    if (!absoluteConfig) this.error('api serve needs a project configuration: pass --config <file>, set FOLIWAKE_CONFIG, or run it in the folder of foliwake.config.json.', { exit: 2 });
    const publicOrigin = flags['public-origin'] ?? setting('PUBLIC_ORIGIN');

    const { createCliRuntime } = await import('../../core-runtime.js');
    const { startApiServer } = await import('../../../http/server.js');
    const { ServerAuthError, openServerAuth } = await import('../../../auth/server-auth.js');
    const log = (level: string, message: string) => {
      if (flags.debug || level === 'error') process.stderr.write(`auth ${level}: ${message}\n`);
    };
    let api;
    try {
      api = await startApiServer({
        runtime: createCliRuntime({ configFile: absoluteConfig, contentFolder: null, debug: flags.debug }),
        openAuth: (origin) => openServerAuth({ configFile: absoluteConfig, publicOrigin: origin, log }),
        ...(flags.port === undefined ? {} : { port: flags.port }),
        ...(publicOrigin === undefined ? {} : { publicOrigin }),
        trustProxy: flags['trust-proxy'],
      });
    } catch (error) {
      if (error instanceof TypeError || error instanceof ServerAuthError || (error as NodeJS.ErrnoException).code === 'EADDRINUSE') this.error((error as Error).message, { exit: 1 });
      throw error;
    }
    // One write: whoever waits for the address reads the rest with it.
    this.log([`Foliwake API on http://127.0.0.1:${api.port}/ (public origin ${api.publicOrigin})`, `Sign in from a computer: foliwake login ${api.publicOrigin}`, `No account yet: foliwake account bootstrap --email <you> --public-origin ${api.publicOrigin}`].join('\n'));
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    await api.close();
  }
}
