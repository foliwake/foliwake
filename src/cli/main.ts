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
import { flagNames, isProjectWord, projectByFlags } from './project-flags.js';
import { applyDefaultConfig } from './default-config.js';
import { nameShellOfUnknownUser } from './unnamed-user.js';
import { versionLine } from './version-text.js';

/** A line that only the project's `preview` or `publish` understands, outside a linked folder: project-flags.ts. */
async function projectForItsFlags(argv: string[]): Promise<string[] | null> {
  if (!isProjectWord(argv[0]) || flagNames(argv).length === 0) return null;
  const config = await Config.load(import.meta.url);
  const flagsOf = (id: string) => new Set(Object.keys(config.findCommand(id)?.flags ?? {}));
  return projectByFlags(argv, { own: flagsOf(argv[0]!), project: flagsOf(`project:${argv[0]}`) });
}

/** The command line for oclif: as given, or with the command words moved before the flags given first. */
async function forOclif(argv: string[]): Promise<string[]> {
  const project = projectCommand(argv) ?? (await projectForItsFlags(argv));
  if (project) return project;
  // Words first already (or no flag among the first two arguments): nothing to look up.
  if (!argv.slice(0, 2).some((arg) => arg.startsWith('-'))) return argv;
  const config = await Config.load(import.meta.url);
  const valueFlags = new Set(
    config.commands.flatMap((command) =>
      Object.entries(command.flags)
        .filter(([, flag]) => flag.type === 'option')
        .map(([name]) => name),
    ),
  );
  return (
    commandWordsFirst(argv, (name) => valueFlags.has(name), new Set(config.commands.map((command) => command.id))) ??
    argv
  );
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
