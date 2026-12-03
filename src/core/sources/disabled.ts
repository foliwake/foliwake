// A disabled source (`enabled: false`, `sources.disable`) is not synced or pushed: a request that names
// it is refused before an operation is accepted. A sync of every source skips it instead.
import type { SourceConfig } from '../../sources/config.js';
import { refusal } from '../errors.js';

export function refuseDisabled(source: Pick<SourceConfig, 'enabled'>): void {
  if (source.enabled) return;
  throw refusal(
    'SOURCE_DISABLED',
    'refused',
    'This source is disabled: it is not synced. Enable it first (foliwake source enable).',
  );
}
