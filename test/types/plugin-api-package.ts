// The plugin API types that moved into @foliwake/plugin-api keep their shapes: the parts that were
// anonymous object types before (descriptor capabilities and help, operation limits, page results) are
// still plain object types, so they stay assignable to `Record<string, unknown>` as before, and the
// engine entry `foliwake/plugin-api` re-exports the same types.
import type * as packageApi from '@foliwake/plugin-api';

import type * as engineApi from '../../src/sources/plugin-api.js';

type Loose = Record<string, unknown>;

export function looseShapes(descriptor: engineApi.PluginDescriptor, op: engineApi.OperationContext): Loose[] {
  return [descriptor.capabilities, descriptor.help, op.limits];
}

export function loosePage(page: engineApi.PageResult): Loose {
  return page;
}

export type SameDescriptor = engineApi.PluginDescriptor extends packageApi.PluginDescriptor ? true : never;
export type SamePlugin = engineApi.SourcePlugin extends packageApi.SourcePlugin ? true : never;
export type SameSession = engineApi.SourceSession extends packageApi.SourceSession ? true : never;
