#!/usr/bin/env node
// Compatibility launcher: `node src/cli/foliwake.js …` and the
// package bin keep working; the CLI itself is compiled to dist/cli/main.js.
import '../bootstrap/quiet-sqlite.js'; // before the engine loads node:sqlite
import { loadEngine } from '../bootstrap/launch.js';

// Logging first (src/observability/logging.ts): stderr only, JSON Lines with --json or when stderr is not a terminal.
const { configureLogging } = await loadEngine('observability/logging.js');
configureLogging();
const { main } = await loadEngine('cli/main.js');
main(process.argv.slice(2)).then(
  (code) => {
    if (code !== null) process.exitCode = code;
  },
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
