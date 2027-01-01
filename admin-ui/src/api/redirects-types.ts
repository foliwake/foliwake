// What core's `redirects` procedures answer (src/core/redirects/): the check of the source tables, the rows of a
// release, and what one address answers. The dashboard reads them; rows are edited in the table in the source.

/** One configured input: a CSV file, or a tab of a Sheet. */
export interface RedirectTable {
  source: string;
  path: string;
  tab: string | null;
}

/** Where a row stands: its table and its physical row. */
export interface RowPlace extends RedirectTable {
  row: number;
}

/** What a folder rule reaches among the pages of its release, as the server counted it. */
export interface Coverage {
  pages: number;
  /** The sample was cut: read `pages` as "at least". */
  pagesAtLeast?: true;
  candidatesChecked?: number;
  examples: { source: string; destination: string | null }[];
  staying: string[];
  exceptions: string[];
  suppressed: string[];
  pagesStaying: number;
  exactWins: number;
  omitted: number;
}

export type ProblemKind = 'error' | 'omitted' | 'note';

export interface RedirectProblem {
  kind: ProblemKind;
  code: string;
  at: RowPlace;
  column: string | null;
  fix: string;
  related?: RowPlace;
  coverage?: Coverage;
}

/** `redirects.check`: the source tables as they are now, against the pages of one release. */
export interface RedirectCheck {
  release: string;
  configured: boolean;
  /** Absent from a server that does not name the tables yet. */
  tables?: RedirectTable[];
  accepted: boolean;
  message?: string;
  rows: number;
  omitted: number;
  errors: number;
  notes: number;
  skipped: { stage: string; reason: string }[];
  problems: RedirectProblem[];
  total: number;
  cursor: string | null;
}

export interface RedirectRow {
  source: string;
  /** Null: the address is gone (410). */
  destination: string | null;
  status: number;
  exactOnly: boolean;
  at: RowPlace;
  /** The folder rule as it is written; absent from a row for one address. */
  pattern?: string;
  coverage?: Coverage;
}

export interface RedirectChange {
  change: 'added' | 'replaced' | 'removed';
  before?: RedirectRow;
  after?: RedirectRow;
}

export type RowsView = 'preview' | 'live' | 'changes';

/** `redirects.list`: rows of one release, or what differs from live to the preview. */
export interface RedirectList {
  live: string | null;
  preview: string | null;
  rows: (RedirectRow | RedirectChange)[];
  /** Rows, or changes, that the access rules keep out of the list (absent from an older server). */
  withheld?: number;
  total: number;
  cursor: string | null;
}

export interface ListQuery {
  channel: RowsView;
  find?: string;
  limit?: number;
  cursor?: string;
}

/** What one address answers on a release (`redirects.testBatch`). */
export interface AddressAnswer {
  release: string;
  reason: 'page' | 'redirect' | 'gone' | 'absent' | 'unavailable';
  source: string | null;
  destination: string | null;
  status: number;
  match?: { source: string; at: RowPlace; pattern?: string };
}
