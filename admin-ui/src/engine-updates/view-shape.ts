// Whether an answer about newer engines is whole. A proxy may answer in place of the server, and the server may be of
// another version than an open dashboard: what the screen shows must all be there, or the answer is not used.
import type { EngineUpdatesView } from '../api/types';

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const isText: Check = (value) => typeof value === 'string';
const isFlag: Check = (value) => typeof value === 'boolean';
const isTime: Check = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isOneOf =
  (...values: string[]): Check =>
  (value) =>
    values.some((known) => known === value);
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const hasFields =
  (checks: Record<string, Check>): Check =>
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    Object.entries(checks).every(([name, check]) => check((value as Fields)[name]));

/** The one of `kinds` that the field `name` of the value names has to fit. */
const isKind =
  (name: string, kinds: Record<string, Check>): Check =>
  (value) => {
    const kind = (value as Fields | null | undefined)?.[name];
    if (typeof kind !== 'string' || !Object.hasOwn(kinds, kind)) return false;
    return Boolean(kinds[kind]?.(value));
  };

const isRelease = hasFields({ number: isText, date: isTime, notes: isText });

const isAdvice = isKind('kind', {
  update: hasFields({ command: isText }),
  line: hasFields({
    line: isText,
    command: isText,
    newest: orNull(hasFields({ number: isText, hasSecurity: isFlag })),
  }),
  main: () => true,
  pinned: hasFields({ to: isText }),
  unknown: () => true,
});

const isNotice = hasFields({
  newest: isRelease,
  breaking: isOneOf('yes', 'no', 'unknown'),
  security: orNull(isRelease),
  advice: isAdvice,
});

const isStatus = isKind('state', {
  none: () => true,
  off: () => true,
  known: hasFields({ asOf: isTime }),
  unknown: hasFields({ since: orNull(isTime) }),
});

const isWhole = hasFields({ status: isStatus, notice: orNull(isNotice) });

export const isView = (value: unknown): value is EngineUpdatesView => isWhole(value);
