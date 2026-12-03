// How a running service follows the sites in the database and the server file: a writer nudges it right away over
// the local channel (src/sites/notify.ts), and a safety check every
// FOLIWAKE_SITES_RECONCILE_MS (default 60 s) catches what a nudge missed. Either
// way the service compares the store revision and the file's sha-256 and loads
// the configuration again when one moved. The file is compared as well as the
// revision: a settings write replaces the file before its revision commits, and
// a process that dies in between leaves only the file changed.
import { type Env, setting } from '@foliwake/release-formats/brand';
import { type ProjectConfig, loadProjectConfig } from './config.js';
import { listenForSiteChanges } from './notify.js';
import { serverFileRevision } from './server-file.js';
import { openSiteStore } from './store/open.js';

const DEFAULT_RECONCILE_MS = 60_000;
/** At most one check per this long, however many nudges arrive (anyone on the machine can send one). */
export const MIN_CHECK_GAP_MS = 300;

export function reconcileIntervalMs(env: Env = process.env): number {
  const value = Number(setting('SITES_RECONCILE_MS', env));
  return Number.isInteger(value) && value >= 50 ? value : DEFAULT_RECONCILE_MS;
}

/** Calls `onChange` with the configuration loaded again after each change; `onError` when it does not load. Resolves to stop. */
export async function watchStoredSites({ project, onChange, onError, env = process.env, intervalMs = reconcileIntervalMs(env), minGapMs = MIN_CHECK_GAP_MS }: { project: ProjectConfig; onChange: (next: ProjectConfig) => void; onError: (error: unknown) => void; env?: Env; intervalMs?: number; minGapMs?: number }): Promise<() => void> {
  if (!project.siteStore) return () => {};
  const store = openSiteStore(project.siteStore);
  let seen = project.sitesRevision;
  let seenFile = project.siteStore.fileRevision;
  let running: Promise<void> | null = null;
  let again = false;
  let lastStart = -Infinity;
  let trailing: NodeJS.Timeout | null = null;
  let stopped = false;
  const check = async (): Promise<void> => {
    const revision = await store.revision();
    const fileRevision = serverFileRevision(project.file);
    if (revision === seen && fileRevision === seenFile) return;
    seen = revision; // a change that does not load is reported once, not on every check
    seenFile = fileRevision;
    const next = await loadProjectConfig({ file: project.file, env });
    seen = next.sitesRevision;
    seenFile = next.siteStore?.fileRevision ?? fileRevision;
    if (!stopped) onChange(next); // a check that was running at stop() reports nothing
  };
  // One check at a time and at most one per `minGapMs`: a nudge during a check, or too soon
  // after one, runs one more check later (trailing), so a flood of datagrams costs one check
  // per gap and the last change is never missed.
  const tick = (): void => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    const wait = lastStart + minGapMs - Date.now();
    if (wait > 0) {
      trailing ??= setTimeout(() => {
        trailing = null;
        tick();
      }, wait);
      return;
    }
    lastStart = Date.now();
    running = check()
      .catch(onError)
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          tick();
        }
      });
  };
  const listener = await listenForSiteChanges(store, tick);
  const timer = setInterval(() => {
    tick();
    void listener.refresh().catch(onError);
  }, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    again = false;
    clearInterval(timer);
    if (trailing) clearTimeout(trailing);
    void listener.close();
  };
}
