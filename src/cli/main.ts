#!/usr/bin/env node
// Command-line entry point. Every command is an oclif command: the ones the open CLI has too (login, site …,
// code …, dev, docker …) are @foliwake/cli's, a plugin of this command that runs them here with the engine's
// runtime (engine-runtime.ts); src/cli/commands/ holds the engine's own (servers, blocks, accounts, legacy
// preview/publish).
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Config, flush, handle, run, settings } from '@oclif/core';

import { commandWordsFirst, projectCommand } from './command-words.js';
import { applyDefaultConfig } from './default-config.js';
import { emptyNameIn, emptyNameJson, optionsPart } from './empty-names.js';
import { nameShellOfUnknownUser } from './unnamed-user.js';

/** The command line for oclif: as given, or with the command words moved before the flags given first. */
async function forOclif(argv: string[]): Promise<string[]> {
  const project = projectCommand(argv);
  if (project) return project;
  // Words first already (or no flag among the first two arguments): nothing to look up.
  if (!argv.slice(0, 2).some((arg) => arg.startsWith('-'))) return argv;
  const config = await Config.load(import.meta.url);
  const valueFlags = new Set(config.commands.flatMap((command) => Object.entries(command.flags).filter(([, flag]) => flag.type === 'option').map(([name]) => name)));
  return commandWordsFirst(argv, (name) => valueFlags.has(name), new Set(config.commands.map((command) => command.id))) ?? argv;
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

/** Exit status 2, as for every wrong command line. */
function refuseEmptyName(message: string, argv: string[]): number {
  if (optionsPart(argv).includes('--json')) console.log(JSON.stringify(emptyNameJson(message), null, 2));
  console.error(message);
  return 2;
}

/** Runs one command line; resolves to its exit code (a server process keeps running after it). */
export async function main(argv: string[]): Promise<number> {
  // The engine runs from dist/; oclif must not look for TypeScript sources beside it.
  settings.enableAutoTranspile = false;
  const emptyName = emptyNameIn(argv);
  if (emptyName !== null) return refuseEmptyName(emptyName, argv);
  nameShellOfUnknownUser();
  applyDefaultConfig();
  await registerEngine();
  try {
    // Traces (OTEL_EXPORTER_OTLP_ENDPOINT): exported while the command or server runs, flushed before its exit.
    const { withTraceExport } = await import('../observability/export.js');
    await withTraceExport(async () => run(await forOclif(argv), import.meta.url));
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
