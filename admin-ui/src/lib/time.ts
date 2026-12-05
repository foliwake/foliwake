// Dates and times as the redesigned screens say them: "09:31", "3 Dec", "today 09:31", and the step
// figures of the code strip (today's events show their time, older ones their day).

export interface StepFigure {
  figure: string;
  unit: string;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "14:05" in the reader's locale, with proportional figures (DESIGN.md: the Proportional Time Rule). */
export function clock(date: Date): string {
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/** "3 Dec" (the year only when it is not this year's). */
export function day(date: Date, now: Date = new Date()): string {
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year });
}

/**
 * The figure of a step that happened at `iso`. `verb` names the event of today ("pushed", "released");
 * an older event reads "<day> since <time>". Null without a valid time.
 */
export function stepFigure(iso: string | null | undefined, verb: string, now: Date = new Date()): StepFigure | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  if (sameDay(date, now)) return { figure: clock(date), unit: `${verb} today` };
  return { figure: day(date, now), unit: `since ${clock(date)}` };
}

/** "today 09:31" or "3 Dec 14:05": a time in running text. */
export function when(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return 'at an unknown time';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return sameDay(date, now) ? `today ${clock(date)}` : `${day(date, now)} ${clock(date)}`;
}
