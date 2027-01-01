// `preview` and `publish` outside a folder linked to a site. There they are the engine's own commands, for a local
// configuration (command-words.ts `projectCommand`). A line with a flag that only the project's command has, such as
// `--redirects` or `--yes`, was answered by the engine's command: "Nonexistent flag", with the flags of a command the
// person did not mean. Such a line is the project's all the same: that command knows the flag, and it says what is
// missing here, the link to a site. It can do nothing else in a folder without a link.
import { existsSync } from 'node:fs';
import path from 'node:path';

/** The flag names of the engine's own command and of the project's command of the same word. */
export interface CommandFlags {
  own: ReadonlySet<string>;
  project: ReadonlySet<string>;
}

const PROJECT_WORDS: ReadonlySet<string> = new Set(['preview', 'publish']);

/** Whether `word` is a command that a linked folder has as its own. */
export const isProjectWord = (word: string | undefined): boolean => PROJECT_WORDS.has(word ?? '');

/** The names of the long flags before `--`: `--yes` and `--expect=sr_…` give `yes` and `expect`. */
export function flagNames(argv: readonly string[]): string[] {
  const end = argv.indexOf('--');
  const before = end === -1 ? argv : argv.slice(0, end);
  return before.filter((arg) => arg.startsWith('--') && arg.length > 2).map((arg) => arg.slice(2).split('=')[0]!);
}

export const isLinked = (cwd: string): boolean => existsSync(path.join(cwd, '.foliwake', 'connection.json'));

/**
 * `project preview|publish …` for a line that only the project's command understands, in a folder without a link;
 * null: the line stays with the engine's command. Every flag must be one of the project's command, and at least one
 * must be unknown to the engine's: a line with `--config` or `--site` is the engine's, whatever else it has.
 */
export function projectByFlags(argv: readonly string[], flags: CommandFlags, cwd = process.cwd()): string[] | null {
  if (!isProjectWord(argv[0]) || isLinked(cwd)) return null;
  const names = flagNames(argv);
  const isForeign = names.some((name) => !flags.own.has(name));
  const isProjects = names.every((name) => flags.project.has(name));
  return isForeign && isProjects ? ['project', ...argv] : null;
}
