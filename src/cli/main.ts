#!/usr/bin/env node
// Command-line entry point. Every command is an oclif command: the ones the open CLI has too (login, site …,
// code …, dev, docker …) are @foliwake/cli's, a plugin of this command that runs them here with the engine's
// runtime (engine-runtime.ts); src/cli/commands/ holds the engine's own (servers, blocks, accounts, legacy
// preview/publish).
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Config, flush, handle, run, settings } from '@oclif/core';

import { engineIdentity } from '../shared/engine-identity.js';
import { commandWordsFirst, projectCommand } from './command-words.js';
import { isProjectWord, projectByFlags } from './project-flags.js';
import { applyDefaultConfig } from './default-config.js';
import { nameShellOfUnknownUser } from './unnamed-user.js';
import { versionLine } from './version-text.js';

function normalize(argv: string[], config: Config): string[] {
  const valueFlags = new Set(
    config.commands.flatMap((command) =>
      Object.entries(command.flags)
        .filter(([, flag]) => flag.type === 'option')
        .map(([name]) => name),
    ),
  );
  const ids = new Set(config.commands.map((command) => command.id));
  return commandWordsFirst(argv, (name) => valueFlags.has(name), ids) ?? argv;
}

/** Resolve leading flags before choosing between the engine and the project commands. */
async function forOclif(argv: string[]): Promise<string[]> {
  const leadingFlags = argv.slice(0, 2).some((arg) => arg.startsWith('-'));
  if (!leadingFlags && !isProjectWord(argv[0])) return argv;
  const config = await Config.load(import.meta.url);
  const line = leadingFlags ? normalize(argv, config) : argv;
  return projectCommand(line) ?? projectByFlags(line, config) ?? line;
}

/**
 * The commands people share with the open CLI are @foliwake/cli's (an oclif plugin, package.json); this engine
 * gives them its local runtime first, before oclif loads them (their flags read it).
 */
async function registerEngine(): Promise<void> {
  const { registerLocalRuntime } = await import('@foliwake/cli/local-runtime');
  const { engineRuntime } = await import('./engine-runtime.js');
  registerLocalRuntime(engineRuntime);
}

async function runCommandLine(argv: string[]): Promise<unknown> {
  if (argv[0] === '--version') return process.stdout.write(`${versionLine()}\n`);
  // `version`: what the help shows, instead of the one of package.json.
  return run(argv, { root: fileURLToPath(import.meta.url), version: engineIdentity().version });
}

/** Runs one command line; resolves to its exit code (a server process keeps running after it). */
export async function main(argv: string[]): Promise<number> {
  // The engine runs from dist/; oclif must not look for TypeScript sources beside it.
  settings.enableAutoTranspile = false;
  nameShellOfUnknownUser();
  applyDefaultConfig();
  await registerEngine();
  try {
    // Traces (OTEL_EXPORTER_OTLP_ENDPOINT): exported while the command or server runs, flushed before its exit.
    const { withTraceExport } = await import('../observability/export.js');
    await withTraceExport(async () => runCommandLine(await forOclif(argv)));
    await flush();
    return Number(process.exitCode ?? 0);
  } catch (error) {
    await handle(error instanceof Error ? error : new Error(String(error))); // prints it and exits
    return 1;
  }
}

// Run only when executed directly.
const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
