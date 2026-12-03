// The .env of an instance: the operator's own text, kept byte for byte and never parsed to rewrite
// it, then LAST the block the CLI owns, between two marker lines. Compose takes the last definition
// of a variable in the file, so the block's values win over anything above them; after every write
// env-verify.ts asks Compose itself what it read and puts the old files back on any difference.
// Inside the block the CLI writes its keys in one form it controls (KEY=value, or KEY='value'
// without an apostrophe, backslash or line break), so it reads them back without emulating
// Compose's .env syntax.
import { DockerUsageError } from './context.js';
import { ENV_KEYS, type EnvKey, type EnvValues } from './env-keys.js';

export const BLOCK_BEGIN = '# >>> managed by foliwake docker (do not edit inside; `foliwake docker configure` rewrites it) >>>';
export const BLOCK_END = '# <<< managed by foliwake docker <<<';
/** The first line `foliwake docker` wrote before the block existed (earlier builds of this command). */
const OLD_HEADER = '# Written by `foliwake docker`';

export interface EnvFile {
  values: EnvValues;
  /** The operator's text (all lines outside the block, in their order), exactly as in the file. */
  operator?: string;
}

const PLAIN = /^[\w@%+=:,./-]*$/;

/** A key of ours inside the block, in the one form the CLI writes. */
export function envLine(key: EnvKey, value: string): string {
  if (PLAIN.test(value)) return `${key}=${value}`;
  if (/['\\\n\r]/.test(value)) {
    throw new DockerUsageError(`The value of ${key} contains an apostrophe, a backslash or a line break; foliwake docker does not write such values.`);
  }
  // Single quotes: Compose takes the value literally (no ${…} substitution).
  return `${key}='${value}'`;
}

/** The value of a line the CLI wrote, or null when the line is not in that form. */
function ownLine(line: string): { key: EnvKey; value: string } | null {
  const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (!match || !(ENV_KEYS as readonly string[]).includes(match[1])) return null;
  const raw = match[2];
  if (PLAIN.test(raw)) return { key: match[1] as EnvKey, value: raw };
  const quoted = /^'([^'\\\n\r]*)'$/.exec(raw);
  return quoted ? { key: match[1] as EnvKey, value: quoted[1] } : null;
}

/**
 * A fast first error with a line number: a line of the operator's that starts by assigning one of
 * our keys (`KEY=`, `KEY:`, `export KEY=`). Not a full check: Compose's own reading after the write
 * (env-verify.ts) is that.
 */
function firstAssignedKey(lines: readonly string[], lineNumbers: readonly number[]): { key: string; line: number } | null {
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/.exec(lines[i]);
    if (match && (ENV_KEYS as readonly string[]).includes(match[1])) return { key: match[1], line: lineNumbers[i] };
  }
  return null;
}

const isMarker = (line: string, marker: string): boolean => line.trimEnd() === marker;
const mentions = (line: string): boolean => line.includes('managed by foliwake docker');

/**
 * The CLI's values and the operator's text. Refuses (DockerUsageError), before anything is written:
 * markers that are not one standalone BEGIN line followed by one standalone END line (inline,
 * duplicated, unclosed, out of order), a block edited by hand, and a line of the operator's that
 * starts by assigning one of our keys.
 */
export function parseEnv(text: string, where = '.env'): EnvFile {
  const lines = text.split('\n');
  const begins = lines.flatMap((line, index) => (isMarker(line, BLOCK_BEGIN) ? [index] : []));
  const ends = lines.flatMap((line, index) => (isMarker(line, BLOCK_END) ? [index] : []));
  const stray = lines.findIndex((line) => mentions(line) && !isMarker(line, BLOCK_BEGIN) && !isMarker(line, BLOCK_END));
  const malformed = (what: string) => new DockerUsageError(
    `${where}: the block managed by foliwake docker is damaged (${what}). Nothing was changed; restore ` +
    `the file, or remove the block's lines and run \`foliwake docker configure\` again.`,
  );
  if (stray !== -1) throw malformed(`line ${stray + 1} names a marker but is not one`);
  let blockStart: number;
  let blockEnd: number;
  if (begins.length === 0 && ends.length === 0) {
    // No block: a file of an earlier build (its header and leading keys become the block), or none.
    blockStart = lines[0]?.startsWith(OLD_HEADER) ? 0 : -1;
    blockEnd = blockStart;
    if (blockStart === 0) while (blockEnd + 1 < lines.length && ownLine(lines[blockEnd + 1])) blockEnd++;
  } else {
    if (begins.length !== 1 || ends.length !== 1) throw malformed('a marker is missing or repeated');
    [blockStart] = begins;
    [blockEnd] = ends;
    if (blockEnd < blockStart) throw malformed('the end marker comes before the start marker');
  }
  const values: EnvValues = {};
  // A marked block's values are between its markers; an old file's run up to and including blockEnd.
  const valuesEnd = begins.length ? blockEnd : blockEnd + 1;
  for (let i = blockStart + 1; blockStart !== -1 && i < valuesEnd; i++) {
    const own = ownLine(lines[i]);
    if (!own) {
      throw new DockerUsageError(
        `${where}, line ${i + 1}: the block managed by foliwake docker was edited by hand. Restore it, or ` +
        `change the setting with \`foliwake docker configure\`.`,
      );
    }
    values[own.key] = own.value;
  }
  // The block's lines: from the start marker (or an old file's header) to the end marker (or its last own line).
  const inBlock = (index: number) => blockStart !== -1 && index >= blockStart && index <= blockEnd;
  const outside = lines.map((line, index) => ({ line, number: index + 1 })).filter((_, index) => !inBlock(index));
  const conflict = firstAssignedKey(outside.map((entry) => entry.line), outside.map((entry) => entry.number));
  if (conflict) {
    throw new DockerUsageError(
      `${where}, line ${conflict.line}: ${conflict.key} is set outside the block managed by foliwake docker ` +
      `as well. Remove that line, and set ${conflict.key} with \`foliwake docker configure\` (or install).`,
    );
  }
  return { values, operator: outside.map((entry) => entry.line).join('\n') };
}

/** The file: the operator's text unchanged, then the block (last, so that its values win). */
export function renderEnv({ values, operator = '' }: EnvFile): string {
  const lines = [BLOCK_BEGIN];
  for (const key of ENV_KEYS) {
    const value = values[key];
    if (value !== undefined) lines.push(envLine(key, value));
  }
  lines.push(BLOCK_END);
  const separator = operator === '' || operator.endsWith('\n') ? '' : '\n';
  return `${operator}${separator}${lines.join('\n')}\n`;
}
