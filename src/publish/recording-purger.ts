// The publisher's default purger (src/publish/index.ts `purger` option absent).
import type { Purger } from './purge-types.js';

/**
 * The test purger (the default when no `purger` option is given): accepts
 * every purge. Like every acknowledged purge, each one is recorded in
 * purge_log by the publisher.
 */
export function createRecordingPurger(): Purger {
  return {
    kind: 'recording',
    target: 'recording',
    async purge() {},
  };
}
