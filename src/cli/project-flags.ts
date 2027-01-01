// `preview` and `publish` outside a folder linked to a site. There they are the engine's own commands, for a local
// configuration (command-words.ts `projectCommand`). A line with a flag that only the project's command has, such as
// `--redirects` or `--yes`, was answered by the engine's command: "Nonexistent flag", with the flags of a command the
// person did not mean. Such a line is the project's all the same: that command knows the flag, and it says what is
// missing here, the link to a site. It can do nothing else in a folder without a link.
import { existsSync } from 'node:fs';
import path from 'node:path';

import type { Config } from '@oclif/core';

const PROJECT_WORDS: ReadonlySet<string> = new Set(['preview', 'publish']);

/** Whether `word` is a command that a linked folder has as its own. */
export const isProjectWord = (word: string | undefined): boolean => PROJECT_WORDS.has(word ?? '');

/** The names of the long flags before `--`: `--yes` and `--expect=sr_…` give `yes` and `expect`. */
export function flagNames(argv: readonly string[], takesValue = (_name: string) => false): string[] {
  const names: string[] = [];
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') break;
    if (!arg.startsWith('--')) continue;
    const name = arg.slice(2).split('=')[0]!;
    if (name === 'help') continue;
    names.push(name);
    if (!arg.includes('=') && takesValue(name)) index++;
  }
  return names;
}

export const isLinked = (cwd: string): boolean => existsSync(path.join(cwd, '.foliwake', 'connection.json'));

/**
 * `project preview|publish …` for a line that only the project's command understands, in a folder without a link;
 * null: the line stays with the engine's command. Every flag must be one of the project's command, and at least one
 * must be unknown to the engine's: a line with `--config` or `--site` is the engine's, whatever else it has.
 */
export function projectByFlags(argv: readonly string[], config: Config, cwd = process.cwd()): string[] | null {
  const word = argv[0];
  if (!word || !isProjectWord(word) || isLinked(cwd)) return null;
  const own = config.findCommand(word)?.flags;
  const project = config.findCommand(`project:${word}`)?.flags;
  if (!own || !project) return null;
  const names = flagNames(argv, (name) => project[name]?.type === 'option');
  if (names.some((name) => !Object.hasOwn(project, name))) return null;
  return names.some((name) => !Object.hasOwn(own, name)) ? ['project', ...argv] : null;
}
