// `foliwake admin`: the local configuration dashboard, and `foliwake integration serve`: the
// editor integration API. Server processes; each opens its configuration file itself (a file the
// loader refuses, or one that does not exist yet with --create, must still open).
import { existsSync } from 'node:fs';
import path from 'node:path';

import { BRAND, setting } from '@foliwake/release-formats/brand';
import { propertyOf } from '../../publish/records.js';
import { chooseConfig } from '../config-file.js';
import { UsageError } from '../describe-error.js';
import type { OnStop } from '../signal-stop.js';

const C = BRAND.command;

export interface AdminOptions {
  config?: string | undefined;
  port?: number | undefined;
  create?: boolean | undefined;
  historyPort?: number | undefined;
  historyDomain?: string | undefined;
  draftsDir?: string | undefined;
}


function configFileFor(command: string, flag: string | undefined): string {
  const file = chooseConfig(flag)?.file;
  if (!file) throw new UsageError(`\`${C} ${command}\` needs --config <file> (or FOLIWAKE_CONFIG, or ./foliwake.config.json in this folder).`);
  return path.resolve(process.cwd(), file);
}

export async function startAdmin(options: AdminOptions, log: (line: string) => void, onStop: OnStop): Promise<void> {
  const configFile = configFileFor('admin', options.config);
  const { startAdminServer, AdminStartError, DEFAULT_ADMIN_PORT } = await import('../../admin/server.js');
  const { openServerAuth } = await import('../../auth/server-auth.js');
  const publicOrigin = setting('PUBLIC_ORIGIN');
  const requested = options.port ?? DEFAULT_ADMIN_PORT;
  const timeout = Number(setting('ADMIN_CHECK_TIMEOUT_MS') ?? 10000);
  let admin: Awaited<ReturnType<typeof startAdminServer>>;
  try {
    admin = await startAdminServer({
      configFile,
      port: requested,
      create: options.create ?? false,
      // Sign-in by account; first account: `foliwake account bootstrap`.
      openAuth: (origin) => openServerAuth({ configFile, publicOrigin: origin }),
      ...(publicOrigin === undefined ? {} : { publicOrigin }),
      trustProxy: setting('TRUST_PROXY') === '1',
      checkTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 10000,
      // Website history (read-only, loopback): --history-port / --history-domain are local overrides.
      history: { port: options.historyPort ?? 8097, portIsDefault: options.historyPort === undefined, domain: options.historyDomain ?? null },
      // Setup drafts (src/admin/drafts.ts): --drafts-dir, else FOLIWAKE_ADMIN_DRAFTS_DIR, else next to the configuration.
      ...(options.draftsDir ? { draftsDir: path.resolve(process.cwd(), options.draftsDir) } : {}),
    });
  } catch (error) {
    if (error instanceof AdminStartError) throw new UsageError(error.message);
    if (propertyOf(error, 'code') === 'EADDRINUSE') throw new UsageError(`Port ${requested} is already in use (\`--port 0\` picks a free one).`);
    throw error;
  }
  const real = admin.configFile;
  log(`Foliwake admin · configuration ${real}${real !== configFile ? ` (resolved from ${configFile})` : ''}${existsSync(real) ? '' : ' (not created yet)'}`);
  log(`Listening on 127.0.0.1:${admin.port} only. Sign in by e-mail link at ${admin.signInUrl} (no mail: \`${C} account link --email <you>\`; no account yet: \`${C} account bootstrap --email <you>\`).`);
  if (admin.history) log(`Website history (read-only, signed-in admins only): 127.0.0.1:${admin.history.port}, hosts r-<release>--<site>.${admin.history.domain}`);
  log('Content sources: check, sync, preview and publish run only when you start them (nothing on a schedule); publishing needs a reviewed preview. Git sources require a Git connector plugin.');
  log('Press Ctrl+C to stop.');
  // close() ends the dashboard's work first (src/admin/server-stop.ts); src/cli/signal-stop.ts bounds the wait, then flushes.
  onStop(() => admin.close());
}

export async function startIntegration(options: { config?: string | undefined; connections: string; port?: number | undefined }, log: (line: string) => void, onStop: OnStop): Promise<void> {
  const configFile = configFileFor('integration serve', options.config);
  const { loadProjectConfig } = await import('../../sites/config.js');
  const { loadIntegrationConfig, startIntegration: start, IntegrationConfigError } = await import('../../integration/index.js');
  const project = await loadProjectConfig({ file: configFile });
  let service: Awaited<ReturnType<typeof start>>;
  try {
    const config = await loadIntegrationConfig(path.resolve(process.cwd(), options.connections));
    service = await start({ config, project, ...(options.port !== undefined ? { port: options.port } : {}) });
  } catch (error) {
    if (error instanceof IntegrationConfigError) throw new UsageError(error.message);
    if (propertyOf(error, 'code') === 'EADDRINUSE') throw new UsageError('The integration port is already in use (`--port 0` picks a free one).');
    throw error;
  }
  log(`Foliwake integration · ${[...service.runtimes.keys()].join(', ')} · listening on ${service.origin}`);
  log(`API: ${service.origin}/integration/v1/connections/<id>/… · review: ${service.reviewBase}/<targetId>/…`);
  onStop(() => service.close());
}
