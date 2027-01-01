// What the dashboard says of the pages that `languages` of the site code leaves out (releases-delivery.md §3.9): the
// fields of an operation's result as lines among its warnings, since the dashboard shows those as text.
import { type LeftOutReport, leftOutLines } from '@foliwake/release-formats/language-changes';

/** A result that may say so. */
interface Reported {
  leftOutLanguages?: LeftOutReport | undefined;
}

/** The lines for a result; none when it leaves no page out. */
export function leftOutLinesOf({ leftOutLanguages }: Reported): string[] {
  return leftOutLanguages ? leftOutLines(leftOutLanguages) : [];
}

/** The outcome of a preview or publication with these lines among its warnings. */
export function withLeftOutLines<Outcome extends { result: Reported; warnings: string[] }>(outcome: Outcome): Outcome {
  return { ...outcome, warnings: [...outcome.warnings, ...leftOutLinesOf(outcome.result)] };
}

/** The result of a code release or rollback with these lines among its warnings. */
export function withLeftOutWarnings<Result extends Reported & { warnings: string[] }>(result: Result): Result {
  return { ...result, warnings: [...result.warnings, ...leftOutLinesOf(result)] };
}
