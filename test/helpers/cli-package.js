// A module of the installed @foliwake/cli (the engine's oclif plugin) by its path in dist/: its renderers and
// helpers moved there from src/cli/ with the commands; these engine tests keep checking them until they move
// to foliwake-js with the rest of the CLI's tests.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGE = path.dirname(createRequire(import.meta.url).resolve('@foliwake/cli/package.json'));

/** `cliModule('render/sync.js')`: that module of the package. */
export const cliModule = (file) => import(pathToFileURL(path.join(PACKAGE, 'dist', file)).href);

/** The open CLI's own `foliwake` (no engine registered): what people run with `npx @foliwake/cli`. */
export const CLI_BIN = path.join(PACKAGE, 'dist', 'bin.js');
