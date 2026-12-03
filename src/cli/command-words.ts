import { existsSync } from 'node:fs';
import path from 'node:path';

// oclif needs a command's words first; people also write flags before them (`foliwake --site a
// site status`, `foliwake --debug whoami`). This moves the words of a known command to the front
// and keeps every flag and value in its order. `--` ends the search: what follows is positional.
/**
 * The arguments with the command words first, or null when no known command is named before
 * `--`. `takesValue` says which `--name` consumes the next argument; `ids`: the commands, words
 * joined by `:` as oclif names them.
 */
export function commandWordsFirst(argv: readonly string[], takesValue: (name: string) => boolean, ids: ReadonlySet<string>): string[] | null {
  const rest = [...argv];
  const wordPositions: number[] = [];
  for (let i = 0; i < rest.length && wordPositions.length < 2; i++) {
    if (rest[i] === '--') break;
    if (!rest[i].startsWith('-')) wordPositions.push(i);
    else if (rest[i].startsWith('--') && !rest[i].includes('=') && takesValue(rest[i].slice(2))) i++;
  }
  const words = wordPositions.map((position) => rest[position]);
  const count = ids.has(words.join(':')) ? 2 : ids.has(words[0] ?? '') ? 1 : 0;
  if (count === 0) return null;
  for (const position of wordPositions.slice(0, count).reverse()) rest.splice(position, 1);
  return [...words.slice(0, count), ...rest];
}

/**
 * In a folder linked to a site (`.foliwake/connection.json`, no configuration chosen by the
 * environment) and with no configuration, site or folder named, `preview` and `publish` are the
 * project's, on its server: `project preview|publish`.
 */
export function projectCommand(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] | null {
  if (argv[0] !== 'preview' && argv[0] !== 'publish') return null;
  if (argv.some((arg) => arg === '--config' || arg.startsWith('--config=') || arg === '--site' || arg.startsWith('--site=') || arg === '--content' || arg.startsWith('--content='))) return null;
  if (env.FOLIWAKE_CONFIG || !existsSync(path.join(cwd, '.foliwake', 'connection.json'))) return null;
  return ['project', argv[0], ...argv.slice(1)];
}
