// API types: a source taken out of a site for good. The plan is core's own schema (types only: none of it is bundled);
// `retired` is the part of `sources.list` the dashboard reads.
import type { RemoveAnswer } from '../../../src/core/sources/remove-schema';

/** What would happen, or what is left to do (`sources.removePlan`, and what `sources.remove` answers). */
export type RemovePlan = RemoveAnswer;

/** What the shown plan is about; sent back exactly as it came. */
export type RemovalExpect = RemovePlan['expect'];
export type RemovalRefusal = RemovePlan['refusals'][number];
export type RemovalWarning = RemovePlan['warnings'][number];

/** A source taken out for good, whether or not anything is left to do. */
export interface RetiredSource {
  id: string;
  plugin: string;
  at: string;
}

export interface SourcesList {
  site: string;
  retired?: RetiredSource[];
}
