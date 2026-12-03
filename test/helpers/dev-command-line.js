// The command line of `foliwake dev` as its oclif command reads it (@foliwake/cli's, served by this engine):
// oclif's parser over its flags, then the package's checks (dev/flags.ts). Throws the message the command prints.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Parser } from '@oclif/core';

import { cliModule } from './cli-package.js';

const { default: Dev } = await cliModule('commands/dev.js');
const { devProblem, withRemoteValue } = await cliModule('dev/flags.js');

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');

export async function parseDev(argv) {
  const { flags } = await Parser.parse(withRemoteValue(argv), { flags: { ...Dev.baseFlags, ...Dev.flags }, args: {}, strict: true });
  const problem = devProblem(flags);
  if (problem) throw new Error(problem);
  return flags;
}

/** `foliwake <command> --help`, as printed. */
export const helpOf = (...command) => execFileSync(process.execPath, [CLI, ...command, '--help'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
