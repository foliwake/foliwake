// Shared state of the signed-in dashboard: project, plugin registry, CDN
// providers, the selected site, session-local check results and the outcome
// of the last save. Writes go through `saveSite` / `saveShared`, which
// implement validate → save with revision → reload, and map the API's error
// codes to outcomes the screens render.
import { createContext, useContext } from 'react';

import { ApiError, type AdminApi } from './api/client';
import type {
  CdnProvidersView,
  CheckResult,
  PluginRegistryView,
  ProjectView,
  RawSiteConfig,
  SaveResponse,
  SharedSettings,
  SiteStatus,
  SiteView,
  StorageWriteResult,
} from './api/types';

export type SaveOutcome =
  | { kind: 'saved'; response: SaveResponse }
  | { kind: 'invalid'; code?: string; fields: Record<string, string>; problems: string[] }
  | { kind: 'conflict'; currentRevision?: string | undefined }
  | { kind: 'error'; message: string };

export interface SavedNotice {
  response: SaveResponse;
  /** What was saved, for the notice heading. */
  what: string;
  /** The file already had these values: nothing was written. */
  unchanged?: boolean;
}

export type CheckRun =
  | { state: 'running' }
  | { state: 'done'; result: CheckResult | StorageWriteResult }
  | { state: 'failed'; code: string; message: string };

export interface AppState {
  api: AdminApi;
  /** The signed-in account has installation authority: it is the installation's owner (moves and resets storage). */
  owner: boolean;
  project: ProjectView;
  plugins: PluginRegistryView;
  /** False when the server reports no content-source integration (ProjectView.features). */
  sourcesAvailable: boolean;
  /** Why sources are unavailable (shown to the operator). */
  sourcesReason: string;
  cdn: CdnProvidersView;
  reloadAll: () => Promise<void>;
  /**
   * Reads the settings and this site again without drawing the screen anew: open drafts stay. False: another site is
   * open by now. Throws when they cannot be read.
   */
  refreshInPlace: (siteId: string) => Promise<boolean>;
  site: SiteView | null;
  siteError: string | null;
  reloadSite: () => Promise<void>;
  status: Record<string, SiteStatus | { loading: true } | { error: string }>;
  loadStatus: (siteId: string) => Promise<void>;
  checks: Record<string, CheckRun>;
  runCheck: (key: string, run: () => Promise<CheckResult | StorageWriteResult>) => Promise<void>;
  saved: Record<string, SavedNotice | undefined>;
  dismissSaved: (key: string) => void;
  /** `baseRevision`: the configuration revision the form's draft was started from (default: the loaded one). */
  saveSite: (siteId: string | null, site: RawSiteConfig, what: string, baseRevision?: string | null, onWritten?: () => void) => Promise<SaveOutcome>;
  saveShared: (shared: SharedSettings) => Promise<SaveOutcome>;
  toast: (message: string) => void;
  /** Goes to a hash; `replace` swaps the current history entry (closing a drawer, redirects). */
  navigate: (hash: string, options?: { replace?: boolean }) => void;
}

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const state = useContext(AppContext);
  if (!state) throw new Error('useApp outside AppContext');
  return state;
}

/** Maps an API error of a write to a SaveOutcome. */
export function outcomeFromError(error: unknown): SaveOutcome {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.code === 'CONFIG_CONFLICT') return { kind: 'conflict', currentRevision: error.currentRevision };
    if (error.status === 422 || error.status === 400) {
      const problems = Object.keys(error.fields).length > 0 ? [] : [error.message];
      return { kind: 'invalid', code: error.code, fields: error.fields, problems };
    }
    return { kind: 'error', message: `${error.message} (${error.code})` };
  }
  return { kind: 'error', message: error instanceof Error ? error.message : 'Unexpected error.' };
}

/** Field errors whose path starts with `prefix` (prefix removed), and the rest as plain problems. */
export function splitFieldErrors(fields: Record<string, string>, prefix: string, knownPaths?: (path: string) => boolean): { mine: Record<string, string>; other: string[] } {
  const mine: Record<string, string> = {};
  const other: string[] = [];
  for (const [path, message] of Object.entries(fields)) {
    if (path === prefix || path.startsWith(`${prefix}.`) || prefix === '') {
      const rest = prefix === '' ? path : path.slice(prefix.length + 1);
      if (!knownPaths || knownPaths(rest)) {
        mine[rest] = message;
        continue;
      }
    }
    other.push(`${path}: ${message}`);
  }
  return { mine, other };
}
