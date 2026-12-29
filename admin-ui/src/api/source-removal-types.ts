// API types: a source taken out of a site for good (`sources.removePlan`, `sources.remove` and the `retired` of
// `sources.list`; src/core/sources/remove-schema.ts).

export type RemovalNext = 'blocked' | 'remove' | 'preview' | 'wait' | 'done';

/** What the shown plan is about; sent back exactly as it came. */
export interface RemovalExpect {
  revision: string;
  preview: string | null;
  /** Lost removals that would be written back, and nothing else; empty: it is about this source. */
  repair: string[];
}

export interface RemovalPage {
  id: string;
  path: string;
}

export interface RemovalRefusal {
  code: string;
  message: string;
  /** The first pages it is about; `more`: how many others. */
  pages: RemovalPage[];
  more: number;
}

export interface RemovalWarning {
  code: string;
  message: string;
}

/** What would happen, or what is left to do. */
export interface RemovePlan {
  site: string;
  source: string;
  plugin: string;
  next: RemovalNext;
  expect: RemovalExpect;
  /** Absent: it was not taken out yet. */
  retired?: { at: string; by: string };
  inSettings: boolean;
  pages: { live: number; previewOnly: number; owned: number };
  /** Absent before the removal. */
  preview?: { release: string | null; problem: string | null; checked: boolean };
  files: { snapshots: number; bytes: number; removableAfter: string | null };
  /** Names of credentials only this source uses. */
  credentials: string[];
  refusals: RemovalRefusal[];
  warnings: RemovalWarning[];
}

/** A source taken out for good, whether or not anything is left to do. */
export interface RetiredSource {
  id: string;
  plugin: string;
  at: string;
}

/** The part of `sources.list` the dashboard reads. */
export interface SourcesList {
  site: string;
  retired?: RetiredSource[];
}
