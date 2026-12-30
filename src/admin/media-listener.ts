// The files of Media at the dashboard's listener (src/http/session-media.ts), with the checks of large files. A server
// whose API listener takes files too gives both the same checks and closes them itself; else they are opened here.
import type { CoreRuntime } from '../core/index.js';
import { openLargeChecks } from '../http/open-large-checks.js';
import { isUploadCancel, sessionMediaRoutes } from '../http/session-media.js';
import { ApiError } from './errors.js';
import type { AdminOptions } from './server-options.js';

export function openMediaListener(runtime: CoreRuntime, options: Pick<AdminOptions, 'filesLimits' | 'largeChecks'>) {
  const largeChecks = options.largeChecks ?? openLargeChecks(runtime);
  return {
    handle: sessionMediaRoutes({ runtime, limits: options.filesLimits, largeChecks }),
    /** Ends the checks that were opened here. */
    close: async () => {
      if (options.largeChecks === undefined) await largeChecks.close();
    },
  };
}

const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT']);

/** Refuses a method no route of the dashboard has. `DELETE` has one use: to cancel an upload. */
export function requireMethod(method: string, pathname: string): void {
  if (METHODS.has(method) || isUploadCancel(method, pathname)) return;
  throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
}
