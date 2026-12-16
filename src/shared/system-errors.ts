// How an error of the file system is told to someone outside this server. Its own text quotes the files it was about,
// and a name may hold anything: quotes, blanks, line breaks. So the text is not searched for paths. What is told is
// made from the code of the error and the name of the call, both from fixed lists, and nothing it quoted.
import os from 'node:os';
import { getSystemErrorMap } from 'node:util';

/** Codes and their fixed descriptions, as Node.js writes them; a code only this system has no description. */
const DESCRIPTIONS = new Map<string, string | null>([
  ...Object.keys(os.constants.errno).map((code): [string, null] => [code, null]),
  ...getSystemErrorMap().values(),
]);

const CALLS = new Set([
  ...['access', 'chmod', 'chown', 'close', 'copyfile', 'cp', 'fchmod', 'fchown', 'fdatasync', 'fstat', 'fsync'],
  ...['ftruncate', 'futime', 'lchown', 'link', 'lstat', 'lutime', 'mkdir', 'mkdtemp', 'open', 'opendir', 'read'],
  ...['readdir', 'readlink', 'realpath', 'rename', 'rm', 'rmdir', 'scandir', 'stat', 'statfs', 'symlink', 'truncate'],
  ...['unlink', 'utime', 'watch', 'write'],
]);

/** Words too: as an error only with their description. */
const ALSO_WORDS = new Set(['EOF', 'UNKNOWN']);

const START = new RegExp(`\\b(${[...DESCRIPTIONS.keys()].join('|')}):`, 'g');
const CALL = /, ([a-z]{2,12})\b/y;
/** Where an error that quotes nothing ends: the text, a sentence, a bracket. */
const END = /$|[.;)](?=\s|$|[.;)])/y;

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** The error whose code ends before `at`: what is told of it, and where its text ends (the whole text, if unknown). */
function readError(text: string, code: string, at: number): { told: string; end: number } {
  const description = DESCRIPTIONS.get(code) ?? null;
  if (description === null) return { told: code, end: text.length };
  let told = `${code}: ${description}`;
  if (!text.startsWith(` ${description}`, at)) return { told, end: text.length };
  let end = at + 1 + description.length;
  const call = matchAt(CALL, text, end);
  if (call && CALLS.has(call[1])) {
    told += call[0];
    end += call[0].length;
  }
  return { told, end: matchAt(END, text, end) ? end : text.length };
}

/**
 * `text` with each file system error in it told by its code and call. An error that quotes something takes the rest of
 * the text with it, because where the quoted name ends cannot be told. It comes before any other rule: one that
 * replaced a part of the error first would hide the error from this one.
 */
export function withoutSystemErrors(text: string): string {
  let out = '';
  let at = 0;
  for (let match = matchAt(START, text, 0); match; match = matchAt(START, text, at)) {
    const [whole, code] = match;
    const after = match.index + whole.length;
    const isWord = ALSO_WORDS.has(code) && !text.startsWith(` ${DESCRIPTIONS.get(code)}`, after);
    const { told, end } = isWord ? { told: whole, end: after } : readError(text, code, after);
    out += text.slice(at, match.index) + told;
    at = end;
  }
  return out + text.slice(at);
}

/** What is told of a thrown error of the file system; null: it is another error. */
export function systemErrorText(error: Error): string | null {
  const { code, syscall } = error as NodeJS.ErrnoException;
  if (syscall === undefined || code === undefined || !DESCRIPTIONS.has(code)) return null;
  const description = DESCRIPTIONS.get(code);
  const told = description ? `${code}: ${description}` : code;
  return CALLS.has(syscall) ? `${told}, ${syscall}` : told;
}
