// Sheet serial numbers as dates and date-times (docs/contracts/structured-content.md §5.7). A serial counts days
// since 1899-12-30; its fraction is the time of day. A date-time serial is a wall-clock time in the spreadsheet's
// time zone (Sheets API, "Date and number formats": serials "are based on the spreadsheet's timeZone"), converted
// with that zone's rules to ISO 8601 with an offset. A time a clock change skips or repeats is refused, never guessed.

const EPOCH = Date.UTC(1899, 11, 30);
const DAY = 86_400_000;
const MINUTE = 60_000;
/** 0001-01-01 and 9999-12-31 as milliseconds: the years a `date` and a `datetime` can hold. */
const FIRST = -62_135_596_800_000;
const LAST = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export type Converted = { ok: true; text: string } | { ok: false; problem: string };

const formatters = new Map<string, Intl.DateTimeFormat | null>();

/** The parts formatter of a time zone, or null when the zone is not known. */
function formatterOf(zone: string): Intl.DateTimeFormat | null {
  if (!formatters.has(zone)) {
    let formatter: Intl.DateTimeFormat | null = null;
    try {
      const fields = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' } as const;
      formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', second: 'numeric', ...fields });
    } catch {
      formatter = null;
    }
    formatters.set(zone, formatter);
  }
  return formatters.get(zone)!;
}

/** The wall-clock milliseconds of a serial (as if in UTC), or null outside the years 0001 to 9999. */
function wallOf(serial: number): number | null {
  const wall = EPOCH + Math.round(serial * DAY);
  return Number.isFinite(wall) && wall >= FIRST && wall <= LAST ? wall : null;
}

/** The offset of `zone` at the instant `utc`: the zone's wall clock minus UTC, in milliseconds. */
function offsetAt(formatter: Intl.DateTimeFormat, utc: number): number {
  const whole = Math.floor(utc / 1000) * 1000;
  const parts = Object.fromEntries(formatter.formatToParts(new Date(whole)).map((p) => [p.type, p.value]));
  const local = new Date(0);
  local.setUTCFullYear(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  local.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0);
  return local.getTime() - whole;
}

/** The instants whose wall clock in the zone is `wall`: none in a gap, two in an overlap. */
function instantsOf(formatter: Intl.DateTimeFormat, wall: number): number[] {
  const offsets = new Set([
    offsetAt(formatter, wall - DAY),
    offsetAt(formatter, wall),
    offsetAt(formatter, wall + DAY),
  ]);
  const found = new Set<number>();
  for (const offset of offsets) {
    const instant = wall - offset;
    if (offsetAt(formatter, instant) === offset) found.add(instant);
  }
  return [...found];
}

function offsetText(offset: number): string {
  if (offset === 0) return 'Z';
  const minutes = Math.abs(offset) / MINUTE;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** `YYYY-MM-DDTHH:MM:SS` of wall-clock milliseconds, with `.fff` when it has milliseconds. */
function wallText(wall: number): string {
  const iso = new Date(wall).toISOString();
  const millis = wall % 1000 === 0 ? '' : `.${iso.slice(20, 23).replace(/0+$/, '')}`;
  return `${iso.slice(0, 19)}${millis}`;
}

/** A date serial as `YYYY-MM-DD`: a whole number of days. */
export function serialDate(serial: number): Converted {
  if (!Number.isInteger(serial)) return { ok: false, problem: 'a date with a time of day (use a datetime field)' };
  const wall = wallOf(serial);
  if (wall === null) return { ok: false, problem: 'a date outside the years 0001 to 9999' };
  return { ok: true, text: new Date(wall).toISOString().slice(0, 10) };
}

/**
 * Google's custom time zone `GMT-07:00` (SpreadsheetProperties.timeZone: "a custom time zone such as GMT-07:00"
 * when the zone is not recognized): a fixed offset from UTC, east positive, as written. Null for any other text.
 */
export function fixedOffset(zone: string): number | null {
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zone);
  if (match === null) return null;
  const [hours, minutes] = [Number(match[2]), Number(match[3])];
  if (hours > 14 || minutes > 59) return null;
  return (match[1] === '-' ? -1 : 1) * (hours * 60 + minutes) * MINUTE;
}

/** A wall-clock serial in a fixed-offset zone: every wall-clock time exists exactly once. */
function fixedDatetime(serial: number, offset: number): Converted {
  const wall = wallOf(serial);
  if (wall === null) return { ok: false, problem: 'a date-time outside the years 0001 to 9999' };
  return { ok: true, text: `${wallText(wall)}${offsetText(offset)}` };
}

/** A date-time serial in the spreadsheet's time zone as ISO 8601 with that zone's offset at that time. */
export function serialDatetime(serial: number, zone: string): Converted {
  const fixed = fixedOffset(zone);
  if (fixed !== null) return fixedDatetime(serial, fixed);
  const formatter = formatterOf(zone);
  if (formatter === null) return { ok: false, problem: "the spreadsheet's time zone is not known" };
  const wall = wallOf(serial);
  if (wall === null) return { ok: false, problem: 'a date-time outside the years 0001 to 9999' };
  const instants = instantsOf(formatter, wall);
  if (instants.length === 0) return { ok: false, problem: "a time that does not exist in the spreadsheet's time zone" };
  if (instants.length > 1) return { ok: false, problem: "a time that occurs twice in the spreadsheet's time zone" };
  const offset = wall - instants[0]!;
  if (offset % MINUTE !== 0) return { ok: false, problem: 'a time whose zone offset is not whole minutes' };
  return { ok: true, text: `${wallText(wall)}${offsetText(offset)}` };
}
