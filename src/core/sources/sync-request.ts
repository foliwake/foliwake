// What a new request of `sources.sync` is refused for, before it is accepted. A retry of an accepted one is not checked
// again (the executor asks only for a new one): its source may be paused by now, and its page gone.
import type { z } from 'zod';

import type { Site } from '../../sites/config.js';
import type { SourceConfig } from '../../sources/config.js';
import { findSource, isWorkingFolder } from '../../sources/snapshots.js';
import { refusal } from '../errors.js';
import { refuseDisabled } from './disabled.js';
import type { syncInput } from './sync-schema.js';
import { checkSyncScope } from './sync-scope.js';

type SyncRequest = Omit<z.output<typeof syncInput>, 'idempotencyKey'>;

function targetedSources(settings: Site, { target }: SyncRequest): SourceConfig[] {
  if (!('source' in target)) return settings.sources.filter((source) => source.enabled);
  const source = findSource(settings, target.source);
  refuseDisabled(source);
  return [source];
}

export async function checkSyncRequest(settings: Site, request: SyncRequest): Promise<void> {
  const targeted = targetedSources(settings, request);
  if (!request.allowWorkingFolder && targeted.some(isWorkingFolder)) {
    const message = 'A working-folder source is read by preview and publish directly; this client does not sync it.';
    throw refusal('SOURCE_WORKING_FOLDER', 'refused', message);
  }
  if (request.scope) await checkSyncScope(settings, targeted, request);
}
