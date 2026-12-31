import { Command, Flags } from '@oclif/core';

export default class Server extends Command {
  static description = 'Run the whole server on one port: dashboard, API and CLI login, live and preview sites (the Docker image runs this)';

  static examples = [
    '<%= config.bin %> server                       # data in /data, http://localhost:8080/',
    '<%= config.bin %> server --data ./data --port 8090',
  ];

  static flags = {
    data: Flags.string({ description: 'data folder: configuration, accounts, secrets, storage (default: $FOLIWAKE_DATA_DIR, else /data)' }),
    port: Flags.integer({ description: 'the one port (default: $FOLIWAKE_PORT, else 8080)', min: 1, max: 65535 }),
    debug: Flags.boolean({ description: 'print failures with their paths on stderr' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Server);
    // First, so that the log of a start that fails names the engine too.
    const { engineIdentity } = await import('../../shared/engine-identity.js');
    this.log(`Foliwake engine ${engineIdentity().version}`);
    const { SettingsError, localStorageEndpoint, publicPortOf, serverSettings } =
      await import('../../server/one-port/settings.js');
    const { ownerSignIn, prepareDataDir } = await import('../../server/one-port/first-start.js');
    const { startOnePortServer } = await import('../../server/one-port/server.js');
    const { createCliRuntime } = await import('../core-runtime.js');
    let settings;
    let prepared;
    try {
      settings = serverSettings(process.env, { ...(flags.data ? { dataDir: flags.data } : {}), ...(flags.port ? { port: flags.port } : {}) });
      prepared = await prepareDataDir(settings);
    } catch (error) {
      if (error instanceof SettingsError) this.error(error.message, { exit: 2 });
      throw error;
    }
    const { configFile, warnings } = prepared;
    for (const warning of warnings) this.warn(warning);
    // Commands run in this process (account link, core operations) find the same configuration and origin.
    process.env.FOLIWAKE_CONFIG = configFile;
    process.env.FOLIWAKE_PUBLIC_ORIGIN = settings.publicOrigin;
    // Live and preview answer on the same public port: the dashboard's links name it, not 8080/8081.
    process.env.FOLIWAKE_PUBLIC_SITE_PORT = String(publicPortOf(settings.publicOrigin));
    // A move onto this server's disk goes to the data folder's storage, whatever new sites get.
    const localStorageRoot = localStorageEndpoint(settings.dataDir);
    const runtime = createCliRuntime({ configFile, contentFolder: null, debug: flags.debug, localStorageRoot });
    const server = await startOnePortServer({ settings, configFile, runtime }).catch(async (error: unknown) => {
      const { IntegrationConfigError } = await import('../../integration/index.js');
      // A connections file the integration refuses: name it, like a bad setting (exit 2).
      if (error instanceof IntegrationConfigError) this.error(error.message, { exit: 2 });
      throw error;
    });
    let owner;
    try {
      owner = await ownerSignIn(server.auth, settings.ownerEmail);
    } catch (error) {
      await server.close();
      if (error instanceof SettingsError) this.error(error.message, { exit: 2 });
      throw error;
    }
    const lines = [
      `Foliwake is ready at ${settings.publicOrigin}/ (listening on ${settings.listenHost}:${server.port}; data in ${settings.dataDir})`,
      `Sites: ${settings.scheme}://<site>.${settings.liveDomain}${portSuffix(settings)}/ (live) and ${settings.scheme}://<site>.${settings.previewDomain}${portSuffix(settings)}/ (preview, for signed-in accounts)`,
      `Website history: ${historyHosts(settings, server.historyDomain)} (signed-in admins, from History)`,
      ...integrationLines(server.integration),
      owner
        ? `Owner ${owner.email}: one-time sign-in link (15 minutes; a new one at every start until the owner has signed in): ${owner.link}`
        : `Sign-in link for an account: docker exec <container> foliwake account link --email <address>`,
      `CLI: foliwake login ${settings.publicOrigin}`,
    ];
    this.log(lines.join('\n'));
    // Ctrl+C or SIGTERM: no new requests, the work that runs ends, the traces are flushed, then the exit
    // (src/cli/signal-stop.ts: at most 30 s for the work; a second signal is ignored).
    const { flushTraces, stopOnSignals } = await import('../signal-stop.js');
    await stopOnSignals({ stop: () => server.close(), flush: flushTraces, exit: (code) => process.exit(code), warn: (line) => this.logToStderr(line) });
  }
}

/** The Drupal editor integration's line, when the data folder has a connections file. */
function integrationLines(integration: { connections: string[]; reviewBase: string } | null): string[] {
  if (!integration) return [];
  const names = integration.connections.join(', ');
  return [`Drupal editor integration: ${names} · API and review at ${integration.reviewBase}`];
}

function historyHosts(settings: { scheme: string; publicOrigin: string }, domain: string | null): string {
  return `${settings.scheme}://r-<release>--<site>.${domain}${portSuffix(settings)}/`;
}

function portSuffix(settings: { publicOrigin: string }): string {
  const port = new URL(settings.publicOrigin).port;
  return port ? `:${port}` : '';
}
