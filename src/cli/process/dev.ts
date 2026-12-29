// `foliwake dev`: the working files with live diagnostics, and `dev --remote`: the deployed
// site's content with this checkout's code. Server processes, not core operations: the dev
// server checks pages itself (src/server).
import { rmSync } from 'node:fs';
import path from 'node:path';

import { BRAND } from '@foliwake/release-formats/brand';
import type { DraftsFolder } from '../../catalog/index.js';
import { propertyOf } from '../../publish/records.js';
import { type Site, chooseSite } from '../../sites/config.js';
import { isWorkingFolder } from '../../sources/snapshots.js';
import { loadProject } from '../config-file.js';
import { UsageError } from '../describe-error.js';
import { type OnStop, closed } from '../signal-stop.js';

const C = BRAND.command;
const DEV_WATCH_RESCAN_MS = 1000;

export interface DevOptions {
  port?: number | undefined;
  content?: string | undefined;
  watch?: boolean | undefined;
  /** --watch-polling (true) or --no-watch-polling (false); undefined: the platform default. */
  polling?: boolean | undefined;
  config?: string | undefined;
  site?: string | undefined;
}

export interface RemoteDevOptions {
  remote: 'preview' | 'live';
  port?: number | undefined;
  watch?: boolean | undefined;
  polling?: boolean | undefined;
  remoteUrl?: string | undefined;
  remoteConfig?: string | undefined;
  remoteAuthEnv?: string | undefined;
  remoteAuthUser?: string | undefined;
}

/** What the command does on Ctrl+C or SIGTERM. */

const liveReloadOf = ({ watch, polling }: { watch?: boolean | undefined; polling?: boolean | undefined }) => (watch === true ? (polling === undefined ? true : { polling }) : false);

/** `dev --remote [preview|live]`: reads ./foliwake.remote.json (or --remote-url) and the named password variable only. */
export async function startRemoteDev(options: RemoteDevOptions, log: (line: string) => void, onStop: OnStop): Promise<void> {
  const cwd = process.cwd();
  const { RemoteConfigError, readRemoteCredential, redactor, resolveRemoteTarget } = await import('../../server/remote-config.js');
  let target: Awaited<ReturnType<typeof resolveRemoteTarget>>;
  let credential: ReturnType<typeof readRemoteCredential>;
  try {
    target = await resolveRemoteTarget(
      {
        channel: options.remote,
        ...(options.remoteUrl === undefined ? {} : { url: options.remoteUrl }),
        ...(options.remoteConfig === undefined ? {} : { configFile: options.remoteConfig }),
        ...(options.remoteAuthEnv === undefined ? {} : { authEnv: options.remoteAuthEnv }),
        ...(options.remoteAuthUser === undefined ? {} : { authUser: options.remoteAuthUser }),
      },
      cwd,
    );
    credential = readRemoteCredential(target, process.env);
  } catch (error) {
    if (error instanceof RemoteConfigError) throw new UsageError(error.message);
    throw error;
  }
  const { DEFAULT_PORT } = await import('../../server/server.js');
  const { startRemoteDevServer } = await import('../../server/remote-dev.js');
  const port = options.port ?? DEFAULT_PORT;
  const liveReload = liveReloadOf(options);
  let server: Awaited<ReturnType<typeof startRemoteDevServer>>;
  try {
    server = await startRemoteDevServer({ cwd, port, target, authorization: credential.authorization, redact: redactor(credential.secrets), liveReload });
  } catch (error) {
    if (propertyOf(error, 'code') === 'EADDRINUSE') throw new UsageError(`Port ${port} is already in use. Stop the other process or pass --port <n>.`);
    throw error;
  }
  const actual = propertyOf(server.address(), 'port');
  const auth = target.auth ? `user "${target.auth.username}", password from $${target.auth.passwordEnv}` : 'no credentials';
  log(`Remote ${target.channel}: ${target.origin}  (${target.from}; ${auth})`);
  log(`Local code: ${cwd} (including editor/)`);
  log(`Open http://127.0.0.1:${actual}/  (diagnostics: http://127.0.0.1:${actual}/_dev/diagnostics, blocks: http://127.0.0.1:${actual}/_dev/blocks)`);
  log(
    liveReload
      ? 'Watching local code roots (including editor/); open pages reload after changes and fetch the remote page. ' +
        'The remote site is never polled. Press Ctrl+C to stop.'
      : 'Refresh the browser to see code edits and the current remote content (or start with --watch). Press Ctrl+C to stop.',
  );
  onStop(() => closed(server));
}

/** --content wins; otherwise the site's content root (one local folder as it is; several sources combined into a private copy). */
async function openContent(options: DevOptions, config: Site, warn: (line: string) => void) {
  const { contentFolderRoot, openSiteContentRoot } = await import('../../operations/site-content.js');
  if (options.content) return contentFolderRoot(config, path.resolve(process.cwd(), options.content));
  const root = await openSiteContentRoot(config);
  if (root.provisional) warn('Note: page IDs of new pages are provisional here (the published pages were not consulted); preview/publish decide them.');
  return root;
}

/** Who answers about the media catalog items the pages name: as `page check` asks (core/content/asset-link.ts). */
async function devAssetSource(config: Site) {
  const { assetLinkOf } = await import('../../core/content/asset-link.js');
  const { projectAssetLink } = await import('../asset-link.js');
  return () => assetLinkOf({ assetLink: projectAssetLink }, config, true);
}

type Say = (line: string) => void;

/** Names the folder of draft pictures, and says when pictures are left in the usual one. */
async function sayDrafts(config: Site, drafts: DraftsFolder, log: Say, warn: Say): Promise<void> {
  const { formerDraftsOf } = await import('../../catalog/index.js');
  const { draftsLines } = await import('./dev-drafts-lines.js');
  const { notes, warnings } = draftsLines(drafts, formerDraftsOf(config));
  notes.forEach(log);
  warnings.forEach(warn);
}

export async function startDev(options: DevOptions, log: (line: string) => void, warn: (line: string) => void, onStop: OnStop): Promise<void> {
  // A local project (no storage) is enough: dev reads no store (src/sites/local-project.ts).
  const config = chooseSite(await loadProject(options.config), options.site);
  const { DEFAULT_HOST, DEFAULT_PORT, startDevServer } = await import('../../server/server.js');
  const port = options.port ?? DEFAULT_PORT;
  const content = await openContent(options, config, warn);
  const contentRoot = content.root;
  // A combined multi-source root is a private copy made now; it goes away with the process.
  const removePinned = (): void => {
    if (content.sourceRoots) rmSync(path.dirname(contentRoot), { recursive: true, force: true });
  };
  if (content.sourceRoots) {
    process.once('exit', removePinned);
    log('Several content sources: serving the folders as pinned now; restart to pick up edits.');
  }
  try {
    const liveReload = liveReloadOf(options);
    // fs.watch can stay silent (some sandboxes, network folders): with --watch the periodic rescan
    // of the local content folder is at most 1 s apart so edits still reload promptly.
    const rescanIntervalMs = liveReload ? Math.min(config.rescanIntervalMs, DEV_WATCH_RESCAN_MS) : config.rescanIntervalMs;
    const roots = { contentRoot, mapper: content.mapper, sourceRoots: content.sourceRoots, data: config.data ?? null };
    const watching = { port, watch: true, rescanIntervalMs, liveReload };
    const { devCollections } = await import('../../collections/dev-inputs.js');
    const collections = devCollections(config, options.content ? contentRoot : null);
    const assetSource = await devAssetSource(config);
    const drafts = (await import('../../catalog/index.js')).draftsFolderOf(config);
    const { siteReading } = await import('../../collections/reading.js');
    const redirectReading = siteReading(config);
    if (options.content) {
      const { folderTables } = await import('../../collections/table-source.js');
      redirectReading.tables = () => folderTables(contentRoot);
    }
    const inputs = { ...roots, collections, assetSource, drafts, redirectReading };
    const server = await startDevServer({ cwd: config.codeRoot, ...inputs, ...watching });
    const actual = propertyOf(server.address(), 'port');
    log(`Working files: http://${DEFAULT_HOST}:${actual}/  (diagnostics: http://${DEFAULT_HOST}:${actual}/_dev/diagnostics, blocks: http://${DEFAULT_HOST}:${actual}/_dev/blocks)`);
    await sayDrafts(config, drafts, log, warn);
    if (liveReload === false) log('Edit files and refresh the browser (or start with --watch to reload automatically). Press Ctrl+C to stop.');
    else {
      const snapshot = !options.content && config.sources.length === 1 && !isWorkingFolder(config.sources[0]);
      const contentNote = content.sourceRoots
        ? ' Content is a copy pinned at start (several sources): restart to pick up content edits.'
        : snapshot
          ? ` Content is the snapshot of source "${config.sources[0].id}" selected at start: restart after \`${C} source sync\` to serve a newer one.`
          : '';
      log(
        'Watching local code roots (including editor/) and the content folder; ' +
        `open pages reload after changes.${contentNote} Press Ctrl+C to stop.`,
      );
    }
    // The pinned copy goes right away on Ctrl+C, before waiting for open connections.
    onStop(() => {
      removePinned();
      return closed(server);
    });
  } catch (error) {
    removePinned();
    if (propertyOf(error, 'code') === 'EADDRINUSE') throw new UsageError(`Port ${port} is already in use. Stop the other process or pass --port <n>.`);
    throw error;
  }
}

