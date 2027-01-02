// The `readers` setting of site.yaml: the one right that a page's closed blocks can ask for.
//
//   readers:
//     right: club.read      # authors write `:::explanation {access=club.read}`
//
// The engine gives a right no meaning of its own: it compares names. Who holds it is decided where the site is served.
import { describeNode, isMap, isPair, isScalar } from './yaml.js';

/** A release whose settings have `readers` needs a reader of this level: an older one does not know closed blocks. */
export const READERS_LEVEL = 2;

export interface ReadersSetting {
  /** The right of the site's closed blocks. */
  right: string;
}

const RIGHT_MAX_LENGTH = 64;
const RIGHT_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const RIGHT_RULE = `a name of lower-case words joined by dots, such as club.read (at most ${RIGHT_MAX_LENGTH} characters)`;

type Report = (node: unknown, message: string) => void;

/** Why `value` cannot name a right (null: it can). */
export function rightProblem(value: unknown): string | null {
  const isRight = typeof value === 'string' && value.length <= RIGHT_MAX_LENGTH && RIGHT_PATTERN.test(value);
  return isRight ? null : `must be ${RIGHT_RULE}`;
}

const scalarOf = (node: unknown): unknown => (isScalar(node) ? node.value : undefined);

/** The value of the key `readers`. The caller drops the result when anything was reported. */
export function readReaders(node: unknown, report: Report): ReadersSetting {
  if (!isMap(node)) {
    report(node, `readers must be a mapping with \`right\`, found ${describeNode(node)}`);
    return { right: '' };
  }
  let right: unknown;
  for (const pair of node.items) {
    if (!isPair(pair)) continue;
    const key = scalarOf(pair.key);
    if (key === 'right') right = scalarOf(pair.value);
    else report(pair.key, `readers: unknown key ${JSON.stringify(key ?? null)}; allowed: right`);
  }
  const problem = rightProblem(right);
  if (problem === null) return { right: right as string };
  report(node, `readers.right ${problem}, found ${JSON.stringify(right ?? null)}`);
  return { right: '' };
}
