// What the log says of refused grants. Anybody can send the header, so each site has one line a minute for each reason,
// with the number of those that were not told. A line has the path and the reason, and nothing of the grant.
import type { Log } from './options.js';
import { type GrantProblem, MAX_GRANT_BYTES } from './reader-grant.js';

export type GrantRefusal = GrantProblem | 'other-right';

export type RefusalLog = (path: string, refusal: GrantRefusal) => void;

export const REFUSAL_LOG_INTERVAL_MS = 60_000;

const REASONS: Readonly<Record<GrantRefusal, string>> = {
  form: `the header is not one JWT of at most ${MAX_GRANT_BYTES} bytes`,
  key: 'it does not name ES256 and a key that is listed for this site',
  signature: 'its signature is not that of the key it names',
  issuer: 'it has another issuer',
  audience: 'it is for another site, channel or use',
  time: 'its time is over, still to come, missing or too long',
  path: 'it is for another address',
  right: 'it names no right',
  'other-right': 'the page is closed by another right',
};

interface Told {
  at: number;
  /** How many like it came since that line. */
  untold: number;
}

export function createRefusalLog(log: Log): RefusalLog {
  const lastTold = new Map<GrantRefusal, Told>();
  return (path, refusal) => {
    const now = Date.now();
    const last = lastTold.get(refusal);
    if (last !== undefined && now - last.at < REFUSAL_LOG_INTERVAL_MS) {
      last.untold += 1;
      return;
    }
    lastTold.set(refusal, { at: now, untold: 0 });
    const more = last !== undefined && last.untold > 0 ? ` (and ${last.untold} more since the last such line)` : '';
    log(`[origin] ${path}: grant refused, ${REASONS[refusal]}${more}`);
  };
}
