// What this engine gives the open CLI (@foliwake/cli, an oclif plugin of this command): its core on this
// computer, its errors, phase timings and traces, and `dev`. Registered by main.ts before oclif loads the
// commands; the commands themselves (`site status`, `code deploy`, `dev` …) are the package's.
import path from 'node:path';

import type {
  LocalCore,
  LocalCoreOptions,
  LocalDevIo,
  LocalDevOptions,
  LocalRuntime,
} from '@foliwake/cli/local-runtime';

import type { CoreRuntime } from '../core/index.js';
import type { AssetReferences, AssetReferencesOptions } from './asset-references.js';
import { folderConfig } from './config-file.js';
import type { NamedPictures, NamedPicturesOptions } from './named-pictures.js';
import type { ProjectDrafts, ProjectDraftsOptions } from './project-drafts.js';

/** The core caller type of the contract (@foliwake/core-contract) the package's commands hold. */
type ContractCaller = LocalCore['core'];

/** The engine's core for one command: the same operations the server answers over HTTP. */
async function openCore(runtime: CoreRuntime): Promise<ContractCaller> {
  const { createOperatorCaller } = await import('../core/index.js');
  // One router, two type views: the engine's own and the contract generated from it (core-contract).
  return createOperatorCaller(runtime) as unknown as ContractCaller;
}

/** Removes a state lock left by a process that is gone; the line to print. */
async function breakLock(dbPath: string): Promise<string> {
  const { existsSync } = await import('node:fs');
  if (!existsSync(dbPath)) return 'No state lock was held.';
  const { DatabaseSync } = await import('node:sqlite');
  const { breakStateLock } = await import('../shared/state-lock.js');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const holder = breakStateLock(db);
    if (!holder) return 'No state lock was held.';
    const command = holder.command ?? 'unknown';
    return `Removed the state lock of pid ${holder.pid} on ${holder.host} (${command}, since ${holder.acquired_at}).`;
  } finally {
    db.close();
  }
}

async function open(options: LocalCoreOptions): Promise<LocalCore> {
  const { createCliRuntime } = await import('./core-runtime.js');
  const contentFolder = options.content === undefined ? null : path.resolve(process.cwd(), options.content);
  const runtime = createCliRuntime({ configFile: options.config, contentFolder, debug: options.debug });
  runtime.answersStayLocal = true; // this process prints the answers to the person who runs it
  runtime.assetLink = async (site) => (await import('./asset-link.js')).projectAssetLink(site);
  const core = await openCore(runtime);
  return {
    core,
    sites: () => runtime.sites(),
    settleDelayMs: async (site) => (await runtime.siteSettings(site)).settleDelayMs,
    breakLock: async (site) => breakLock((await runtime.siteSettings(site)).dbPath),
    close: async () => {
      const { closeCore } = await import('../core/index.js');
      await closeCore(runtime);
    },
  };
}

/** A LocalCore whose core opens on its first call (the hook's `open` answers synchronously). */
function lazyCore(options: LocalCoreOptions): LocalCore {
  let opened: Promise<LocalCore> | undefined;
  const local = () => (opened ??= open(options));
  const call = (names: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_target, key) => (typeof key === 'string' && key !== 'then' ? call([...names, key]) : undefined),
      apply: async (_target, _this, args: unknown[]) => {
        let node: unknown = (await local()).core;
        for (const name of names) node = (node as Record<string, unknown>)[name];
        return (node as (input: unknown) => unknown)(args[0]);
      },
    });
  return {
    core: call([]) as ContractCaller,
    sites: async () => (await local()).sites(),
    settleDelayMs: async (site) => (await local()).settleDelayMs(site),
    breakLock: async (site) => (await local()).breakLock(site),
    close: async () => {
      if (opened) await (await opened).close();
    },
  };
}

/** `dev`, local or remote, until Ctrl+C: as the engine's other server commands run (signal-stop.ts). */
async function dev(options: LocalDevOptions, io: LocalDevIo): Promise<number> {
  const { UsageError, describeError } = await import('./describe-error.js');
  const { flushTraces, stopOnSignals } = await import('./signal-stop.js');
  let stopped: Promise<void> | null = null;
  const onStop = (stop: () => Promise<void>) => {
    stopped = stopOnSignals({ stop, flush: flushTraces, exit: (code) => process.exit(code), warn: io.warn });
  };
  try {
    await startDevServer(options, io, onStop);
    if (stopped) await stopped;
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.warn(error.message);
      return 2;
    }
    io.warn(`Error: ${describeError(error)}`);
    const stack = error instanceof Error ? (error.stack ?? String(error)) : String(error);
    io.warn(process.argv.includes('--debug') ? stack : 'Run again with --debug for details.');
    return 1;
  }
}

type OnStop = (stop: () => Promise<void>) => void;

async function startDevServer(options: LocalDevOptions, io: LocalDevIo, onStop: OnStop): Promise<void> {
  const { startDev, startRemoteDev } = await import('./process/dev.js');
  const common = { port: options.port, watch: options.watch, polling: options.polling };
  const { remote } = options;
  if (!remote) {
    const local = { ...common, content: options.content, config: options.config, site: options.site };
    return startDev(local, io.log, io.warn, onStop);
  }
  const remoteOptions = {
    ...common,
    remote: remote.target,
    remoteUrl: remote.url,
    remoteConfig: remote.config,
    remoteAuthEnv: remote.authEnv,
    remoteAuthUser: remote.authUser,
  };
  return startRemoteDev(remoteOptions, io.log, onStop);
}

/** `create` wrote a project in `folder`: its configuration is trusted here (config-trust.ts), as the engine's did. */
async function created(folder: string): Promise<string | null> {
  const { existsSync } = await import('node:fs');
  const { CONFIG_FILE_NAME } = await import('../sites/config.js');
  const { trustConfig } = await import('../shared/config-trust.js');
  const file = path.join(folder, CONFIG_FILE_NAME);
  if (!existsSync(file)) return null;
  try {
    trustConfig(file, process.env);
    return null;
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
    return `Trust FAILED (${reason}): run \`foliwake config trust\` in the folder before \`foliwake dev\`.`;
  }
}

/** What this engine gives beyond the interface of the package it is built with; a newer package finds it by name. */
interface EngineRuntime extends LocalRuntime {
  /** Where the working files of a project name items of the media catalog. */
  namedPictures(options: NamedPicturesOptions): Promise<NamedPictures>;
  /** Whether every `asset:` reference in the working files leads to something its place can use. */
  assetReferences(options: AssetReferencesOptions): Promise<AssetReferences>;
  /** Where the draft pictures of a project are; null without a configuration. */
  projectDrafts(options: ProjectDraftsOptions): Promise<ProjectDrafts | null>;
}

export const engineRuntime: EngineRuntime = {
  folderConfig: (cwd) => folderConfig(cwd) !== null,
  open: lazyCore,
  failure: async (error) => {
    const { toCoreFailure } = await import('../core/index.js');
    const { SourceError } = await import('../sources/config.js');
    const { coreError, cause } = toCoreFailure(error);
    // Printed to the person who runs this command, on the computer that holds the sources: with the folders.
    if (cause instanceof SourceError && cause.shown !== null) {
      return { coreError: { ...coreError, message: cause.message }, cause };
    }
    return { coreError, cause };
  },
  timed: async (name, options, fn) => {
    const { timedCommand } = await import('../observability/cli-timings.js');
    return timedCommand(name, options, fn);
  },
  traced: async (name, fn) => {
    const { traceEntry } = await import('../observability/traces.js');
    return traceEntry(name, fn);
  },
  dev,
  created,
  namedPictures: async (options) => (await import('./named-pictures.js')).namedPictures(options),
  assetReferences: async (options) => (await import('./asset-references.js')).assetReferences(options),
  projectDrafts: async (options) => (await import('./project-drafts.js')).projectDrafts(options),
};
