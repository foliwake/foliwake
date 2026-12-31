// API types: newer releases of the engine. Re-exported by ../types.ts.

/**
 * What the server can say of newer engines. `none`: this process never checks. The times are those of GitHub's last
 * good answer; `since` null: there was none yet. `unreadable` is the dashboard's own word, never the server's: it could
 * not read any of this.
 */
export type EngineStatus =
  | { state: 'none' }
  | { state: 'off' }
  | { state: 'known'; asOf: string }
  | { state: 'unknown'; since: string | null }
  | { state: 'unreadable' };

export interface EngineRelease {
  number: string;
  /** `2027-01-12` */
  date: string;
  /** The address of its notes on GitHub. */
  notes: string;
}

/** What fits the image that the server follows (src/engine-updates/notice.ts). */
export type EngineAdvice =
  | { kind: 'update'; command: string }
  | { kind: 'line'; line: string; command: string; newest: { number: string; hasSecurity: boolean } | null }
  | { kind: 'main' }
  | { kind: 'pinned'; to: string }
  | { kind: 'unknown' };

export interface EngineNotice {
  newest: EngineRelease;
  breaking: 'yes' | 'no' | 'unknown';
  /** The newest security release, when the running engine does not contain it. */
  security: EngineRelease | null;
  advice: EngineAdvice;
}

/** `GET /api/engine-updates`: for accounts with authority over the installation. */
export interface EngineUpdatesView {
  status: EngineStatus;
  notice: EngineNotice | null;
}
