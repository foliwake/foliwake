// The options and the handle of the admin server (./server.ts).
import type { Server } from 'node:http';

import type { Env } from '@foliwake/release-formats/brand';
import type { ServerAuth } from '../auth/server-auth.js';
import type { EngineUpdates } from '../engine-updates/index.js';
import type { AdminHistory } from '../history/admin.js';
import type { AdminRuntimeOptions } from './code-rollout.js';
import type { LargeChecks } from '../files/upload/large-checks.js';
import type { FilesLimits } from '../http/files-limits.js';
import type { HistoryListenerOptions } from './history-start.js';

export interface AdminOptions {
  /** Absolute path of the configuration file (fixed for the process lifetime). */
  configFile: string;
  port?: number;
  /** `--create`: the file may not exist yet; the first saved site creates it. */
  create?: boolean;
  /** Opens the server's accounts and sign-in for its public origin, known once bound (src/auth/server-auth.ts). */
  openAuth: (publicOrigin: string) => Promise<ServerAuth>;
  /**
   * Where browsers reach the dashboard (behind a gateway); default http://127.0.0.1:<port>. Behind it,
   * `trustProxy`: limits key by X-Forwarded-For.
   */
  publicOrigin?: string;
  trustProxy?: boolean;
  env?: Env;
  /** Built dashboard (default: dist/admin-ui next to this module). */
  uiDir?: string;
  checkTimeoutMs?: number;
  /** Bound of one dashboard sync (default FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS, else the coordinator's 10 min). */
  syncTimeoutMs?: number;
  /**
   * Deadline of one dashboard preview/publication, queue wait included (default
   * FOLIWAKE_ADMIN_OPERATION_TIMEOUT_MS, else 15 min).
   */
  operationTimeoutMs?: number;
  /**
   * Bound of a dashboard publication's wait for its own cache refresh (default
   * FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS, else the settle delay + 30 s).
   */
  refreshTimeoutMs?: number;
  /** Website history listener (./history-start.ts); `false`: no history. */
  history?: HistoryListenerOptions | false;
  /**
   * Setup drafts directory (`--drafts-dir`; default FOLIWAKE_ADMIN_DRAFTS_DIR, else
   * `<configDir>/.<configBasename>.admin-drafts/`). Created 0700 on first use; files 0600.
   */
  draftsDir?: string;
  /** The files limits of this server process, when its API listener shares it (src/server/one-port). */
  filesLimits?: FilesLimits;
  /** The checks of large files, when the API listener shares them; whoever passes them closes them. */
  largeChecks?: LargeChecks;
  /** The installation's storage on its own disk (`file:` endpoint; the one-port server's data folder), if any. */
  localStorageRoot?: string | null;
  /** The data folder of `foliwake server`: the code checkouts in it are its own, and it cleans them. */
  dataDir?: string;
  /** The previews are behind the sign-in of this server (`foliwake server`): a signed-in reader needs no password. */
  previewSignIn?: boolean;
  /** The check for a newer engine; absent: this process has none. Whoever passes it stops it. */
  engineUpdates?: EngineUpdates;
}

export interface AdminServer {
  server: Server;
  /** The website history listener (null when disabled). */
  history: AdminHistory | null;
  /** The real path of the configuration file (symlinks resolved at start). */
  configFile: string;
  port: number;
  origin: string;
  /** Where a browser signs in. */
  signInUrl: string;
  /** Stops the cleaning of code checkouts at once; settles when its process has ended. `close` does it too. */
  stopCleaning(): Promise<void>;
  close(): Promise<void>;
}

/** What the admin's core runtime is given: the resolved configuration file and the local storage folder. */
export function runtimeOptionsOf(options: AdminOptions, configFile: string): AdminRuntimeOptions {
  return { configFile, localStorageRoot: options.localStorageRoot ?? null };
}

/** The time limits of the jobs: the caller's, else the environment's; without either, those of `Operations`. */
export function jobTimeouts(options: AdminOptions, env: Env) {
  const limit = (given: number | undefined, name: string) => given ?? (Number(env[name]) > 0 ? Number(env[name]) : 0);
  const syncTimeoutMs = limit(options.syncTimeoutMs, 'FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS');
  const operationTimeoutMs = limit(options.operationTimeoutMs, 'FOLIWAKE_ADMIN_OPERATION_TIMEOUT_MS');
  const refreshTimeoutMs = limit(options.refreshTimeoutMs, 'FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS');
  return {
    ...(syncTimeoutMs ? { syncTimeoutMs } : {}),
    ...(operationTimeoutMs ? { operationTimeoutMs } : {}),
    ...(refreshTimeoutMs ? { refreshTimeoutMs } : {}),
  };
}
