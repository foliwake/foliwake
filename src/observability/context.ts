// The one way to say what the current work is about. withContext() sets the
// same identifiers as labels of the active timing report (./timings.ts) and as
// properties of every log record written inside it (LogTape implicit
// contexts); both follow the async flow, so nested calls inherit them and no
// call site passes keys by hand. A site's private values may be given too:
// they are never a field, only what the log sink scrubs (./scope.ts).
import { withContext as withLogContext } from '@logtape/logtape';

import { vettingErrors } from './attributes.js';
import { ensureLogging } from './logging.js';
import { type ContextField, type PrivateValues, runInScope } from './scope.js';
import { SAFE_LABEL, timingLabel } from './timings.js';

/** Identifiers only (SAFE_LABEL: IDs and revisions); any other value is recorded as "invalid". */
export type ContextFields = Partial<Record<ContextField, string | null>>;

/**
 * Runs `fn` with `fields` as timing labels and log properties, and `privateValues` scrubbed from
 * its logs (null: the enclosing context's; `unreadable`: every logged value is withheld).
 */
export function withContext<T>(fields: ContextFields, fn: () => T, privateValues: PrivateValues | null = null): T {
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === 'string') safe[name] = SAFE_LABEL.test(value) ? value : 'invalid';
  }
  ensureLogging();
  // The labels inside the scope: a span attribute is checked against the site's private values (./attributes.ts).
  return runInScope(privateValues, safe, () => {
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value === 'string') timingLabel(name, value);
    }
    // An error leaving this context is vetted here, with its site's values (a root span ends outside).
    return vettingErrors(() => withLogContext(safe, fn));
  });
}
