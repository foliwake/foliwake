// What the owner is told about newer engines. It says only what the list of releases, the position of the running
// build and the image it follows show together; what is not known is left out or called unknown.
import type { EngineRelease, ReleaseFeed } from './feed.js';
import type { Followed } from './followed-image.js';

export type NamedRelease = Pick<EngineRelease, 'number' | 'date' | 'notes'>;

export type Advice =
  | { kind: 'update'; command: string }
  /** `brings`: what the command installs; null: no newer release of this line is known. */
  | { kind: 'line'; line: string; command: string; brings: { number: string; hasSecurity: boolean } | null }
  | { kind: 'main' }
  | { kind: 'pinned'; to: string }
  /** The image cannot be compared: the notice says that a release exists, and no more. */
  | { kind: 'unknown' };

export interface EngineNotice {
  newest: NamedRelease;
  /** Among the releases after the running build; `unknown`: not all of them are listed, or it cannot be compared. */
  breaking: 'yes' | 'no' | 'unknown';
  /** The newest security release, when the running build does not contain it. */
  security: NamedRelease | null;
  advice: Advice;
}

const named = ({ number, date, notes }: EngineRelease): NamedRelease => ({ number, date, notes });

function breakingAfter({ releases, complete }: ReleaseFeed, position: number): EngineNotice['breaking'] {
  const later = releases.filter((release) => release.position > position);
  if (later.some(({ breaking }) => breaking)) return 'yes';
  return complete || later.length < releases.length ? 'no' : 'unknown';
}

function lineAdvice(
  { releases, latestSecurity }: ReleaseFeed,
  position: number,
  { line, instance }: Extract<Followed, { kind: 'line' }>,
): Advice {
  const newest = releases.find(({ number }) => number.startsWith(`${line}.`));
  const isNewer = newest !== undefined && newest.position > position;
  const hasSecurity = isNewer && newest.position >= (latestSecurity?.position ?? 0);
  const brings = isNewer ? { number: newest.number, hasSecurity } : null;
  return { kind: 'line', line, command: updateCommand(instance), brings };
}

const updateCommand = (instance: string): string => `foliwake docker update ${instance}`;

function adviceFor(feed: ReleaseFeed, position: number, followed: Exclude<Followed, { kind: 'unknown' }>): Advice {
  if (followed.kind === 'latest') return { kind: 'update', command: updateCommand(followed.instance) };
  return followed.kind === 'line' ? lineAdvice(feed, position, followed) : followed;
}

/** The notice; null when the running build has the newest release. `position`: of the running build, null: unknown. */
export function noticeOf(feed: ReleaseFeed, position: number | null, followed: Followed): EngineNotice | null {
  const [newest] = feed.releases;
  if (position !== null && position >= newest.position) return null;
  if (position === null || followed.kind === 'unknown') {
    return { newest: named(newest), breaking: 'unknown', security: null, advice: { kind: 'unknown' } };
  }
  const { latestSecurity } = feed;
  const isMissed = latestSecurity !== null && latestSecurity.position > position;
  return {
    newest: named(newest),
    breaking: breakingAfter(feed, position),
    security: isMissed ? named(latestSecurity) : null,
    advice: adviceFor(feed, position, followed),
  };
}
